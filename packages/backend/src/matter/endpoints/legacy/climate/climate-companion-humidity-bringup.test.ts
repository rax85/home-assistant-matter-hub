import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BridgeData,
  ClimateHvacAction,
  ClimateHvacMode,
  type HomeAssistantEntityState,
} from "@home-assistant-matter-hub/common";
import { Environment, VariableService } from "@matter/general";
import { VendorId } from "@matter/main";
import { RelativeHumidityMeasurementServer } from "@matter/main/behaviors";
import { DeviceTypeConformanceService, ServerNode } from "@matter/main/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BridgeDataProvider } from "../../../../services/bridges/bridge-data-provider.js";
import { BridgeRegistry } from "../../../../services/bridges/bridge-registry.js";
import { EntityStateProvider } from "../../../../services/bridges/entity-state-provider.js";
import { HomeAssistantActions } from "../../../../services/home-assistant/home-assistant-actions.js";
import { HomeAssistantConfig } from "../../../../services/home-assistant/home-assistant-config.js";
import type { HomeAssistantRegistry } from "../../../../services/home-assistant/home-assistant-registry.js";
import { AggregatorEndpoint } from "../../aggregator-endpoint.js";
import { LegacyEndpoint } from "../legacy-endpoint.js";

function makeState(
  entityId: string,
  state: string,
  attributes: Record<string, unknown>,
): HomeAssistantEntityState {
  return {
    entity_id: entityId,
    state,
    attributes: { friendly_name: entityId, ...attributes },
    context: { id: "ctx" },
    last_changed: "2026-01-01T00:00:00",
    last_updated: "2026-01-01T00:00:00",
  };
}

describe("Thermostat companion humidity auto-discovery (#5)", () => {
  let dir: string;
  let env: Environment;
  let server: ServerNode | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "hamh-climate-hum-"));
    env = new Environment("climate-hum", Environment.default);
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

  function setup(
    climateAttrs: Record<string, unknown>,
    flags: Record<string, boolean> = {},
  ) {
    const ha = {
      entities: {
        "climate.t6_pro": {
          entity_id: "climate.t6_pro",
          device_id: "dev_t6",
          unique_id: "t6_clim",
        },
        "sensor.t6_pro_humidity": {
          entity_id: "sensor.t6_pro_humidity",
          device_id: "dev_t6",
          unique_id: "t6_hum",
        },
      },
      states: {
        "climate.t6_pro": makeState("climate.t6_pro", "heat", {
          hvac_modes: [ClimateHvacMode.off, ClimateHvacMode.heat],
          hvac_action: ClimateHvacAction.heating,
          current_temperature: 21,
          temperature: 22,
          min_temp: 10,
          max_temp: 30,
          ...climateAttrs,
        }),
        "sensor.t6_pro_humidity": makeState("sensor.t6_pro_humidity", "48", {
          device_class: "humidity",
          unit_of_measurement: "%",
        }),
      },
      devices: {
        dev_t6: {
          id: "dev_t6",
          name: "Honeywell T6 Pro",
          manufacturer: "Resideo",
        },
      },
      labels: [],
      areas: new Map(),
    } as unknown as HomeAssistantRegistry;

    const data = new BridgeDataProvider({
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

    env.set(BridgeDataProvider, data);
    env.set(EntityStateProvider, new EntityStateProvider(ha));
    const registry = new BridgeRegistry(ha, data);
    return { ha, registry };
  }

  it("auto-discovers and claims same-device humidity sensor when climate lacks current_humidity", async () => {
    const { ha, registry } = setup({});

    expect(registry.climateCompanionHumidity("climate.t6_pro")).toBe(
      "sensor.t6_pro_humidity",
    );
    expect(registry.isComposedSubEntityUsed("sensor.t6_pro_humidity")).toBe(
      true,
    );

    // Standalone humidity endpoint is suppressed when claimed by thermostat
    expect(
      await LegacyEndpoint.create(registry, "sensor.t6_pro_humidity"),
    ).toBeUndefined();

    const thermostat = await LegacyEndpoint.create(registry, "climate.t6_pro");
    expect(thermostat).toBeDefined();
    expect(thermostat!.mappedEntityIds).toContain("sensor.t6_pro_humidity");

    server = await ServerNode.create({
      // biome-ignore lint/suspicious/noExplicitAny: env valid at runtime
      environment: env as any,
      id: "climate-hum-node",
      network: { port: 0 },
      commissioning: { passcode: 20202021, discriminator: 3840 },
      basicInformation: { vendorId: VendorId(0xfff1), productId: 0x8000 },
    });
    const aggregator = new AggregatorEndpoint("aggregator");
    await server.add(aggregator);
    await aggregator.add(thermostat!);

    const verdict = server.env
      .get(DeviceTypeConformanceService)
      .validateNodeScope(server, { refuse: false });
    expect([...verdict.values()].flat()).toEqual([]);

    expect(
      thermostat!.stateOf(RelativeHumidityMeasurementServer).measuredValue,
    ).toBe(4800);

    // Live companion sensor update propagates through to the thermostat cluster
    const updatedHum = makeState("sensor.t6_pro_humidity", "61.5", {
      device_class: "humidity",
      unit_of_measurement: "%",
    });
    ha.states["sensor.t6_pro_humidity"] = updatedHum;
    await thermostat!.updateStates({
      "climate.t6_pro": ha.states["climate.t6_pro"],
      "sensor.t6_pro_humidity": updatedHum,
    });
    await new Promise((r) => setTimeout(r, 80));

    expect(
      thermostat!.stateOf(RelativeHumidityMeasurementServer).measuredValue,
    ).toBe(6150);
  });

  it("does not steal same-device humidity sensor when climate already reports native current_humidity", () => {
    const { registry } = setup({ current_humidity: 52 });
    expect(registry.climateCompanionHumidity("climate.t6_pro")).toBeUndefined();
    expect(registry.isComposedSubEntityUsed("sensor.t6_pro_humidity")).toBe(
      false,
    );
  });
});
