import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  BridgeData,
  HomeAssistantEntityState,
} from "@home-assistant-matter-hub/common";
import { Environment, VariableService } from "@matter/general";
import { VendorId } from "@matter/main";
import { LevelControlServer, OnOffServer } from "@matter/main/behaviors";
import { LevelControl } from "@matter/main/clusters/level-control";
import { DeviceTypeConformanceService, ServerNode } from "@matter/main/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BridgeDataProvider } from "../../../../services/bridges/bridge-data-provider.js";
import { BridgeRegistry } from "../../../../services/bridges/bridge-registry.js";
import { EntityStateProvider } from "../../../../services/bridges/entity-state-provider.js";
import {
  type HomeAssistantAction,
  HomeAssistantActions,
} from "../../../../services/home-assistant/home-assistant-actions.js";
import { HomeAssistantConfig } from "../../../../services/home-assistant/home-assistant-config.js";
import type { HomeAssistantRegistry } from "../../../../services/home-assistant/home-assistant-registry.js";
import { AggregatorEndpoint } from "../../aggregator-endpoint.js";
import { LegacyEndpoint } from "../legacy-endpoint.js";
import {
  matterLevelToPercent,
  numberValueToPercent,
  percentToMatterLevel,
  percentToNumberValue,
} from "./index.js";

function makeState(
  entityId: string,
  value: string,
  attrs: Record<string, unknown>,
): HomeAssistantEntityState {
  return {
    entity_id: entityId,
    state: value,
    attributes: { friendly_name: entityId, ...attrs },
    context: { id: "ctx" },
    last_changed: "2026-01-01T00:00:00",
    last_updated: "2026-01-01T00:00:00",
  };
}

describe("number/input_number conversion math", () => {
  it("maps ranges linearly and snaps to step without floating point drift", () => {
    expect(numberValueToPercent(50, 0, 100)).toBe(0.5);
    expect(numberValueToPercent(30, 10, 50)).toBe(0.5);
    expect(numberValueToPercent(0, -10, 10)).toBe(0.5);
    expect(numberValueToPercent(5, 10, 10)).toBe(0);

    expect(percentToNumberValue(0.5, 0, 100, 1)).toBe(50);
    expect(percentToNumberValue(0.3, 0, 1, 0.1)).toBe(0.3);
    expect(percentToNumberValue(0.5, -10, 10, 1)).toBe(0);
    expect(percentToNumberValue(0.33, 10, 50, 0.5)).toBe(23);
    expect(percentToNumberValue(1, 10, 10, 1)).toBe(10);

    expect(matterLevelToPercent(1)).toBe(0);
    expect(matterLevelToPercent(127)).toBe(0.5);
    expect(matterLevelToPercent(254)).toBe(1);
    expect(percentToMatterLevel(0)).toBe(1);
    expect(percentToMatterLevel(0.5)).toBe(127);
    expect(percentToMatterLevel(1)).toBe(254);
  });
});

describe("number and input_number live ServerNode bringup (#7)", () => {
  let dir: string;
  let env: Environment;
  let server: ServerNode | undefined;
  let calls: Array<{ action: HomeAssistantAction; entityId: string }>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "hamh-number-"));
    env = new Environment("number-test", Environment.default);
    env.get(VariableService).set("storage.path", dir);
    calls = [];
    env.set(HomeAssistantActions, {
      call(action: HomeAssistantAction, entityId: string) {
        calls.push({ action, entityId });
      },
      fireEvent() {},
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

  async function mountEntities(
    entries: Array<[string, string, Record<string, unknown>]>,
    mappingOf?: (id: string) => Record<string, unknown> | undefined,
  ) {
    const entities: Record<string, unknown> = {};
    const states: Record<string, HomeAssistantEntityState> = {};
    for (const [id, val, attrs] of entries) {
      entities[id] = { entity_id: id, device_id: "dev1", unique_id: id };
      states[id] = makeState(id, val, attrs);
    }
    const ha = {
      entities,
      states,
      devices: { dev1: { id: "dev1", name: "Chime", manufacturer: "Zooz" } },
      labels: [],
      areas: new Map(),
    } as unknown as HomeAssistantRegistry;

    const data = new BridgeDataProvider({
      id: "b1",
      name: "Bridge",
      port: 0,
      filter: { include: [], exclude: [] },
      featureFlags: {},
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

    env.set(BridgeDataProvider, data);
    env.set(EntityStateProvider, new EntityStateProvider(ha));
    const registry = new BridgeRegistry(ha, data);

    server = await ServerNode.create({
      // biome-ignore lint/suspicious/noExplicitAny: env valid at runtime
      environment: env as any,
      id: "number-node",
      network: { port: 0 },
      commissioning: { passcode: 20202021, discriminator: 3840 },
      basicInformation: { vendorId: VendorId(0xfff1), productId: 0x8000 },
    });
    const aggregator = new AggregatorEndpoint("aggregator");
    await server.add(aggregator);

    const mounted = new Map<string, LegacyEndpoint>();
    for (const [id] of entries) {
      const mapping = mappingOf?.(id) as never;
      const ep = await LegacyEndpoint.create(registry, id, mapping);
      expect(ep).toBeDefined();
      await aggregator.add(ep!);
      mounted.set(id, ep!);
    }
    return { mounted, ha };
  }

  it("exposes number.* and input_number.* as conformant DimmablePlugInUnit and dispatches set_value", async () => {
    const { mounted } = await mountEntities([
      ["number.chime_volume", "50", { min: 0, max: 100, step: 1 }],
      ["input_number.vent_opening", "30", { min: 10, max: 50, step: 0.5 }],
    ]);

    const verdict = server!.env
      .get(DeviceTypeConformanceService)
      .validateNodeScope(server!, { refuse: false });
    expect([...verdict.values()].flat()).toEqual([]);

    const chime = mounted.get("number.chime_volume")!;
    expect(chime.stateOf(LevelControlServer).currentLevel).toBe(127);
    expect(chime.stateOf(OnOffServer).onOff).toBe(true);

    // Move to 75% (191/254 ≈ 75.2% -> snaps to 75)
    await chime.act((agent) =>
      agent.get(LevelControlServer).moveToLevelWithOnOff({
        level: 191,
        transitionTime: 0,
        optionsMask: {},
        optionsOverride: {},
      }),
    );
    expect(calls.at(-1)).toEqual({
      entityId: "number.chime_volume",
      action: { action: "number.set_value", data: { value: 75 } },
    });

    // Turn off -> min (0), then turn on -> restores last non-min value (75)
    await chime.act((agent) => agent.get(OnOffServer).off());
    expect(calls.at(-1)).toEqual({
      entityId: "number.chime_volume",
      action: { action: "number.set_value", data: { value: 0 } },
    });

    // Simulate HA updating state to 0, then turn back on
    await chime.updateStates({
      "number.chime_volume": makeState("number.chime_volume", "0", {
        min: 0,
        max: 100,
        step: 1,
      }),
    });
    await new Promise((r) => setTimeout(r, 80));
    await chime.act((agent) => agent.get(OnOffServer).on());
    expect(calls.at(-1)).toEqual({
      entityId: "number.chime_volume",
      action: { action: "number.set_value", data: { value: 75 } },
    });

    // input_number uses input_number.set_value and maps custom 10..50 range
    const vent = mounted.get("input_number.vent_opening")!;
    expect(vent.stateOf(LevelControlServer).currentLevel).toBe(127);
    await vent.act((agent) =>
      agent.get(LevelControlServer).moveToLevel({
        level: 254,
        transitionTime: 0,
        optionsMask: {},
        optionsOverride: {},
      }),
    );
    expect(calls.at(-1)).toEqual({
      entityId: "input_number.vent_opening",
      action: { action: "input_number.set_value", data: { value: 50 } },
    });

    // Step down
    await vent.act((agent) =>
      agent.get(LevelControlServer).step({
        stepMode: LevelControl.StepMode.Down,
        stepSize: 127,
        transitionTime: 0,
        optionsMask: {},
        optionsOverride: {},
      }),
    );
    expect(calls.at(-1)).toEqual({
      entityId: "input_number.vent_opening",
      action: { action: "input_number.set_value", data: { value: 30 } },
    });
  });

  it("routes dimmable_light override on number.* to number.set_value instead of light.turn_on", async () => {
    const { mounted } = await mountEntities(
      [["number.led_speed", "20", { min: 0, max: 100, step: 1 }]],
      () => ({
        entityId: "number.led_speed",
        matterDeviceType: "dimmable_light",
      }),
    );
    const ep = mounted.get("number.led_speed")!;
    expect(ep.type.deviceType).toBe(0x0101); // DimmableLight
    await ep.act((agent) =>
      agent.get(LevelControlServer).moveToLevelWithOnOff({
        level: 127,
        transitionTime: 0,
        optionsMask: {},
        optionsOverride: {},
      }),
    );
    expect(calls.at(-1)).toEqual({
      entityId: "number.led_speed",
      action: { action: "number.set_value", data: { value: 50 } },
    });
  });

  it("snaps optimistic currentLevel on coarse step and suppresses Google post-off moveToLevel (#434)", async () => {
    const { mounted } = await mountEntities([
      ["number.coarse_fan", "50", { min: 0, max: 100, step: 10 }],
    ]);
    const fan = mounted.get("number.coarse_fan")!;

    // 135/254 ≈ 53.1% -> snaps to 50 (same as current HA state 50, snapped level 127)
    await fan.act((agent) =>
      agent.get(LevelControlServer).moveToLevelWithOnOff({
        level: 160, // 63% -> snaps to 60 -> snapped Matter level = Math.round(0.6 * 254) = 152
        transitionTime: 0,
        optionsMask: {},
        optionsOverride: {},
      }),
    );
    expect(calls.at(-1)).toEqual({
      entityId: "number.coarse_fan",
      action: { action: "number.set_value", data: { value: 60 } },
    });
    // Optimistic currentLevel is stored as snapped 152 (not unsnapped 160)
    expect(fan.stateOf(LevelControlServer).currentLevel).toBe(152);

    // Google room-off: OnOff.off followed immediately by moveToLevelWithOnOff
    await fan.act((agent) => agent.get(OnOffServer).off());
    expect(calls.at(-1)).toEqual({
      entityId: "number.coarse_fan",
      action: { action: "number.set_value", data: { value: 0 } },
    });
    const callCountAfterOff = calls.length;

    await fan.act((agent) =>
      agent.get(LevelControlServer).moveToLevelWithOnOff({
        level: 152,
        transitionTime: 0,
        optionsMask: {},
        optionsOverride: {},
      }),
    );
    // Must suppress the follow-up set_value so the entity stays OFF
    expect(calls).toHaveLength(callCountAfterOff);
    expect(fan.stateOf(OnOffServer).onOff).toBe(false);
  });
});
