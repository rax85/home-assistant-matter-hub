import type { AddressInfo } from "node:net";
import type {
  BridgeData,
  BridgeTopologyDiff,
} from "@home-assistant-matter-hub/common";
import express from "express";
import { describe, expect, it, vi } from "vitest";
import type { BridgeService } from "../services/bridges/bridge-service.js";
import type { HomeAssistantRegistry } from "../services/home-assistant/home-assistant-registry.js";
import type { EntityIdentityStorage } from "../services/storage/entity-identity-storage.js";
import type { EntityMappingStorage } from "../services/storage/entity-mapping-storage.js";
import { matterApi } from "./matter-api.js";

function makeRegistry(): HomeAssistantRegistry {
  return {
    entities: {
      "light.living": {
        entity_id: "light.living",
        device_id: "dev_light",
        unique_id: "u_light",
        platform: "hue",
      },
      "sensor.env_temp": {
        entity_id: "sensor.env_temp",
        device_id: "dev_env",
        unique_id: "u_temp",
        platform: "zwave_js",
      },
      "sensor.env_hum": {
        entity_id: "sensor.env_hum",
        device_id: "dev_env",
        unique_id: "u_hum",
        platform: "zwave_js",
      },
      "sensor.env_bat": {
        entity_id: "sensor.env_bat",
        device_id: "dev_env",
        unique_id: "u_bat",
        platform: "zwave_js",
      },
      "switch.garage": {
        entity_id: "switch.garage",
        device_id: "dev_sw",
        unique_id: "u_sw",
        platform: "zwave_js",
      },
    },
    devices: {
      dev_light: { id: "dev_light", name: "Living Light", area_id: "living" },
      dev_env: { id: "dev_env", name: "Env Sensor", area_id: "living" },
      dev_sw: { id: "dev_sw", name: "Garage Switch", area_id: "garage" },
    },
    states: {
      "light.living": {
        entity_id: "light.living",
        state: "on",
        attributes: { friendly_name: "Living Light" },
      },
      "sensor.env_temp": {
        entity_id: "sensor.env_temp",
        state: "22.5",
        attributes: {
          device_class: "temperature",
          unit_of_measurement: "°C",
          friendly_name: "Env Temperature",
        },
      },
      "sensor.env_hum": {
        entity_id: "sensor.env_hum",
        state: "50",
        attributes: {
          device_class: "humidity",
          unit_of_measurement: "%",
          friendly_name: "Env Humidity",
        },
      },
      "sensor.env_bat": {
        entity_id: "sensor.env_bat",
        state: "95",
        attributes: {
          device_class: "battery",
          unit_of_measurement: "%",
          friendly_name: "Env Battery",
        },
      },
      "switch.garage": {
        entity_id: "switch.garage",
        state: "off",
        attributes: { friendly_name: "Garage Switch" },
      },
    },
    labels: [],
    areas: new Map([
      ["living", "Living Room"],
      ["garage", "Garage"],
    ]),
  } as unknown as HomeAssistantRegistry;
}

function makeBridgeData(overrides: Partial<BridgeData> = {}): BridgeData {
  return {
    id: "b1",
    name: "Test Bridge",
    port: 5540,
    filter: {
      include: [
        { type: "domain", value: "light" },
        { type: "domain", value: "sensor" },
      ],
      exclude: [],
    },
    featureFlags: {
      autoComposedDevices: false,
      autoBatteryMapping: false,
    },
    basicInformation: {
      vendorId: 0xfff1,
      vendorName: "t",
      productId: 0x8000,
      productName: "t",
      productLabel: "t",
      hardwareVersion: 1,
      softwareVersion: 1,
    },
    commissioning: {
      isCommissioned: true,
      passcode: 20202021,
      discriminator: 3840,
      manualPairingCode: "00000000000",
      qrPairingCode: "MT:000",
      fabrics: [
        {
          fabricIndex: 1,
          fabricId: 1,
          nodeId: 1,
          rootNodeId: 1,
          rootVendorId: 0x1349,
          label: "Apple Home",
        },
      ],
    },
    ...overrides,
  } as unknown as BridgeData;
}

async function postTopologyPreview(
  bridgeData: BridgeData,
  body: unknown,
  identityStorage?: EntityIdentityStorage,
  mappingStorage?: EntityMappingStorage,
) {
  const service = {
    get: (id: string) =>
      id === bridgeData.id ? { data: bridgeData } : undefined,
  } as unknown as BridgeService;
  const app = express();
  app.use(express.json());
  app.use(
    "/matter",
    matterApi(service, makeRegistry(), identityStorage, mappingStorage),
  );
  const server = app.listen(0);
  try {
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const { port } = server.address() as AddressInfo;
    const res = await fetch(
      `http://127.0.0.1:${port}/matter/bridges/${bridgeData.id}/topology-preview`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
    );
    const contentType = res.headers.get("content-type") ?? "";
    const parsed = contentType.includes("application/json")
      ? await res.json()
      : await res.text();
    return { status: res.status, body: parsed };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("POST /bridges/:bridgeId/topology-preview", () => {
  it("reports added, removed, absorbed, and recomposed endpoints when enabling autoComposedDevices and editing filters", async () => {
    const setIdentity = vi.fn();
    const setMapping = vi.fn();
    const identityStorage = {
      getIdentity: () => undefined,
      setIdentity,
    } as unknown as EntityIdentityStorage;
    const mappingStorage = {
      getMapping: () => undefined,
      setMapping,
    } as unknown as EntityMappingStorage;

    const bridge = makeBridgeData();
    const res = await postTopologyPreview(
      bridge,
      {
        filter: {
          include: [
            { type: "domain", value: "sensor" },
            { type: "domain", value: "switch" },
          ],
          exclude: [],
        },
        featureFlags: {
          autoComposedDevices: true,
          autoBatteryMapping: true,
        },
      },
      identityStorage,
      mappingStorage,
    );

    expect(res.status).toBe(200);
    const diff = res.body as BridgeTopologyDiff;
    expect(diff.hasChanges).toBe(true);
    expect(diff.isCommissioned).toBe(true);
    expect(diff.fabricCount).toBe(1);
    // Baseline: light.living, sensor.env_temp, sensor.env_hum, sensor.env_bat (4)
    // Proposed: switch.garage (+1), sensor.env_temp (recomposed with env_hum + bat),
    //   light.living removed (-1), sensor.env_hum + sensor.env_bat absorbed (2)
    expect(diff.summary.beforeEndpoints).toBe(4);
    expect(diff.summary.afterEndpoints).toBe(2);
    expect(diff.added.map((e) => e.entityId)).toEqual(["switch.garage"]);
    expect(diff.removed.map((e) => e.entityId)).toEqual(["light.living"]);
    expect(diff.absorbed).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          entityId: "sensor.env_hum",
          absorbedIntoEntityId: "sensor.env_temp",
          role: "sub_endpoint",
        }),
        expect.objectContaining({
          entityId: "sensor.env_bat",
          absorbedIntoEntityId: "sensor.env_temp",
          role: "battery",
        }),
      ]),
    );
    expect(diff.recomposed).toEqual([
      expect.objectContaining({
        entityId: "sensor.env_temp",
        beforeKind: "standalone",
        afterKind: "composed_sensor",
        beforeSubEntityIds: [],
        afterSubEntityIds: ["sensor.env_hum"],
      }),
    ]);
    expect(diff.warnings).toContain("commissionedTopologyChange");
    // Dry-run must never mutate persistent identity or mapping storage.
    expect(setIdentity).not.toHaveBeenCalled();
    expect(setMapping).not.toHaveBeenCalled();
  });

  it("reports no changes when draft matches saved bridge", async () => {
    const bridge = makeBridgeData();
    const res = await postTopologyPreview(bridge, {
      filter: bridge.filter,
      featureFlags: bridge.featureFlags,
    });

    expect(res.status).toBe(200);
    const diff = res.body as BridgeTopologyDiff;
    expect(diff.hasChanges).toBe(false);
    expect(diff.summary.unchanged).toBe(4);
    expect(diff.warnings).toEqual([]);
  });

  it("warns when toggling serverMode", async () => {
    const bridge = makeBridgeData();
    const res = await postTopologyPreview(bridge, {
      filter: bridge.filter,
      featureFlags: { ...bridge.featureFlags, serverMode: true },
    });

    expect(res.status).toBe(200);
    const diff = res.body as BridgeTopologyDiff;
    expect(diff.serverModeChanged).toBe(true);
    expect(diff.warnings).toContain("serverModeChanged");
  });

  it("returns 400 for invalid or malformed filter payloads", async () => {
    const bridge = makeBridgeData();
    const empty = await postTopologyPreview(bridge, {});
    expect(empty.status).toBe(400);

    const malformed = await postTopologyPreview(bridge, {
      filter: { include: "not-an-array", exclude: 123 },
    });
    expect(malformed.status).toBe(400);
  });

  it("preserves saved featureFlags when featureFlags is omitted from the preview request", async () => {
    const bridge = makeBridgeData({
      featureFlags: { autoComposedDevices: false, autoBatteryMapping: false },
    });
    const res = await postTopologyPreview(bridge, {
      filter: bridge.filter,
    });
    expect(res.status).toBe(200);
    const diff = res.body as BridgeTopologyDiff;
    expect(diff.hasChanges).toBe(false);
    expect(diff.summary.unchanged).toBe(4);
  });
});
