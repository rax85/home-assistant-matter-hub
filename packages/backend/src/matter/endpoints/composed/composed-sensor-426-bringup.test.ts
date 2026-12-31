import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type HomeAssistantEntityState,
  HomeAssistantMatcherType,
} from "@home-assistant-matter-hub/common";
import { Environment, Logger, VariableService } from "@matter/general";
import { VendorId } from "@matter/main";
import { ServerNode } from "@matter/main/node";
import type { Connection } from "home-assistant-js-websocket";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BridgeDataProvider } from "../../../services/bridges/bridge-data-provider.js";
import { BridgeRegistry } from "../../../services/bridges/bridge-registry.js";
import { EntityStateProvider } from "../../../services/bridges/entity-state-provider.js";
import {
  type HomeAssistantAction,
  HomeAssistantActions,
} from "../../../services/home-assistant/home-assistant-actions.js";
import type { HomeAssistantClient } from "../../../services/home-assistant/home-assistant-client.js";
import { HomeAssistantConfig } from "../../../services/home-assistant/home-assistant-config.js";
import {
  HomeAssistantRegistry,
  type HomeAssistantStates,
} from "../../../services/home-assistant/home-assistant-registry.js";
import { HomeAssistantEntityBehavior } from "../../behaviors/home-assistant-entity-behavior.js";
import { AggregatorEndpoint } from "../aggregator-endpoint.js";
import { LegacyEndpoint } from "../legacy/legacy-endpoint.js";
import type { ComposedSensorEndpoint } from "./composed-sensor-endpoint.js";

// #426: same class of bug as #408, in the auto-composed temperature sensor
// path this time. buildEntityPayload in composed-sensor-endpoint.ts read the
// filtered registry maps, so a humidity or pressure sensor sitting outside
// the bridge filter silently dropped its sub-endpoint, while the battery
// (read through EntityStateProvider, not buildEntityPayload) kept working.
// The fix reads the full registry for the sub-entities, mirroring #408.

const TEMPERATURE = "sensor.x_temperature";
const HUMIDITY = "sensor.x_humidity";
const PRESSURE = "sensor.x_pressure";
const BATTERY = "sensor.x_battery";

function state(
  entityId: string,
  value: string,
  deviceClass: string,
  unit?: string,
): HomeAssistantEntityState {
  return {
    entity_id: entityId,
    state: value,
    attributes: {
      friendly_name: entityId,
      device_class: deviceClass,
      unit_of_measurement: unit,
    },
    context: { id: "ctx" },
    last_changed: "2026-01-01T00:00:00",
    last_updated: "2026-01-01T00:00:00",
  };
}

// one HA device with a temperature sensor plus humidity/pressure/battery
// siblings that all sit outside the bridge filter
function haRegistry(): HomeAssistantRegistry {
  const entities = {
    [TEMPERATURE]: { entity_id: TEMPERATURE, device_id: "dev1" },
    [HUMIDITY]: { entity_id: HUMIDITY, device_id: "dev1" },
    [PRESSURE]: { entity_id: PRESSURE, device_id: "dev1" },
    [BATTERY]: { entity_id: BATTERY, device_id: "dev1" },
  };
  const states: HomeAssistantStates = {
    [TEMPERATURE]: state(TEMPERATURE, "21.5", "temperature", "°C"),
    [HUMIDITY]: state(HUMIDITY, "55", "humidity", "%"),
    [PRESSURE]: state(PRESSURE, "1013", "pressure", "hPa"),
    [BATTERY]: state(BATTERY, "80", "battery", "%"),
  };
  return {
    entities,
    states,
    devices: { dev1: { id: "dev1", name: "Sensor Hub" } },
    labels: [],
    areas: new Map(),
    // biome-ignore lint/suspicious/noExplicitAny: minimal registry stub
  } as any;
}

function dataProvider(): BridgeDataProvider {
  // only the temperature entity matches the bridge filter; humidity, pressure
  // and battery live on the same HA device but stay outside it
  const include = [
    { type: HomeAssistantMatcherType.Pattern, value: "*_temperature" },
  ];
  return new BridgeDataProvider({
    id: "b",
    name: "b",
    port: 0,
    filter: { include, exclude: [], includeMode: "any" },
    featureFlags: { autoComposedDevices: true },
    basicInformation: {
      vendorId: 0xfff1,
      vendorName: "t",
      productName: "t",
      productLabel: "t",
      hardwareVersion: 1,
      softwareVersion: 1,
      // biome-ignore lint/suspicious/noExplicitAny: test fixture
    } as any,
    // biome-ignore lint/suspicious/noExplicitAny: test fixture
  } as any);
}

function bridgeRegistry(): BridgeRegistry {
  return new BridgeRegistry(haRegistry(), dataProvider());
}

let dir: string;
let env: Environment;
let counter = 0;
let server: ServerNode | undefined;
let batteryPercent = 80;

beforeEach(() => {
  batteryPercent = 80;
  dir = mkdtempSync(join(tmpdir(), "hamh-426-"));
  env = new Environment("test", Environment.default);
  env.get(VariableService).set("storage.path", dir);
  env.set(BridgeDataProvider, dataProvider());
  env.set(HomeAssistantActions, {
    call(_action: HomeAssistantAction) {},
    fireEvent() {},
    // biome-ignore lint/suspicious/noExplicitAny: test stub
  } as any);
  env.set(HomeAssistantConfig, {
    unitSystem: { temperature: "°C" },
    // biome-ignore lint/suspicious/noExplicitAny: test stub
  } as any);
  env.set(EntityStateProvider, {
    getState: () => undefined,
    getNumericState: () => undefined,
    getBatteryPercent: (id: string) => (id === BATTERY ? batteryPercent : null),
    // biome-ignore lint/suspicious/noExplicitAny: test stub
  } as any);
});

afterEach(async () => {
  await server?.close().catch(() => {});
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

async function create(): Promise<ComposedSensorEndpoint> {
  const registry = bridgeRegistry();
  // no explicit mapping: this drives the real auto-finders in
  // LegacyEndpoint.create (humidity/pressure/battery auto-assignment) and
  // then the ComposedSensorEndpoint dispatch, exactly as the bridge does.
  const endpoint = await LegacyEndpoint.create(registry, TEMPERATURE);
  return endpoint as unknown as ComposedSensorEndpoint;
}

async function mount(endpoint: ComposedSensorEndpoint) {
  server = await ServerNode.create({
    // biome-ignore lint/suspicious/noExplicitAny: env valid at runtime
    environment: env as any,
    id: `composed426-node-${counter++}`,
    network: { port: 0 },
    commissioning: { passcode: 20202021, discriminator: 3840 },
    basicInformation: { vendorId: VendorId(0xfff1), productId: 0x8000 },
  });
  const aggregator = new AggregatorEndpoint("aggregator");
  await server.add(aggregator);
  await aggregator.add(endpoint);
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("composed sensor endpoint with out-of-filter humidity and pressure subs (#426)", () => {
  it("mounts the complete composed sensor on the first startup after group attributes arrive", async () => {
    vi.useFakeTimers();
    const snapshot = haRegistry();
    let ready = false;
    const connection = {
      connected: true,
      sendMessagePromise: vi.fn((message: { type: string }) => {
        if (message.type === "config/entity_registry/list") {
          return Promise.resolve(
            Object.values(snapshot.entities).map((entity) => ({
              ...entity,
              platform: "group",
            })),
          );
        }
        if (message.type === "get_states") {
          return Promise.resolve(
            Object.values(snapshot.states).map((value) =>
              ready
                ? value
                : { ...value, state: "unavailable", attributes: {} },
            ),
          );
        }
        return Promise.resolve([]);
      }),
    } as unknown as Connection;
    const registry = new HomeAssistantRegistry(
      { connection, haRunning: true } as HomeAssistantClient,
      {
        url: "http://x",
        accessToken: "t",
        refreshInterval: 60,
        messageTimeoutMs: 60_000,
      },
    );
    try {
      const initialized = vi.fn();
      void registry.construction.then(initialized);
      await vi.advanceTimersByTimeAsync(1);
      expect(initialized).not.toHaveBeenCalled();
      ready = true;
      await vi.advanceTimersByTimeAsync(3000);
      await registry.construction;
    } finally {
      vi.useRealTimers();
    }

    const endpoint = await LegacyEndpoint.create(
      new BridgeRegistry(registry, dataProvider()),
      TEMPERATURE,
    );
    expect(endpoint).toBeDefined();
    await mount(endpoint as unknown as ComposedSensorEndpoint);
    expect(
      [...endpoint!.parts]
        .map(
          (part) => part.stateOf(HomeAssistantEntityBehavior).entity.entity_id,
        )
        .sort(),
    ).toEqual([TEMPERATURE, HUMIDITY, PRESSURE].sort());
  });

  it("composes humidity and pressure sub-endpoints that do not match the bridge filter", async () => {
    const endpoint = await create();

    expect(endpoint).toBeDefined();
    // temperature sub + humidity sub + pressure sub
    expect([...endpoint.parts].length).toBe(3);

    expect(endpoint.mappedEntityIds).toContain(HUMIDITY);
    expect(endpoint.mappedEntityIds).toContain(PRESSURE);

    await mount(endpoint);

    const subEntityIds = [...endpoint.parts].map(
      (p) => p.stateOf(HomeAssistantEntityBehavior).entity.entity_id,
    );
    expect(subEntityIds).toContain(HUMIDITY);
    expect(subEntityIds).toContain(PRESSURE);
  });

  it("keeps the parent battery working alongside the out-of-filter subs", async () => {
    const endpoint = await create();
    await mount(endpoint);
    await delay(50);

    // batPercentRemaining is half-percent units, so 80% becomes 160
    // biome-ignore lint/suspicious/noExplicitAny: read cluster state off parent
    const power = (endpoint.state as any).powerSource;
    expect(power.batPercentRemaining).toBe(160);
  });

  it("pushes a battery-only change to the parent PowerSource", async () => {
    const endpoint = await create();
    await mount(endpoint);
    const states: HomeAssistantStates = {
      [TEMPERATURE]: state(TEMPERATURE, "21.5", "temperature", "°C"),
      [HUMIDITY]: state(HUMIDITY, "55", "humidity", "%"),
      [PRESSURE]: state(PRESSURE, "1013", "pressure", "hPa"),
      [BATTERY]: state(BATTERY, "80", "battery", "%"),
    };
    await endpoint.updateStates(states);
    await delay(200);

    // the temperature stays put, only the battery moves
    batteryPercent = 55;
    await endpoint.updateStates({
      ...states,
      [BATTERY]: state(BATTERY, "55", "battery", "%"),
    });
    await delay(200);

    // biome-ignore lint/suspicious/noExplicitAny: read cluster state off parent
    expect((endpoint.state as any).powerSource.batPercentRemaining).toBe(110);
  });

  it("goes unavailable when HA removes an entity and recovers when it returns", async () => {
    const endpoint = await create();
    await mount(endpoint);
    await delay(50);
    const states: HomeAssistantStates = {
      [TEMPERATURE]: state(TEMPERATURE, "21.5", "temperature", "°C"),
      [HUMIDITY]: state(HUMIDITY, "55", "humidity", "%"),
      [PRESSURE]: state(PRESSURE, "1013", "pressure", "hPa"),
      [BATTERY]: state(BATTERY, "80", "battery", "%"),
    };
    const { [TEMPERATURE]: _primary, ...withoutPrimary } = states;
    const { [HUMIDITY]: _humidity, ...withoutHumidity } = states;
    // [parent reachable, temperature, humidity]
    const push = async (next: HomeAssistantStates) => {
      await endpoint.updateStates(next);
      await delay(200);
      // biome-ignore lint/suspicious/noExplicitAny: read cluster state
      const subs = [...endpoint.parts].map((p) => p.state as any);
      return [
        // biome-ignore lint/suspicious/noExplicitAny: read cluster state
        (endpoint.state as any).bridgedDeviceBasicInformation.reachable,
        subs.find((s) => s.temperatureMeasurement).temperatureMeasurement
          .measuredValue,
        subs.find((s) => s.relativeHumidityMeasurement)
          .relativeHumidityMeasurement.measuredValue,
      ];
    };
    const error = vi.spyOn(Logger.prototype, "error");

    // HA has not reported the primary yet
    expect(await push(withoutPrimary)).toEqual([true, 2150, 5500]);
    expect(await push(states)).toEqual([true, 2150, 5500]);
    expect(await push(withoutPrimary)).toEqual([false, null, 5500]);
    expect(await push(states)).toEqual([true, 2150, 5500]);
    expect(await push(withoutHumidity)).toEqual([true, 2150, null]);
    expect(await push(states)).toEqual([true, 2150, 5500]);
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it("keeps live updates flowing to an out-of-filter humidity sub-endpoint", async () => {
    const endpoint = await create();
    await mount(endpoint);

    const states: HomeAssistantStates = {
      [TEMPERATURE]: state(TEMPERATURE, "21.5", "temperature", "°C"),
      [HUMIDITY]: state(HUMIDITY, "70", "humidity", "%"),
      [PRESSURE]: state(PRESSURE, "1013", "pressure", "hPa"),
      [BATTERY]: state(BATTERY, "80", "battery", "%"),
    };
    await endpoint.updateStates(states);
    await delay(200); // scheduleUpdate debounces 50ms then flushes async

    const sub = [...endpoint.parts].find(
      (p) =>
        p.stateOf(HomeAssistantEntityBehavior).entity.entity_id === HUMIDITY,
    );
    expect(sub).toBeDefined();
    expect(sub!.stateOf(HomeAssistantEntityBehavior).entity.state.state).toBe(
      "70",
    );
  });

  it("composes a 5-in-1 Z-Wave multi-sensor by default without dew_point hijacking companions", async () => {
    const DEW_POINT = "sensor.zse40_dew_point";
    const AIR_TEMP = "sensor.zse40_air_temperature";
    const Z_HUM = "sensor.zse40_humidity";
    const Z_LUX = "sensor.zse40_illuminance";
    const Z_MOTION = "binary_sensor.zse40_motion";
    const Z_BATT = "sensor.zse40_battery";
    const zHa = {
      entities: {
        [DEW_POINT]: { entity_id: DEW_POINT, device_id: "zwave1" },
        [AIR_TEMP]: { entity_id: AIR_TEMP, device_id: "zwave1" },
        [Z_HUM]: { entity_id: Z_HUM, device_id: "zwave1" },
        [Z_LUX]: { entity_id: Z_LUX, device_id: "zwave1" },
        [Z_MOTION]: { entity_id: Z_MOTION, device_id: "zwave1" },
        [Z_BATT]: { entity_id: Z_BATT, device_id: "zwave1" },
      },
      states: {
        [DEW_POINT]: state(DEW_POINT, "12.0", "temperature", "°C"),
        [AIR_TEMP]: state(AIR_TEMP, "22.5", "temperature", "°C"),
        [Z_HUM]: state(Z_HUM, "48", "humidity", "%"),
        [Z_LUX]: state(Z_LUX, "100", "illuminance", "lx"),
        [Z_MOTION]: state(Z_MOTION, "on", "motion"),
        [Z_BATT]: state(Z_BATT, "80", "battery", "%"),
      },
      devices: { zwave1: { id: "zwave1", name: "Zooz 4-in-1" } },
      labels: [],
      areas: new Map(),
      // biome-ignore lint/suspicious/noExplicitAny: minimal registry stub
    } as any;
    env.set(EntityStateProvider, {
      getState: () => undefined,
      getNumericState: () => undefined,
      getBatteryPercent: (id: string) => (id === Z_BATT ? 80 : null),
      // biome-ignore lint/suspicious/noExplicitAny: test stub
    } as any);
    const defaultProvider = new BridgeDataProvider({
      id: "b-zwave",
      name: "b-zwave",
      port: 0,
      filter: { include: [], exclude: [], includeMode: "any" },
      featureFlags: {},
      basicInformation: {
        vendorId: 0xfff1,
        vendorName: "t",
        productName: "t",
        productLabel: "t",
        hardwareVersion: 1,
        softwareVersion: 1,
        // biome-ignore lint/suspicious/noExplicitAny: test fixture
      } as any,
      // biome-ignore lint/suspicious/noExplicitAny: test fixture
    } as any);
    const zRegistry = new BridgeRegistry(zHa, defaultProvider);

    // air_temperature claims humidity, illuminance, and motion; dew_point does not
    expect(zRegistry.composedTemperatureCompanions(DEW_POINT)).toBeUndefined();
    expect(zRegistry.composedTemperatureCompanions(AIR_TEMP)).toEqual({
      humidityEntityId: Z_HUM,
      illuminanceEntityId: Z_LUX,
      occupancyEntityId: Z_MOTION,
    });

    const endpoint = (await LegacyEndpoint.create(
      zRegistry,
      AIR_TEMP,
    )) as unknown as ComposedSensorEndpoint;
    expect(endpoint).toBeDefined();
    expect([...endpoint.parts]).toHaveLength(4);

    await mount(endpoint);
    await delay(50);

    // biome-ignore lint/suspicious/noExplicitAny: read cluster state off mounted endpoints
    expect((endpoint.state as any).powerSource.batPercentRemaining).toBe(160);
    const luxSub = [...endpoint.parts].find(
      (p) => p.stateOf(HomeAssistantEntityBehavior).entity.entity_id === Z_LUX,
    )!;
    const occSub = [...endpoint.parts].find(
      (p) =>
        p.stateOf(HomeAssistantEntityBehavior).entity.entity_id === Z_MOTION,
    )!;
    // 100 lx -> round(10000 * log10(100) + 1) = 20001
    // biome-ignore lint/suspicious/noExplicitAny: read cluster state
    expect((luxSub.state as any).illuminanceMeasurement.measuredValue).toBe(
      20001,
    );
    // biome-ignore lint/suspicious/noExplicitAny: read cluster state
    expect((occSub.state as any).occupancySensing.occupancy.occupied).toBe(
      true,
    );

    // Live updates propagate to illuminance and occupancy sub-endpoints
    await endpoint.updateStates({
      ...zHa.states,
      [Z_LUX]: state(Z_LUX, "10", "illuminance", "lx"),
      [Z_MOTION]: state(Z_MOTION, "off", "motion"),
    });
    await delay(200);
    // 10 lx -> round(10000 * log10(10) + 1) = 10001
    // biome-ignore lint/suspicious/noExplicitAny: read cluster state
    expect((luxSub.state as any).illuminanceMeasurement.measuredValue).toBe(
      10001,
    );
    // biome-ignore lint/suspicious/noExplicitAny: read cluster state
    expect((occSub.state as any).occupancySensing.occupancy.occupied).toBe(
      false,
    );
  });
});
