import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  BridgeData,
  HomeAssistantEntityState,
} from "@home-assistant-matter-hub/common";
import { Environment, VariableService } from "@matter/general";
import { VendorId } from "@matter/main";
import {
  AirQualityServer,
  CarbonDioxideConcentrationMeasurementServer,
  FormaldehydeConcentrationMeasurementServer,
  Pm25ConcentrationMeasurementServer,
  PowerSourceServer,
  RadonConcentrationMeasurementServer,
  RelativeHumidityMeasurementServer,
  TemperatureMeasurementServer,
  TotalVolatileOrganicCompoundsConcentrationMeasurementServer,
} from "@matter/main/behaviors";
import { AirQuality, ConcentrationMeasurement } from "@matter/main/clusters";
import { DeviceTypeConformanceService, ServerNode } from "@matter/main/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BridgeDataProvider } from "../../../../../services/bridges/bridge-data-provider.js";
import { BridgeRegistry } from "../../../../../services/bridges/bridge-registry.js";
import { EntityStateProvider } from "../../../../../services/bridges/entity-state-provider.js";
import { HomeAssistantActions } from "../../../../../services/home-assistant/home-assistant-actions.js";
import { HomeAssistantConfig } from "../../../../../services/home-assistant/home-assistant-config.js";
import type { HomeAssistantRegistry } from "../../../../../services/home-assistant/home-assistant-registry.js";
import { AggregatorEndpoint } from "../../../aggregator-endpoint.js";
import { LegacyEndpoint } from "../../legacy-endpoint.js";

function makeSensorState(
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
      ...(unit ? { unit_of_measurement: unit } : {}),
    },
    context: { id: "ctx" },
    last_changed: "2026-01-01T00:00:00",
    last_updated: "2026-01-01T00:00:00",
  };
}

describe("Unified Multi-Metric Air Quality Sensor (0x002C) (#1)", () => {
  let dir: string;
  let env: Environment;
  let server: ServerNode | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "hamh-aq-"));
    env = new Environment("aq-test", Environment.default);
    env.get(VariableService).set("storage.path", dir);
    env.set(HomeAssistantActions, {
      call() {},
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

  function makeAirthingsRegistry(): HomeAssistantRegistry {
    const defs: Array<[string, string, string, string?]> = [
      ["sensor.view_pm25", "10", "pm25", "µg/m³"],
      ["sensor.view_co2", "650", "carbon_dioxide", "ppm"],
      ["sensor.view_tvoc", "180", "volatile_organic_compounds_parts", "ppb"],
      ["sensor.view_radon", "45", "radon", "Bq/m³"],
      ["sensor.view_hcho", "20", "formaldehyde", "µg/m³"],
      ["sensor.view_temp", "22.5", "temperature", "°C"],
      ["sensor.view_hum", "46", "humidity", "%"],
      ["sensor.view_bat", "88", "battery", "%"],
    ];
    const entities: Record<string, unknown> = {};
    const states: Record<string, HomeAssistantEntityState> = {};
    for (const [id, val, cls, unit] of defs) {
      entities[id] = { entity_id: id, device_id: "dev_aq", unique_id: id };
      states[id] = makeSensorState(id, val, cls, unit);
    }
    return {
      entities,
      states,
      devices: {
        dev_aq: {
          id: "dev_aq",
          name: "Airthings View Plus",
          manufacturer: "Airthings",
        },
      },
      labels: [],
      areas: new Map(),
    } as unknown as HomeAssistantRegistry;
  }

  function makeBridgeProvider(flags: Record<string, boolean> = {}) {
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

  it("stacks multi-metric AQ + temp + humidity + battery onto one conformant 0x002C endpoint and rolls up worst AQI", async () => {
    const ha = makeAirthingsRegistry();
    const data = makeBridgeProvider();
    env.set(BridgeDataProvider, data);
    env.set(EntityStateProvider, new EntityStateProvider(ha));
    const registry = new BridgeRegistry(ha, data);

    // pm25 has highest priority when no aqi entity exists
    const companions = registry.unifiedAirQualityCompanions("sensor.view_pm25");
    expect(companions).toEqual({
      pm25EntityId: "sensor.view_pm25",
      co2EntityId: "sensor.view_co2",
      tvocEntityId: "sensor.view_tvoc",
      radonEntityId: "sensor.view_radon",
      formaldehydeEntityId: "sensor.view_hcho",
      temperatureEntityId: "sensor.view_temp",
      humidityEntityId: "sensor.view_hum",
    });

    // All sibling metrics + temp + humidity are claimed so no duplicate tiles spawn
    for (const id of [
      "sensor.view_co2",
      "sensor.view_tvoc",
      "sensor.view_radon",
      "sensor.view_hcho",
      "sensor.view_temp",
      "sensor.view_hum",
    ]) {
      expect(registry.isComposedSubEntityUsed(id)).toBe(true);
      expect(await LegacyEndpoint.create(registry, id)).toBeUndefined();
    }
    expect(
      await LegacyEndpoint.create(registry, "sensor.view_bat"),
    ).toBeUndefined();

    const aqEndpoint = await LegacyEndpoint.create(
      registry,
      "sensor.view_pm25",
    );
    expect(aqEndpoint).toBeDefined();
    expect(aqEndpoint!.type.deviceType).toBe(0x002c);
    expect(aqEndpoint!.mappedEntityIds).toEqual(
      expect.arrayContaining([
        "sensor.view_co2",
        "sensor.view_tvoc",
        "sensor.view_radon",
        "sensor.view_hcho",
        "sensor.view_temp",
        "sensor.view_hum",
        "sensor.view_bat",
      ]),
    );

    server = await ServerNode.create({
      // biome-ignore lint/suspicious/noExplicitAny: env valid at runtime
      environment: env as any,
      id: "aq-node",
      network: { port: 0 },
      commissioning: { passcode: 20202021, discriminator: 3840 },
      basicInformation: { vendorId: VendorId(0xfff1), productId: 0x8000 },
    });
    const aggregator = new AggregatorEndpoint("aggregator");
    await server.add(aggregator);
    await aggregator.add(aqEndpoint!);

    const verdict = server.env
      .get(DeviceTypeConformanceService)
      .validateNodeScope(server, { refuse: false });
    expect([...verdict.values()].flat()).toEqual([]);

    const NumericPm25 = Pm25ConcentrationMeasurementServer.with(
      ConcentrationMeasurement.Feature.NumericMeasurement,
    );
    const NumericCo2 = CarbonDioxideConcentrationMeasurementServer.with(
      ConcentrationMeasurement.Feature.NumericMeasurement,
    );
    const NumericTvoc =
      TotalVolatileOrganicCompoundsConcentrationMeasurementServer.with(
        ConcentrationMeasurement.Feature.NumericMeasurement,
      );
    const NumericRadon = RadonConcentrationMeasurementServer.with(
      ConcentrationMeasurement.Feature.NumericMeasurement,
    );
    const NumericFormaldehyde = FormaldehydeConcentrationMeasurementServer.with(
      ConcentrationMeasurement.Feature.NumericMeasurement,
    );

    expect(aqEndpoint!.stateOf(NumericPm25).measuredValue).toBe(10);
    expect(aqEndpoint!.stateOf(NumericCo2).measuredValue).toBe(650);
    expect(aqEndpoint!.stateOf(NumericTvoc).measuredValue).toBe(180);
    expect(aqEndpoint!.stateOf(NumericTvoc).measurementUnit).toBe(
      ConcentrationMeasurement.MeasurementUnit.Ppb,
    );
    expect(aqEndpoint!.stateOf(NumericRadon).measuredValue).toBe(45);
    expect(aqEndpoint!.stateOf(NumericFormaldehyde).measuredValue).toBe(20);
    expect(
      aqEndpoint!.stateOf(TemperatureMeasurementServer).measuredValue,
    ).toBe(2250);
    expect(
      aqEndpoint!.stateOf(RelativeHumidityMeasurementServer).measuredValue,
    ).toBe(4600);
    expect(
      (
        aqEndpoint!.stateOf(PowerSourceServer) as {
          batPercentRemaining?: number;
        }
      ).batPercentRemaining,
    ).toBe(176); // 88% * 2

    // Initially TVOC=180 ppb -> Fair (all others Good), so worst is Fair
    expect(aqEndpoint!.stateOf(AirQualityServer).airQuality).toBe(
      AirQuality.AirQualityEnum.Fair,
    );

    // Spike CO2 to 2500 ppm (VeryPoor) and verify live rollup + cluster update
    const highCo2 = makeSensorState(
      "sensor.view_co2",
      "2500",
      "carbon_dioxide",
      "ppm",
    );
    ha.states["sensor.view_co2"] = highCo2;
    await aqEndpoint!.updateStates({
      ...ha.states,
      "sensor.view_co2": highCo2,
    });
    await new Promise((r) => setTimeout(r, 80));

    expect(aqEndpoint!.stateOf(NumericCo2).measuredValue).toBe(2500);
    expect(aqEndpoint!.stateOf(AirQualityServer).airQuality).toBe(
      AirQuality.AirQualityEnum.VeryPoor,
    );
  });

  it("splits AQ sensors into separate endpoints when autoComposedDevices is explicitly false", () => {
    const ha = makeAirthingsRegistry();
    const data = makeBridgeProvider({ autoComposedDevices: false });
    const registry = new BridgeRegistry(ha, data);
    expect(
      registry.unifiedAirQualityCompanions("sensor.view_pm25"),
    ).toBeUndefined();
    expect(registry.isComposedSubEntityUsed("sensor.view_co2")).toBe(false);
  });

  it("does not silently swallow sibling sensors when an AQ sensor has an explicit matterDeviceType override", () => {
    const ha = makeAirthingsRegistry();
    const data = makeBridgeProvider();
    const registry = new BridgeRegistry(ha, data, undefined, false);
    registry.refresh((id) =>
      id === "sensor.view_pm25"
        ? { entityId: id, matterDeviceType: "pm25_sensor" }
        : undefined,
    );
    // pm25 opted out via explicit override; remaining AQ sensors stack under co2
    expect(
      registry.unifiedAirQualityCompanions("sensor.view_pm25"),
    ).toBeUndefined();
    expect(registry.isComposedSubEntityUsed("sensor.view_pm25")).toBe(false);
    expect(registry.unifiedAirQualityCompanions("sensor.view_co2")).toEqual(
      expect.objectContaining({
        co2EntityId: "sensor.view_co2",
        tvocEntityId: "sensor.view_tvoc",
      }),
    );
  });

  it("keeps temperature and humidity with motion/lux multi-sensor while stacking multiple AQ metrics", () => {
    const ha = {
      entities: {
        "sensor.multi_pm25": {
          entity_id: "sensor.multi_pm25",
          device_id: "dev_m",
        },
        "sensor.multi_co2": {
          entity_id: "sensor.multi_co2",
          device_id: "dev_m",
        },
        "sensor.multi_temp": {
          entity_id: "sensor.multi_temp",
          device_id: "dev_m",
        },
        "sensor.multi_hum": {
          entity_id: "sensor.multi_hum",
          device_id: "dev_m",
        },
        "binary_sensor.multi_motion": {
          entity_id: "binary_sensor.multi_motion",
          device_id: "dev_m",
        },
      },
      states: {
        "sensor.multi_pm25": makeSensorState(
          "sensor.multi_pm25",
          "8",
          "pm25",
          "µg/m³",
        ),
        "sensor.multi_co2": makeSensorState(
          "sensor.multi_co2",
          "500",
          "carbon_dioxide",
          "ppm",
        ),
        "sensor.multi_temp": makeSensorState(
          "sensor.multi_temp",
          "21",
          "temperature",
          "°C",
        ),
        "sensor.multi_hum": makeSensorState(
          "sensor.multi_hum",
          "50",
          "humidity",
          "%",
        ),
        "binary_sensor.multi_motion": makeSensorState(
          "binary_sensor.multi_motion",
          "off",
          "motion",
        ),
      },
      devices: { dev_m: { id: "dev_m", name: "Room Multi" } },
      labels: [],
      areas: new Map(),
    } as unknown as HomeAssistantRegistry;

    const registry = new BridgeRegistry(ha, makeBridgeProvider());
    expect(registry.unifiedAirQualityCompanions("sensor.multi_pm25")).toEqual({
      pm25EntityId: "sensor.multi_pm25",
      co2EntityId: "sensor.multi_co2",
    });
    expect(registry.composedTemperatureCompanions("sensor.multi_temp")).toEqual(
      {
        humidityEntityId: "sensor.multi_hum",
        occupancyEntityId: "binary_sensor.multi_motion",
      },
    );
  });
});
