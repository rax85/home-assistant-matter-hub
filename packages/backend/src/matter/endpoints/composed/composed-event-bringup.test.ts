import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  BridgeData,
  EventDeviceAttributes,
  HomeAssistantEntityState,
} from "@home-assistant-matter-hub/common";
import { Environment, VariableService } from "@matter/general";
import { type Endpoint, VendorId } from "@matter/main";
import { PowerSourceServer } from "@matter/main/behaviors";
import { DeviceTypeConformanceService, ServerNode } from "@matter/main/node";
import { Namespace } from "@matter/main/types";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BridgeDataProvider } from "../../../services/bridges/bridge-data-provider.js";
import { BridgeRegistry } from "../../../services/bridges/bridge-registry.js";
import { EntityStateProvider } from "../../../services/bridges/entity-state-provider.js";
import { HomeAssistantActions } from "../../../services/home-assistant/home-assistant-actions.js";
import { HomeAssistantConfig } from "../../../services/home-assistant/home-assistant-config.js";
import type { HomeAssistantRegistry } from "../../../services/home-assistant/home-assistant-registry.js";
import { AggregatorEndpoint } from "../aggregator-endpoint.js";
import { LegacyEndpoint } from "../legacy/legacy-endpoint.js";
import { ComposedEventEndpoint } from "./composed-event-endpoint.js";

function makeEventState(
  entityId: string,
  timestamp: string,
  eventType: string,
  eventTypes: string[] = [
    "press",
    "double_press",
    "long_press",
    "long_release",
  ],
): HomeAssistantEntityState<EventDeviceAttributes> {
  return {
    entity_id: entityId,
    state: timestamp,
    attributes: {
      friendly_name: entityId,
      event_type: eventType,
      event_types: eventTypes,
    },
    context: { id: "ctx" },
    last_changed: timestamp,
    last_updated: timestamp,
  };
}

function tagOf(endpoint: Endpoint) {
  // biome-ignore lint/suspicious/noExplicitAny: read descriptor state
  return (endpoint.state as any).descriptor.tagList?.map(
    (t: { namespaceId: number; tag: number }) => [t.namespaceId, t.tag],
  );
}

describe("Composed Multi-Button Event Scene Controller (#2)", () => {
  let dir: string;
  let env: Environment;
  let server: ServerNode | undefined;
  let firedEvents: Array<{ eventType: string; data: Record<string, unknown> }>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "hamh-event-composed-"));
    env = new Environment("event-composed", Environment.default);
    env.get(VariableService).set("storage.path", dir);
    firedEvents = [];
    env.set(HomeAssistantActions, {
      call() {},
      fireEvent(eventType: string, data: Record<string, unknown>) {
        firedEvents.push({ eventType, data });
      },
      // biome-ignore lint/suspicious/noExplicitAny: test stub
    } as any);
    env.set(HomeAssistantConfig, {
      unitSystem: { temperature: "°C" },
      // biome-ignore lint/suspicious/noExplicitAny: test stub
    } as any);
  });

  afterEach(async () => {
    await server?.close().catch(() => {});
    server = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  function makeZen32Registry(): HomeAssistantRegistry {
    const entities: Record<string, unknown> = {
      // Intentionally out of order to verify deterministic numeric button sorting
      "event.zen32_scene_003": {
        entity_id: "event.zen32_scene_003",
        device_id: "dev_zen32",
        original_name: "Scene 003",
      },
      "event.zen32_scene_001": {
        entity_id: "event.zen32_scene_001",
        device_id: "dev_zen32",
        original_name: "Scene 001",
      },
      "event.zen32_scene_005": {
        entity_id: "event.zen32_scene_005",
        device_id: "dev_zen32",
        original_name: "Scene 005",
      },
      "event.zen32_scene_002": {
        entity_id: "event.zen32_scene_002",
        device_id: "dev_zen32",
        original_name: "Scene 002",
      },
      "event.zen32_scene_004": {
        entity_id: "event.zen32_scene_004",
        device_id: "dev_zen32",
        original_name: "Scene 004",
      },
      "sensor.zen32_battery": {
        entity_id: "sensor.zen32_battery",
        device_id: "dev_zen32",
      },
    };
    const states: Record<string, HomeAssistantEntityState> = {
      "event.zen32_scene_001": makeEventState(
        "event.zen32_scene_001",
        "2026-01-01T00:00:00",
        "press",
      ),
      "event.zen32_scene_002": makeEventState(
        "event.zen32_scene_002",
        "2026-01-01T00:00:00",
        "press",
      ),
      "event.zen32_scene_003": makeEventState(
        "event.zen32_scene_003",
        "2026-01-01T00:00:00",
        "press",
      ),
      "event.zen32_scene_004": makeEventState(
        "event.zen32_scene_004",
        "2026-01-01T00:00:00",
        "press",
      ),
      "event.zen32_scene_005": makeEventState(
        "event.zen32_scene_005",
        "2026-01-01T00:00:00",
        "press",
        ["press", "long_press"],
      ),
      "sensor.zen32_battery": {
        entity_id: "sensor.zen32_battery",
        state: "92",
        attributes: {
          friendly_name: "ZEN32 Battery",
          device_class: "battery",
          unit_of_measurement: "%",
        },
        context: { id: "ctx" },
        last_changed: "2026-01-01T00:00:00",
        last_updated: "2026-01-01T00:00:00",
      },
    };
    return {
      entities,
      states,
      devices: {
        dev_zen32: {
          id: "dev_zen32",
          name: "Zooz ZEN32 Scene Controller",
          manufacturer: "Zooz",
        },
      },
      labels: [],
      areas: new Map(),
    } as unknown as HomeAssistantRegistry;
  }

  function makeProvider(flags: Record<string, boolean> = {}) {
    return new BridgeDataProvider({
      id: "b1",
      name: "Bridge",
      port: 0,
      filter: { include: [], exclude: [] },
      featureFlags: flags,
      basicInformation: {
        vendorId: 0xfff1,
        vendorName: "t",
        productId: 0x8000,
        productName: "t",
        productLabel: "t",
        hardwareVersion: 1,
        softwareVersion: 1,
      },
    } as unknown as BridgeData);
  }

  it("composes 5 same-device event.* entities with CommonNumber tags 1..5, parent battery, and immediate rapid press flushing", async () => {
    const ha = makeZen32Registry();
    const data = makeProvider();
    env.set(BridgeDataProvider, data);
    env.set(EntityStateProvider, new EntityStateProvider(ha));
    const registry = new BridgeRegistry(ha, data);

    expect(registry.composedEventCompanions("event.zen32_scene_001")).toEqual([
      "event.zen32_scene_002",
      "event.zen32_scene_003",
      "event.zen32_scene_004",
      "event.zen32_scene_005",
    ]);

    for (const id of [
      "event.zen32_scene_002",
      "event.zen32_scene_003",
      "event.zen32_scene_004",
      "event.zen32_scene_005",
    ]) {
      expect(registry.isComposedSubEntityUsed(id)).toBe(true);
      expect(await LegacyEndpoint.create(registry, id)).toBeUndefined();
    }

    const composed = (await LegacyEndpoint.create(
      registry,
      "event.zen32_scene_001",
    )) as unknown as ComposedEventEndpoint;
    expect(composed).toBeInstanceOf(ComposedEventEndpoint);

    server = await ServerNode.create({
      // biome-ignore lint/suspicious/noExplicitAny: env valid at runtime
      environment: env as any,
      id: "event-composed-node",
      network: { port: 0 },
      commissioning: { passcode: 20202021, discriminator: 3840 },
      basicInformation: { vendorId: VendorId(0xfff1), productId: 0x8000 },
    });
    const aggregator = new AggregatorEndpoint("aggregator");
    await server.add(aggregator);
    await aggregator.add(composed);

    // Zero TAGLIST or device-type conformance violations
    const verdict = server.env
      .get(DeviceTypeConformanceService)
      .validateNodeScope(server, { refuse: false });
    expect([...verdict.values()].flat()).toEqual([]);

    const parts = [...composed.parts];
    expect(parts).toHaveLength(5);
    expect(parts.map((p) => [p.id, tagOf(p)])).toEqual([
      ["event_zen32_scene_001_button_1", [[Namespace.CommonNumber, 1]]],
      ["event_zen32_scene_001_button_2", [[Namespace.CommonNumber, 2]]],
      ["event_zen32_scene_001_button_3", [[Namespace.CommonNumber, 3]]],
      ["event_zen32_scene_001_button_4", [[Namespace.CommonNumber, 4]]],
      ["event_zen32_scene_001_button_5", [[Namespace.CommonNumber, 5]]],
    ]);

    // Parent carries device battery
    expect(
      (composed.stateOf(PowerSourceServer) as { batPercentRemaining?: number })
        .batPercentRemaining,
    ).toBe(184);

    // Rapid sequential updates on button 2 (<5ms apart) must NOT be coalesced by debounce
    firedEvents.length = 0;
    const press1 = makeEventState(
      "event.zen32_scene_002",
      "2026-01-01T00:01:00.000",
      "long_press",
    );
    const press2 = makeEventState(
      "event.zen32_scene_002",
      "2026-01-01T00:01:00.004",
      "long_release",
    );
    await composed.updateStates({
      ...ha.states,
      "event.zen32_scene_002": press1,
    });
    await composed.updateStates({
      ...ha.states,
      "event.zen32_scene_002": press2,
    });
    // updateStates dispatches non-blocking onto updateEntityState's per-endpoint chain
    await new Promise((r) => setTimeout(r, 40));

    expect(firedEvents.map((e) => e.data.event_type)).toEqual([
      "long_press",
      "long_release",
    ]);
  });

  it("does not suppress stateful sibling buttons when button 1 has no initial state", () => {
    const ha = makeZen32Registry();
    delete ha.states["event.zen32_scene_001"];
    const registry = new BridgeRegistry(ha, makeProvider());
    expect(
      registry.composedEventCompanions("event.zen32_scene_001"),
    ).toBeUndefined();
    expect(registry.composedEventCompanions("event.zen32_scene_002")).toEqual([
      "event.zen32_scene_003",
      "event.zen32_scene_004",
      "event.zen32_scene_005",
    ]);
  });

  it("keeps event.* entities standalone when autoComposedDevices is false", () => {
    const ha = makeZen32Registry();
    const registry = new BridgeRegistry(
      ha,
      makeProvider({ autoComposedDevices: false }),
    );
    expect(
      registry.composedEventCompanions("event.zen32_scene_001"),
    ).toBeUndefined();
    expect(registry.isComposedSubEntityUsed("event.zen32_scene_002")).toBe(
      false,
    );
  });
});
