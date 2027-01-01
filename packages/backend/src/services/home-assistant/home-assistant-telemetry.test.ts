import {
  BridgeStatus,
  HomeAssistantMatcherType,
} from "@home-assistant-matter-hub/common";
import { describe, expect, it, vi } from "vitest";
import type { LoggerService } from "../../core/app/logger.js";
import type { Bridge } from "../bridges/bridge.js";
import type { BridgeService } from "../bridges/bridge-service.js";
import { testMatchers } from "../bridges/matcher/matches-entity-filter.js";
import { isAddonTelemetryEntityId } from "./addon-telemetry-ids.js";
import type { HomeAssistantClient } from "./home-assistant-client.js";
import {
  buildBridgeSlugMap,
  buildMatterHubTelemetryPayloads,
  HomeAssistantTelemetryService,
  MATTER_HUB_PROBLEM_ENTITY,
  MATTER_HUB_STATUS_ENTITY,
} from "./home-assistant-telemetry.js";

function createMockBridge(overrides: {
  id: string;
  name: string;
  status?: BridgeStatus;
  port?: number;
  deviceCount?: number;
  fabrics?: Array<{ fabricIndex: number; label: string }>;
  totalSessions?: number;
  totalSubscriptions?: number;
  failedEntities?: Array<{ entityId: string; reason: string }>;
  serverMode?: boolean;
}): Bridge {
  return {
    data: {
      id: overrides.id,
      name: overrides.name,
      status: overrides.status ?? BridgeStatus.Running,
      port: overrides.port ?? 5540,
      deviceCount: overrides.deviceCount ?? 3,
      featureFlags: overrides.serverMode ? { serverMode: true } : undefined,
      failedEntities: overrides.failedEntities ?? [],
      commissioning: {
        isCommissioned: (overrides.fabrics?.length ?? 0) > 0,
        passcode: 20202021,
        discriminator: 3840,
        manualPairingCode: "0",
        qrPairingCode: "MT:0",
        fabrics: (overrides.fabrics ?? []).map((f) => ({
          fabricIndex: f.fabricIndex,
          fabricId: f.fabricIndex,
          nodeId: 1,
          rootNodeId: 2,
          rootVendorId: 0x6006,
          label: f.label,
        })),
      },
    },
    getSessionInfo: () => ({
      totalSessions: overrides.totalSessions ?? 0,
      totalSubscriptions: overrides.totalSubscriptions ?? 0,
      sessions: [],
      fabrics: [],
      ignoredPeers: [],
    }),
  } as unknown as Bridge;
}

function createMockLogger(): LoggerService {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  return { get: () => child } as unknown as LoggerService;
}

describe("addon-telemetry-ids exclusion", () => {
  it("excludes matter_hub_* and gcs_backup_* telemetry entities from bridge matchers", () => {
    expect(isAddonTelemetryEntityId("sensor.matter_hub_status")).toBe(true);
    expect(
      isAddonTelemetryEntityId(
        "binary_sensor.matter_hub_bridge_zooz_connected",
      ),
    ).toBe(true);
    expect(isAddonTelemetryEntityId("sensor.gcs_backup_status")).toBe(true);
    expect(isAddonTelemetryEntityId("binary_sensor.gcs_backup_problem")).toBe(
      true,
    );
    expect(isAddonTelemetryEntityId("sensor.living_room_temperature")).toBe(
      false,
    );
    expect(isAddonTelemetryEntityId("binary_sensor.front_door_contact")).toBe(
      false,
    );

    // Broad domain filter must never match telemetry entities
    expect(
      testMatchers(
        [{ type: HomeAssistantMatcherType.Domain, value: "binary_sensor" }],
        undefined,
        { entity_id: "binary_sensor.matter_hub_problem", device_id: "dev_1" },
      ),
    ).toBe(false);
    expect(
      testMatchers(
        [{ type: HomeAssistantMatcherType.Domain, value: "sensor" }],
        undefined,
        { entity_id: "sensor.gcs_backup_status", device_id: "dev_2" },
      ),
    ).toBe(false);
    expect(
      testMatchers(
        [{ type: HomeAssistantMatcherType.Domain, value: "binary_sensor" }],
        undefined,
        { entity_id: "binary_sensor.front_door_contact", device_id: "dev_3" },
      ),
    ).toBe(true);
  });
});

describe("buildBridgeSlugMap & buildMatterHubTelemetryPayloads", () => {
  it("disambiguates duplicate bridge names deterministically using bridge ID suffix", () => {
    const b1 = createMockBridge({ id: "aaa11111", name: "Zooz Sensors" });
    const b2 = createMockBridge({ id: "bbb22222", name: "Zooz Sensors" });
    const b3 = createMockBridge({ id: "ccc33333", name: "Shark Vacuum" });

    const slugs = buildBridgeSlugMap([b2, b3, b1]);
    expect(slugs.get("aaa11111")).toBe("zooz_sensors_aaa111");
    expect(slugs.get("bbb22222")).toBe("zooz_sensors_bbb222");
    expect(slugs.get("ccc33333")).toBe("shark_vacuum");
  });

  it("builds per-bridge and global roll-up entities across multiple bridges", () => {
    const b1 = createMockBridge({
      id: "bridge-1",
      name: "Zooz Environmental Sensors",
      deviceCount: 3,
      fabrics: [{ fabricIndex: 1, label: "Google LLC" }],
      totalSessions: 1,
      totalSubscriptions: 1,
    });
    const b2 = createMockBridge({
      id: "bridge-2",
      name: "Shark Vacuum",
      deviceCount: 1,
      serverMode: true,
      fabrics: [],
      totalSessions: 0,
    });

    const payloads = buildMatterHubTelemetryPayloads({
      bridges: [b1, b2],
      haConnected: true,
      version: "2.3.0",
      pastStartupGrace: true,
    });

    const byId = new Map(payloads.map((p) => [p.entityId, p]));

    const zoozSensor = byId.get(
      "sensor.matter_hub_bridge_zooz_environmental_sensors",
    );
    expect(zoozSensor?.state).toBe("Connected · 3 devices");
    expect(zoozSensor?.attributes.friendly_name).toBe(
      "Matter Bridge: Zooz Environmental Sensors",
    );
    expect(zoozSensor?.attributes.fabric_labels).toBe("Google LLC");
    expect(zoozSensor?.attributes.mode).toBe("bridge");

    const zoozBinary = byId.get(
      "binary_sensor.matter_hub_bridge_zooz_environmental_sensors_connected",
    );
    expect(zoozBinary?.state).toBe("on");
    expect(zoozBinary?.attributes.device_class).toBe("connectivity");

    const vacSensor = byId.get("sensor.matter_hub_bridge_shark_vacuum");
    expect(vacSensor?.state).toBe("Unpaired · 1 device");
    expect(vacSensor?.attributes.mode).toBe("server");

    const globalStatus = byId.get(MATTER_HUB_STATUS_ENTITY);
    expect(globalStatus?.state).toBe("1/2 Connected (1 unpaired) · 4 devices");
    expect(globalStatus?.attributes.total_bridges).toBe(2);
    expect(globalStatus?.attributes.total_devices).toBe(4);

    const problem = byId.get(MATTER_HUB_PROBLEM_ENTITY);
    expect(problem?.state).toBe("off");
  });

  it("respects 60s startup grace before flagging 0 active sessions on a commissioned bridge as a problem", () => {
    const commissionedDisconnected = createMockBridge({
      id: "bridge-1",
      name: "Zooz Switches",
      deviceCount: 6,
      fabrics: [{ fabricIndex: 1, label: "Google LLC" }],
      totalSessions: 0,
    });

    const duringGrace = buildMatterHubTelemetryPayloads({
      bridges: [commissionedDisconnected],
      haConnected: true,
      version: "2.3.0",
      pastStartupGrace: false,
    });
    expect(
      duringGrace.find((p) => p.entityId === MATTER_HUB_PROBLEM_ENTITY)?.state,
    ).toBe("off");

    const afterGrace = buildMatterHubTelemetryPayloads({
      bridges: [commissionedDisconnected],
      haConnected: true,
      version: "2.3.0",
      pastStartupGrace: true,
    });
    expect(
      afterGrace.find((p) => p.entityId === MATTER_HUB_PROBLEM_ENTITY)?.state,
    ).toBe("on");
    expect(
      afterGrace.find((p) => p.entityId === MATTER_HUB_STATUS_ENTITY)?.state,
    ).toBe("Degraded (0/1 Healthy) · 6 devices");
  });
});

describe("HomeAssistantTelemetryService lifecycle", () => {
  it("deduplicates unchanged posts, sweeps orphans on startup, deletes renamed/removed bridge entities, and republishes on HA restart", async () => {
    const bridges: Bridge[] = [
      createMockBridge({
        id: "b1",
        name: "Zooz Sensors",
        deviceCount: 3,
        fabrics: [{ fabricIndex: 1, label: "Google" }],
        totalSessions: 1,
      }),
    ];
    let runningSince = 1000;
    let nowMs = 10_000;

    const posted: Array<{ url: string; body: string }> = [];
    const deleted: string[] = [];

    const mockFetch = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "GET" && url.endsWith("/api/states")) {
          return new Response(
            JSON.stringify([
              { entity_id: "sensor.matter_hub_bridge_old_deleted_bridge" },
              {
                entity_id:
                  "binary_sensor.matter_hub_bridge_old_deleted_bridge_connected",
              },
              { entity_id: "sensor.living_room_temperature" },
            ]),
            { status: 200 },
          );
        }
        if (method === "POST") {
          posted.push({ url, body: String(init?.body ?? "") });
          return new Response("{}", { status: 200 });
        }
        if (method === "DELETE") {
          deleted.push(url);
          return new Response("", { status: 200 });
        }
        return new Response("", { status: 404 });
      },
    ) as unknown as typeof fetch;

    const service = new HomeAssistantTelemetryService(
      createMockLogger(),
      { bridges } as unknown as BridgeService,
      {
        baseUrl: "http://supervisor/core",
        accessToken: "test-token",
        connection: { connected: true },
        get runningSince() {
          return runningSince;
        },
      } as unknown as HomeAssistantClient,
      {
        version: "2.3.0",
        fetchFn: mockFetch,
        nowFn: () => nowMs,
      },
    );

    // 1. Initial sync sweeps orphaned entities from prior session and posts 4 entities
    await service.syncNow();
    expect(deleted).toEqual([
      "http://supervisor/core/api/states/sensor.matter_hub_bridge_old_deleted_bridge",
      "http://supervisor/core/api/states/binary_sensor.matter_hub_bridge_old_deleted_bridge_connected",
    ]);
    expect(posted.length).toBe(4);

    // 2. Unchanged sync skips redundant POSTs
    posted.length = 0;
    nowMs += 15_000;
    await service.syncNow();
    expect(posted.length).toBe(0);

    // 3. Renaming bridge deletes old slug entities and publishes new slug entities
    deleted.length = 0;
    bridges[0] = createMockBridge({
      id: "b1",
      name: "Environmental Sensors",
      deviceCount: 3,
      fabrics: [{ fabricIndex: 1, label: "Google" }],
      totalSessions: 1,
    });
    await service.syncNow();
    expect(deleted).toEqual([
      "http://supervisor/core/api/states/sensor.matter_hub_bridge_zooz_sensors",
      "http://supervisor/core/api/states/binary_sensor.matter_hub_bridge_zooz_sensors_connected",
    ]);
    expect(
      posted.some((p) =>
        p.url.endsWith(
          "/api/states/sensor.matter_hub_bridge_environmental_sensors",
        ),
      ),
    ).toBe(true);

    // 4. HA Core restart (runningSince changes) forces full republish
    posted.length = 0;
    runningSince = 2000;
    await service.syncNow();
    expect(posted.length).toBe(4);

    await service.dispose();
  });
});
