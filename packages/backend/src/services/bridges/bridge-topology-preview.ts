import {
  type BridgeData,
  type BridgeFeatureFlags,
  type BridgeTopologyDiff,
  ClimateDeviceFeature,
  type EntityMappingConfig,
  HomeAssistantDomain,
  type HomeAssistantFilter,
  isServerModeBridge,
  type SensorDeviceAttributes,
  SensorDeviceClass,
  type TopologyAbsorbedEntry,
  type TopologyAbsorbedRole,
  type TopologyEndpointEntry,
  type TopologyEndpointKind,
  type TopologyRecomposedEntry,
} from "@home-assistant-matter-hub/common";
import {
  createEndpointId,
  getMappedEntityIds,
} from "../../matter/endpoints/entity-endpoint.js";
import type { HomeAssistantRegistry } from "../home-assistant/home-assistant-registry.js";
import type { EntityIdentityStorage } from "../storage/entity-identity-storage.js";
import type { EntityMappingStorage } from "../storage/entity-mapping-storage.js";
import { BridgeDataProvider } from "./bridge-data-provider.js";
import { BridgeRegistry } from "./bridge-registry.js";
import { IdentityResolver } from "./identity-resolver.js";
import { withinFilterBudget } from "./matcher/matches-entity-filter.js";
import { MAX_SERVER_MODE_DEVICES } from "./server-mode-endpoint-manager.js";

const MAX_ENTITY_ID_LENGTH = 150;

const SUPPORTED_DOMAINS = new Set<string>(Object.values(HomeAssistantDomain));

const SUPPORTED_SENSOR_DEVICE_CLASSES = new Set<string>([
  SensorDeviceClass.temperature,
  SensorDeviceClass.humidity,
  SensorDeviceClass.moisture,
  SensorDeviceClass.illuminance,
  SensorDeviceClass.pressure,
  SensorDeviceClass.atmospheric_pressure,
  SensorDeviceClass.volume_flow_rate,
  SensorDeviceClass.pm25,
  SensorDeviceClass.pm10,
  SensorDeviceClass.carbon_dioxide,
  SensorDeviceClass.volatile_organic_compounds,
  SensorDeviceClass.volatile_organic_compounds_parts,
  SensorDeviceClass.aqi,
  SensorDeviceClass.carbon_monoxide,
  SensorDeviceClass.nitrogen_dioxide,
  SensorDeviceClass.ozone,
  SensorDeviceClass.pm1,
  SensorDeviceClass.formaldehyde,
  SensorDeviceClass.radon,
  SensorDeviceClass.power,
  SensorDeviceClass.energy,
  SensorDeviceClass.voltage,
  SensorDeviceClass.current,
  SensorDeviceClass.battery,
]);

interface SimulatedTopology {
  readonly topLevel: Map<string, TopologyEndpointEntry>;
  readonly absorbedBy: Map<
    string,
    { parent: string; role: TopologyAbsorbedRole }
  >;
  readonly totalBeforeServerCap: number;
  readonly standalone: boolean;
  readonly composedPrimaryOnParent: boolean;
}

export interface ComputeBridgeTopologyDiffParams {
  readonly bridgeData: BridgeData;
  readonly draftFilter: HomeAssistantFilter;
  readonly draftFeatureFlags?: BridgeFeatureFlags;
  readonly haRegistry: HomeAssistantRegistry;
  readonly mappingStorage?: EntityMappingStorage;
  readonly identityStorage?: EntityIdentityStorage;
  readonly isCommissioned?: boolean;
  readonly fabricCount?: number;
}

function isEntitySupported(
  reg: BridgeRegistry,
  entityId: string,
  mapping: EntityMappingConfig | undefined,
): boolean {
  if (mapping?.matterDeviceType) return true;
  const domain = entityId.split(".")[0];
  if (!SUPPORTED_DOMAINS.has(domain)) return false;
  if (domain === HomeAssistantDomain.sensor) {
    const state = reg.initialState(entityId);
    const deviceClass = (
      state?.attributes as SensorDeviceAttributes | undefined
    )?.device_class;
    if (!deviceClass || !SUPPORTED_SENSOR_DEVICE_CLASSES.has(deviceClass)) {
      return false;
    }
  }
  return true;
}

function orderServerModeIds(
  reg: BridgeRegistry,
  filter: HomeAssistantFilter,
  ids: string[],
): string[] {
  const firstMatcher = filter.include?.[0];
  const primary = firstMatcher
    ? withinFilterBudget(() => reg.firstEntityMatching(firstMatcher))
    : undefined;
  if (!primary || !ids.includes(primary)) {
    return [...ids];
  }
  return [primary, ...ids.filter((id) => id !== primary)];
}

function isBatterySensorEntity(reg: BridgeRegistry, entityId: string): boolean {
  const state = reg.initialState(entityId);
  if (!state) return false;
  const deviceClass = (state.attributes as { device_class?: string })
    ?.device_class;
  return (
    (entityId.startsWith("sensor.") || entityId.startsWith("binary_sensor.")) &&
    deviceClass === SensorDeviceClass.battery
  );
}

function simulateTopology(
  data: BridgeData,
  haRegistry: HomeAssistantRegistry,
  mappingStorage?: EntityMappingStorage,
  identityStorage?: EntityIdentityStorage,
): SimulatedTopology {
  const standalone = isServerModeBridge(data.featureFlags);
  const provider = new BridgeDataProvider(data);
  const reg = new BridgeRegistry(haRegistry, provider, undefined, false);
  const mappingOf = (entityId: string) =>
    mappingStorage?.getMapping(data.id, entityId);
  reg.refresh(mappingOf, undefined, standalone, true);

  const resolver =
    identityStorage && mappingStorage
      ? new IdentityResolver(identityStorage, mappingStorage)
      : undefined;
  const stableIdentity = reg.isStableIdentityEnabled();

  const absorbedBy = new Map<
    string,
    { parent: string; role: TopologyAbsorbedRole }
  >();
  const composes = !standalone && reg.isAutoComposedDevicesEnabled();

  // Mirror BridgeEndpointManager's pre-calculation for user-defined composed
  // entities and air purifier companions, plus BridgeRegistry's auto-claims.
  if (composes) {
    for (const eid of reg.entityIds) {
      const m = mappingOf(eid);
      if (m?.disabled) continue;

      if (m?.composedEntities?.length) {
        for (const sub of m.composedEntities) {
          if (sub.entityId && sub.entityId !== eid) {
            reg.markComposedSubEntityUsed(sub.entityId);
            if (!absorbedBy.has(sub.entityId)) {
              absorbedBy.set(sub.entityId, {
                parent: eid,
                role: "sub_endpoint",
              });
            }
          }
        }
        continue;
      }

      if (
        eid.startsWith("fan.") &&
        (m?.matterDeviceType ?? "fan") === "air_purifier"
      ) {
        const ent = reg.entity(eid);
        const tempId =
          m?.temperatureEntity ||
          (ent?.device_id
            ? reg.findTemperatureEntityForDevice(ent.device_id)
            : undefined);
        const humId =
          m?.humidityEntity ||
          (ent?.device_id
            ? reg.findHumidityEntityForDevice(ent.device_id)
            : undefined);
        if (tempId && tempId !== eid) {
          reg.markComposedSubEntityUsed(tempId);
          if (!absorbedBy.has(tempId)) {
            absorbedBy.set(tempId, { parent: eid, role: "sub_endpoint" });
          }
        }
        if (humId && humId !== eid) {
          reg.markComposedSubEntityUsed(humId);
          if (!absorbedBy.has(humId)) {
            absorbedBy.set(humId, { parent: eid, role: "sub_endpoint" });
          }
        }
      }

      if (eid.startsWith("climate.")) {
        const humId = reg.climateCompanionHumidity(eid);
        if (humId && humId !== eid && !absorbedBy.has(humId)) {
          absorbedBy.set(humId, { parent: eid, role: "companion_cluster" });
        }
      }

      if (eid.startsWith("sensor.")) {
        for (const aqId of reg.unifiedAirQualityCompanionIds(eid)) {
          if (!absorbedBy.has(aqId)) {
            absorbedBy.set(aqId, { parent: eid, role: "stacked_cluster" });
          }
        }
        const tempComp = reg.composedTemperatureCompanions(eid);
        if (tempComp) {
          for (const id of [
            tempComp.humidityEntityId,
            tempComp.pressureEntityId,
            tempComp.illuminanceEntityId,
            tempComp.occupancyEntityId,
          ]) {
            if (id && !absorbedBy.has(id)) {
              absorbedBy.set(id, { parent: eid, role: "sub_endpoint" });
            }
          }
        }
      }

      if (eid.startsWith("event.")) {
        const eventComps = reg.composedEventCompanions(eid);
        if (eventComps) {
          for (const id of eventComps) {
            if (!absorbedBy.has(id)) {
              absorbedBy.set(id, { parent: eid, role: "sub_endpoint" });
            }
          }
        }
      }
    }
  }

  // Track which primary owns each auto-mapped battery entity (skipping battery
  // sensors themselves, mirroring BridgeRegistry.preCalculateBatteryAssignments).
  const batteryOwner = new Map<string, string>();
  if (reg.isAutoBatteryMappingEnabled()) {
    for (const eid of reg.entityIds) {
      const m = mappingOf(eid);
      if (m?.disabled) continue;
      if (composes && reg.isComposedSubEntityUsed(eid)) continue;
      if (isBatterySensorEntity(reg, eid)) continue;
      const ent = reg.entity(eid);
      if (!ent?.device_id) continue;
      const batId = m?.disableBatteryMapping
        ? undefined
        : m?.batteryEntity || reg.findBatteryEntityForDevice(ent.device_id);
      if (batId && batId !== eid && !batteryOwner.has(batId)) {
        batteryOwner.set(batId, eid);
      }
    }
  }

  const orderedIds = standalone
    ? orderServerModeIds(reg, data.filter, reg.entityIds)
    : [...reg.entityIds].sort((a, b) => a.localeCompare(b));

  // ServerModeEndpointManager enforces MAX_SERVER_MODE_DEVICES on orderedIds
  // before skipping disabled/unsupported/claimed entries.
  const totalBeforeServerCap = orderedIds.length;
  const candidateIds = standalone
    ? orderedIds.slice(0, MAX_SERVER_MODE_DEVICES)
    : orderedIds;

  const finalIds: string[] = [];
  const serverClaimedBy = new Map<string, string>();
  for (const entityId of candidateIds) {
    if (entityId.length > MAX_ENTITY_ID_LENGTH) continue;
    if (!reg.initialState(entityId)) continue;
    const mapping = mappingOf(entityId);
    if (mapping?.disabled) continue;
    if (composes && reg.isComposedSubEntityUsed(entityId)) continue;
    if (
      reg.isAutoBatteryMappingEnabled() &&
      reg.isBatteryEntityUsed(entityId)
    ) {
      const owner = batteryOwner.get(entityId);
      if (owner && !absorbedBy.has(entityId)) {
        absorbedBy.set(entityId, { parent: owner, role: "battery" });
      }
      continue;
    }
    if (standalone && serverClaimedBy.has(entityId)) {
      const owner = serverClaimedBy.get(entityId)!;
      if (!absorbedBy.has(entityId)) {
        absorbedBy.set(entityId, { parent: owner, role: "companion_cluster" });
      }
      continue;
    }
    if (!isEntitySupported(reg, entityId, mapping)) continue;
    finalIds.push(entityId);

    // Mirror ServerModeEndpointManager's claimedBy suppression for companion
    // entities referenced by an earlier surviving server-mode endpoint.
    if (standalone) {
      const ent = reg.entity(entityId);
      const claimedIds = new Set<string>(getMappedEntityIds(mapping));
      if (entityId.startsWith("climate.")) {
        const humId = reg.climateCompanionHumidity(entityId);
        if (humId) claimedIds.add(humId);
      }
      if (ent?.device_id) {
        if (entityId.startsWith("switch.")) {
          const pwr = reg.findPowerEntityForDevice(ent.device_id, entityId);
          const nrg = reg.findEnergyEntityForDevice(ent.device_id, entityId);
          if (pwr) claimedIds.add(pwr);
          if (nrg) claimedIds.add(nrg);
        } else if (entityId.startsWith("vacuum.")) {
          const vacSelects = reg.findVacuumSelectEntities(ent.device_id);
          for (const sid of Object.values(vacSelects)) {
            if (sid) claimedIds.add(sid);
          }
        }
      }
      for (const cid of claimedIds) {
        if (cid !== entityId && !serverClaimedBy.has(cid)) {
          serverClaimedBy.set(cid, entityId);
        }
      }
    }
  }

  const topLevel = new Map<string, TopologyEndpointEntry>();
  for (const entityId of finalIds) {
    const mapping = mappingOf(entityId);
    const entity = reg.entity(entityId);
    const state = reg.initialState(entityId);
    const endpointId =
      (entity && resolver?.peekEndpointId(data.id, entity, stableIdentity)) ??
      createEndpointId(entityId, mapping?.customName);

    let kind: TopologyEndpointKind = "standalone";
    const subSet = new Set<string>();

    if (composes && mapping?.composedEntities?.length) {
      kind = "user_composed";
      for (const sub of mapping.composedEntities) {
        if (sub.entityId && sub.entityId !== entityId) {
          subSet.add(sub.entityId);
        }
      }
    } else if (composes && entityId.startsWith("event.")) {
      const eventComps = reg.composedEventCompanions(entityId);
      if (eventComps?.length) {
        kind = "composed_event";
        for (const id of eventComps) subSet.add(id);
      }
    } else if (composes && entityId.startsWith("sensor.")) {
      const tempComp = reg.composedTemperatureCompanions(entityId);
      const aqIds = reg.unifiedAirQualityCompanionIds(entityId);
      if (tempComp) {
        kind = "composed_sensor";
        for (const id of [
          tempComp.humidityEntityId,
          tempComp.pressureEntityId,
          tempComp.illuminanceEntityId,
          tempComp.occupancyEntityId,
        ]) {
          if (id) subSet.add(id);
        }
      } else if (aqIds.length > 0) {
        kind = "unified_air_quality";
        for (const id of aqIds) subSet.add(id);
      }
    } else if (
      composes &&
      entityId.startsWith("fan.") &&
      (mapping?.matterDeviceType ?? "fan") === "air_purifier"
    ) {
      const tempId =
        mapping?.temperatureEntity ||
        (entity?.device_id
          ? reg.findTemperatureEntityForDevice(entity.device_id)
          : undefined);
      const humId =
        mapping?.humidityEntity ||
        (entity?.device_id
          ? reg.findHumidityEntityForDevice(entity.device_id)
          : undefined);
      if (tempId || humId) {
        kind = "composed_air_purifier";
        if (tempId && tempId !== entityId) subSet.add(tempId);
        if (humId && humId !== entityId) subSet.add(humId);
      }
    } else if (
      !standalone &&
      entityId.startsWith("climate.") &&
      mapping?.climateExposeFan === true &&
      (((state?.attributes as { supported_features?: number } | undefined)
        ?.supported_features ?? 0) &
        ClimateDeviceFeature.FAN_MODE) !==
        0
    ) {
      kind = "composed_climate_fan";
    }

    if (entityId.startsWith("climate.")) {
      const humId =
        mapping?.humidityEntity || reg.climateCompanionHumidity(entityId);
      if (humId && humId !== entityId) {
        subSet.add(humId);
      }
    }

    let batteryEntityId: string | undefined;
    if (!mapping?.disableBatteryMapping) {
      if (mapping?.batteryEntity && mapping.batteryEntity !== entityId) {
        batteryEntityId = mapping.batteryEntity;
      } else if (
        entity?.device_id &&
        (reg.isAutoBatteryMappingEnabled() || entityId.startsWith("vacuum.")) &&
        !reg.isTemperatureCompanionSharingBattery(entityId)
      ) {
        const autoBat = reg.findBatteryEntityForDevice(entity.device_id);
        if (autoBat && autoBat !== entityId) {
          batteryEntityId = autoBat;
        }
      }
    }

    topLevel.set(entityId, {
      entityId,
      endpointId,
      domain: entityId.split(".")[0],
      kind,
      subEntityIds: [...subSet].sort(),
      ...(batteryEntityId ? { batteryEntityId } : {}),
      ...reg.entityNames(entityId, mapping?.customName),
    });
  }

  return {
    topLevel,
    absorbedBy,
    totalBeforeServerCap,
    standalone,
    composedPrimaryOnParent: reg.isComposedPrimaryOnParentEnabled(),
  };
}

export function computeBridgeTopologyDiff(
  params: ComputeBridgeTopologyDiffParams,
): BridgeTopologyDiff {
  const {
    bridgeData,
    draftFilter,
    draftFeatureFlags,
    haRegistry,
    mappingStorage,
    identityStorage,
    isCommissioned = false,
    fabricCount = 0,
  } = params;

  const baseline = simulateTopology(
    bridgeData,
    haRegistry,
    mappingStorage,
    identityStorage,
  );
  const proposedData: BridgeData = {
    ...bridgeData,
    filter: draftFilter,
    featureFlags: draftFeatureFlags ?? bridgeData.featureFlags,
  };
  const proposed = simulateTopology(
    proposedData,
    haRegistry,
    mappingStorage,
    identityStorage,
  );

  const added: TopologyEndpointEntry[] = [];
  const removed: TopologyEndpointEntry[] = [];
  const absorbed: TopologyAbsorbedEntry[] = [];
  const recomposed: TopologyRecomposedEntry[] = [];
  let unchanged = 0;

  for (const [entityId, entry] of proposed.topLevel) {
    if (!baseline.topLevel.has(entityId)) {
      added.push(entry);
    }
  }

  for (const [entityId, before] of baseline.topLevel) {
    const after = proposed.topLevel.get(entityId);
    if (!after) {
      const absorber = proposed.absorbedBy.get(entityId);
      if (absorber && proposed.topLevel.has(absorber.parent)) {
        absorbed.push({
          entityId,
          absorbedIntoEntityId: absorber.parent,
          role: absorber.role,
          name: before.name,
          deviceName: before.deviceName,
          areaName: before.areaName,
        });
      } else {
        removed.push(before);
      }
      continue;
    }

    const primaryTreeChanged =
      before.kind === "user_composed" &&
      after.kind === "user_composed" &&
      baseline.composedPrimaryOnParent !== proposed.composedPrimaryOnParent;

    const sameShape =
      !primaryTreeChanged &&
      before.kind === after.kind &&
      before.endpointId === after.endpointId &&
      before.batteryEntityId === after.batteryEntityId &&
      before.subEntityIds.length === after.subEntityIds.length &&
      before.subEntityIds.every((id, idx) => id === after.subEntityIds[idx]);

    if (sameShape) {
      unchanged++;
    } else {
      recomposed.push({
        entityId,
        endpointId: after.endpointId,
        beforeKind: before.kind,
        afterKind: after.kind,
        beforeSubEntityIds: before.subEntityIds,
        afterSubEntityIds: after.subEntityIds,
        name: after.name,
        deviceName: after.deviceName,
        areaName: after.areaName,
      });
    }
  }

  added.sort((a, b) => a.entityId.localeCompare(b.entityId));
  removed.sort((a, b) => a.entityId.localeCompare(b.entityId));
  absorbed.sort((a, b) => a.entityId.localeCompare(b.entityId));
  recomposed.sort((a, b) => a.entityId.localeCompare(b.entityId));

  const serverModeChanged = baseline.standalone !== proposed.standalone;
  const hasChanges =
    serverModeChanged ||
    added.length > 0 ||
    removed.length > 0 ||
    absorbed.length > 0 ||
    recomposed.length > 0;

  const warnings: string[] = [];
  if (serverModeChanged) {
    warnings.push("serverModeChanged");
  }
  if (
    isCommissioned &&
    fabricCount > 0 &&
    (removed.length > 0 || absorbed.length > 0 || recomposed.length > 0)
  ) {
    warnings.push("commissionedTopologyChange");
  }
  if (
    proposed.standalone &&
    proposed.totalBeforeServerCap > MAX_SERVER_MODE_DEVICES
  ) {
    warnings.push("serverModeCapExceeded");
  }

  return {
    hasChanges,
    isCommissioned,
    fabricCount,
    serverModeChanged,
    summary: {
      beforeEndpoints: baseline.topLevel.size,
      afterEndpoints: proposed.topLevel.size,
      added: added.length,
      removed: removed.length,
      absorbed: absorbed.length,
      recomposed: recomposed.length,
      unchanged,
    },
    added,
    removed,
    absorbed,
    recomposed,
    warnings,
  };
}
