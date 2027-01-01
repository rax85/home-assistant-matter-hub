import type {
  EntityMappingConfig,
  EventDeviceAttributes,
  HomeAssistantEntityInformation,
  HomeAssistantEntityState,
} from "@home-assistant-matter-hub/common";
import { Logger } from "@matter/general";
import { Endpoint } from "@matter/main";
import { FixedLabelServer } from "@matter/main/behaviors";
import { GenericSwitchDevice } from "@matter/main/devices";
import { BridgedNodeEndpoint } from "@matter/main/endpoints";
import type { BridgeRegistry } from "../../../services/bridges/bridge-registry.js";
import { EntityStateProvider } from "../../../services/bridges/entity-state-provider.js";
import type { HomeAssistantStates } from "../../../services/home-assistant/home-assistant-registry.js";
import { trimToLength } from "../../../utils/trim-to-length.js";
import { BasicInformationServer } from "../../behaviors/basic-information-server.js";
import {
  HaGenericSwitchServer,
  HaGenericSwitchServerSimple,
} from "../../behaviors/generic-switch-server.js";
import { HomeAssistantEntityBehavior } from "../../behaviors/home-assistant-entity-behavior.js";
import { IdentifyServer } from "../../behaviors/identify-server.js";
import { PowerSourceServer } from "../../behaviors/power-source-server.js";
import { duplicateNumberTags, setNumberTag } from "../duplicate-tags.js";
import { createEndpointId } from "../entity-endpoint.js";
import { detectMultiPressMax } from "../legacy/event/index.js";
import {
  stateOrRemoved,
  updateEntityState,
  warnOnFailedUpdate,
} from "../update-entity-state.js";
import { ComposedEndpoint } from "./composed-endpoint.js";

const logger = Logger.get("ComposedEventEndpoint");

const batteryConfig = {
  getBatteryPercent: (
    _entity: HomeAssistantEntityState,
    agent: { get: Function; env: { get: Function } },
  ): number | null => {
    const homeAssistant = agent.get(HomeAssistantEntityBehavior);
    const batteryEntity = homeAssistant.state.mapping?.batteryEntity;
    if (batteryEntity) {
      const stateProvider = agent.env.get(EntityStateProvider);
      const battery = stateProvider.getBatteryPercent(batteryEntity);
      if (battery != null) return Math.max(0, Math.min(100, battery));
    }
    return null;
  },
};

// Sub-endpoint types without BasicInformationServer (carried by BridgedNode parent).
const EventSubTypeMulti = GenericSwitchDevice.with(
  IdentifyServer,
  HomeAssistantEntityBehavior,
  HaGenericSwitchServer,
);

const EventSubTypeSimple = GenericSwitchDevice.with(
  IdentifyServer,
  HomeAssistantEntityBehavior,
  HaGenericSwitchServerSimple,
);

function buildEntityPayload(
  registry: BridgeRegistry,
  entityId: string,
): HomeAssistantEntityInformation | undefined {
  const state = registry.initialStateIncludingUnfiltered(entityId);
  if (!state) return undefined;
  const entity = registry.entityIncludingUnfiltered(entityId);
  const deviceRegistry = registry.deviceOfIncludingUnfiltered(entityId);
  return {
    entity_id: entityId,
    state,
    registry: entity,
    deviceRegistry,
  };
}

export interface ComposedEventConfig {
  registry: BridgeRegistry;
  primaryEntityId: string;
  companionEntityIds: string[];
  batteryEntityId?: string;
  mapping?: EntityMappingConfig;
  customName?: string;
  areaName?: string;
  endpointId?: string;
  identityAnchor?: string;
}

/**
 * Multi-button scene controller composed under a BridgedNodeEndpoint parent
 * with numbered GenericSwitchDevice sub-endpoints carrying CommonNumber
 * semantic tags (1..N) and optional parent PowerSource battery reporting.
 *
 * Structure:
 *   BridgedNodeEndpoint (parent - basic info + optional battery)
 *     ├── GenericSwitchDevice (button 1, CommonNumber tag 1)
 *     ├── GenericSwitchDevice (button 2, CommonNumber tag 2)
 *     └── ...
 */
export class ComposedEventEndpoint extends ComposedEndpoint {
  private lastButtonStates = new Map<Endpoint, string>();

  static async create(
    config: ComposedEventConfig,
  ): Promise<ComposedEventEndpoint | undefined> {
    const { registry, primaryEntityId, companionEntityIds } = config;
    const primaryPayload = buildEntityPayload(registry, primaryEntityId);
    if (!primaryPayload) return undefined;

    const endpointId =
      config.endpointId ?? createEndpointId(primaryEntityId, config.customName);

    const orderedIds = [
      primaryEntityId,
      ...companionEntityIds.filter((id) => id !== primaryEntityId),
    ];

    const parts: Endpoint[] = [];
    const subMap = new Map<string, Endpoint>();
    const initialButtonStates = new Map<Endpoint, string>();

    for (let i = 0; i < orderedIds.length; i++) {
      const entityId = orderedIds[i];
      if (subMap.has(entityId)) continue;
      const payload =
        entityId === primaryEntityId
          ? primaryPayload
          : buildEntityPayload(registry, entityId);
      if (!payload) continue;

      const attrs = payload.state.attributes as EventDeviceAttributes;
      const multiPressMax = detectMultiPressMax(attrs.event_types ?? []);
      const subType =
        multiPressMax >= 2
          ? EventSubTypeMulti.set({
              homeAssistantEntity: { entity: payload },
              switch: { multiPressMax },
            })
          : EventSubTypeSimple.set({
              homeAssistantEntity: { entity: payload },
            });

      const sub = new Endpoint(subType, {
        id: `${endpointId}_button_${i + 1}`,
      });
      parts.push(sub);
      subMap.set(entityId, sub);
      initialButtonStates.set(
        sub,
        JSON.stringify({ s: payload.state.state, a: payload.state.attributes }),
      );
    }

    if (parts.length < 2) {
      return undefined;
    }

    // Matter Base Device Type Duplicate condition: sibling GenericSwitch
    // sub-endpoints must carry distinct CommonNumber TagList entries (1..N).
    for (const [part, tag] of duplicateNumberTags(parts)) {
      setNumberTag(part, tag);
    }

    let parentType = BridgedNodeEndpoint.with(
      BasicInformationServer,
      IdentifyServer,
      HomeAssistantEntityBehavior,
    );

    const mapping: EntityMappingConfig = {
      ...(config.mapping ?? {}),
      entityId: primaryEntityId,
      batteryEntity: config.batteryEntityId,
    };

    if (config.batteryEntityId) {
      parentType = parentType.with(PowerSourceServer(batteryConfig));
    }

    if (config.areaName) {
      const truncatedName =
        trimToLength(config.areaName, 16, "") ?? config.areaName;
      parentType = parentType.with(
        FixedLabelServer.set({
          labelList: [{ label: "room", value: truncatedName }],
        }),
      );
    }

    const parentTypeWithState = parentType.set({
      homeAssistantEntity: {
        entity: primaryPayload,
        customName: config.customName,
        mapping,
        identityAnchor: config.identityAnchor,
      },
    });

    const mappedIds: string[] = [];
    for (const id of subMap.keys()) {
      if (id !== primaryEntityId) mappedIds.push(id);
    }
    if (config.batteryEntityId) {
      mappedIds.push(config.batteryEntityId);
    }

    const endpoint = new ComposedEventEndpoint(
      parentTypeWithState,
      primaryEntityId,
      endpointId,
      parts,
      mappedIds,
    );
    endpoint.subEndpoints = subMap;
    endpoint.lastButtonStates = initialButtonStates;

    logger.info(
      `Created composed multi-button switch ${primaryEntityId}: ${parts.length} buttons${config.batteryEntityId ? "+Bat" : ""}`,
    );

    return endpoint;
  }

  async updateStates(states: HomeAssistantStates): Promise<void> {
    // Parent carries BasicInformation reachable state and optional battery.
    const mappedChanged = this.mappedStateChanged(states);
    this.scheduleUpdate(this, this.entityId, states, mappedChanged);

    // Event sub-endpoints fire rapid sequential updates (e.g. press_long
    // followed 4ms later by press_long_release). Dispatch immediately without
    // awaiting or debouncing (matching LegacyEndpoint for event.*):
    // updateEntityState serializes writes per sub-endpoint while returning
    // immediately so BridgeEndpointManager.updateInFlight does not coalesce
    // subsequent HA event batches.
    for (const [entityId, sub] of this.subEndpoints) {
      const state = stateOrRemoved(
        states,
        entityId,
        this.lastButtonStates.has(sub),
      );
      if (!state) continue;
      const stateJson = JSON.stringify({
        s: state.state,
        a: state.attributes,
      });
      if (this.lastButtonStates.get(sub) === stateJson) continue;
      this.lastButtonStates.set(sub, stateJson);
      void warnOnFailedUpdate(entityId, updateEntityState(sub, state)).catch(
        () => {},
      );
    }
  }
}
