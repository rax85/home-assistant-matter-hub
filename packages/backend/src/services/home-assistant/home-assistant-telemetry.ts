import type { BetterLogger, LoggerService } from "../../core/app/logger.js";
import { Service } from "../../core/ioc/service.js";
import type { Bridge } from "../bridges/bridge.js";
import type { BridgeService } from "../bridges/bridge-service.js";
import type { HomeAssistantClient } from "./home-assistant-client.js";

export const MATTER_HUB_STATUS_ENTITY = "sensor.matter_hub_status";
export const MATTER_HUB_PROBLEM_ENTITY = "binary_sensor.matter_hub_problem";
export const MATTER_HUB_BRIDGE_SENSOR_PREFIX = "sensor.matter_hub_bridge_";
export const MATTER_HUB_BRIDGE_BINARY_PREFIX =
  "binary_sensor.matter_hub_bridge_";

const DEFAULT_POLL_INTERVAL_MS = 15_000;
const DEFAULT_HEARTBEAT_RESYNC_MS = 5 * 60 * 1000;
const DEFAULT_STARTUP_GRACE_MS = 60_000;
const DEBOUNCE_SYNC_MS = 250;
const REQUEST_TIMEOUT_MS = 10_000;

export interface TelemetryEntityPayload {
  entityId: string;
  state: string;
  attributes: Record<string, unknown>;
}

export interface BridgeTelemetrySummary {
  id: string;
  name: string;
  slug: string;
  mode: "bridge" | "server";
  status: string;
  connected: boolean;
  commissioned: boolean;
  devices: number;
  sessions: number;
  failed_entities: number;
}

export interface HomeAssistantTelemetryOptions {
  version: string;
  pollIntervalMs?: number;
  heartbeatResyncMs?: number;
  startupGraceMs?: number;
  fetchFn?: typeof fetch;
  nowFn?: () => number;
}

function formatDeviceCount(count: number): string {
  return count === 1 ? "1 device" : `${count} devices`;
}

function sanitizeBridgeBaseSlug(name: string, id: string): string {
  const cleaned = name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 44)
    .replace(/_+$/, "");
  if (cleaned.length > 0) {
    return cleaned;
  }
  const idPart = id
    .replace(/[^a-zA-Z0-9]/g, "")
    .toLowerCase()
    .slice(0, 8);
  return `bridge_${idPart || "default"}`;
}

/**
 * Deterministically maps each bridge ID to a collision-free entity slug.
 * Duplicate bridge names receive a short ID suffix so multiple bridges never
 * overwrite each other's Home Assistant dashboard entities.
 */
export function buildBridgeSlugMap(
  bridges: ReadonlyArray<Pick<Bridge, "data">>,
): Map<string, string> {
  const sorted = [...bridges].sort((a, b) =>
    a.data.id.localeCompare(b.data.id),
  );
  const baseCounts = new Map<string, number>();
  const baseById = new Map<string, string>();

  for (const bridge of sorted) {
    const base = sanitizeBridgeBaseSlug(bridge.data.name, bridge.data.id);
    baseById.set(bridge.data.id, base);
    baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1);
  }

  const used = new Set<string>();
  const result = new Map<string, string>();

  for (const bridge of sorted) {
    const base = baseById.get(bridge.data.id) ?? "bridge";
    const idSuffix = bridge.data.id
      .replace(/[^a-zA-Z0-9]/g, "")
      .toLowerCase()
      .slice(0, 6);
    let candidate =
      (baseCounts.get(base) ?? 0) > 1 && idSuffix
        ? `${base}_${idSuffix}`
        : base;
    let counter = 2;
    while (used.has(candidate)) {
      candidate = `${base}_${counter++}`;
    }
    used.add(candidate);
    result.set(bridge.data.id, candidate);
  }

  return result;
}

export function isMatterHubBridgeEntityId(entityId: string): boolean {
  return (
    entityId.startsWith(MATTER_HUB_BRIDGE_SENSOR_PREFIX) ||
    entityId.startsWith(MATTER_HUB_BRIDGE_BINARY_PREFIX)
  );
}

export function buildMatterHubTelemetryPayloads(params: {
  bridges: ReadonlyArray<Bridge>;
  haConnected: boolean;
  version: string;
  pastStartupGrace: boolean;
}): TelemetryEntityPayload[] {
  const { bridges, haConnected, version, pastStartupGrace } = params;
  const slugMap = buildBridgeSlugMap(bridges);
  const payloads: TelemetryEntityPayload[] = [];
  const summaries: BridgeTelemetrySummary[] = [];

  let runningCount = 0;
  let connectedCount = 0;
  let unpairedCount = 0;
  let failedBridgesCount = 0;
  let stoppedBridgesCount = 0;
  let healthyCount = 0;
  let totalDevices = 0;
  let totalSessions = 0;
  let totalSubscriptions = 0;
  let totalFailedEntities = 0;
  const problemReasons: string[] = [];

  if (!haConnected) {
    problemReasons.push("Home Assistant WebSocket disconnected");
  }

  for (const bridge of bridges) {
    const data = bridge.data;
    const slug =
      slugMap.get(data.id) ?? sanitizeBridgeBaseSlug(data.name, data.id);
    const fabrics = data.commissioning?.fabrics ?? [];
    const fabricCount = fabrics.length;
    const commissioned = fabricCount > 0;
    const sessionInfo = bridge.getSessionInfo();
    const activeSessions = sessionInfo.totalSessions;
    const activeSubscriptions = sessionInfo.totalSubscriptions;
    const failedEntityCount = data.failedEntities?.length ?? 0;
    const deviceCount = data.deviceCount;
    const deviceLabel = formatDeviceCount(deviceCount);
    const mode: "bridge" | "server" = data.featureFlags?.serverMode
      ? "server"
      : "bridge";
    const isRunning = data.status === "running";
    const isConnected =
      isRunning &&
      failedEntityCount === 0 &&
      commissioned &&
      activeSessions > 0;

    if (isRunning) runningCount++;
    if (data.status === "failed") failedBridgesCount++;
    if (data.status === "stopped") stoppedBridgesCount++;
    if (isConnected) connectedCount++;
    if (isRunning && !commissioned && failedEntityCount === 0) unpairedCount++;

    totalDevices += deviceCount;
    totalSessions += activeSessions;
    totalSubscriptions += activeSubscriptions;
    totalFailedEntities += failedEntityCount;

    let bridgeState: string;
    let bridgeIcon: string;
    let bridgeHasProblem = false;

    if (data.status === "failed") {
      bridgeState = "Failed";
      bridgeIcon = "mdi:alert-octagon";
      bridgeHasProblem = true;
      problemReasons.push(`${data.name} failed`);
    } else if (data.status === "stopped") {
      bridgeState = "Stopped";
      bridgeIcon = "mdi:bridge";
      bridgeHasProblem = true;
      problemReasons.push(`${data.name} is stopped`);
    } else if (data.status === "starting") {
      bridgeState = "Starting...";
      bridgeIcon = "mdi:progress-clock";
    } else if (failedEntityCount > 0) {
      bridgeState = `Degraded (${failedEntityCount} failed) · ${deviceLabel}`;
      bridgeIcon = "mdi:alert-circle-outline";
      bridgeHasProblem = true;
      problemReasons.push(
        `${data.name} has ${failedEntityCount} failed ${failedEntityCount === 1 ? "entity" : "entities"}`,
      );
    } else if (!commissioned) {
      bridgeState = `Unpaired · ${deviceLabel}`;
      bridgeIcon = "mdi:qrcode-scan";
    } else if (activeSessions === 0) {
      bridgeState = `No Active Session · ${deviceLabel}`;
      bridgeIcon = "mdi:lan-disconnect";
      if (pastStartupGrace) {
        bridgeHasProblem = true;
        problemReasons.push(`${data.name} has no active controller session`);
      }
    } else {
      bridgeState = `Connected · ${deviceLabel}`;
      bridgeIcon = "mdi:check-network";
    }

    if (!bridgeHasProblem && isRunning) {
      healthyCount++;
    }

    const fabricLabels =
      fabrics
        .map((f) => f.label?.trim() || `Fabric ${f.fabricIndex}`)
        .join(", ") || "None";

    payloads.push({
      entityId: `${MATTER_HUB_BRIDGE_SENSOR_PREFIX}${slug}`,
      state: bridgeState,
      attributes: {
        friendly_name: `Matter Bridge: ${data.name}`,
        icon: bridgeIcon,
        bridge_id: data.id,
        bridge_name: data.name,
        mode,
        status: data.status,
        status_reason: data.statusReason ?? null,
        connected: isConnected,
        commissioned,
        device_count: deviceCount,
        paired_fabrics: fabricCount,
        fabric_labels: fabricLabels,
        active_sessions: activeSessions,
        active_subscriptions: activeSubscriptions,
        failed_entity_count: failedEntityCount,
        port: data.port,
      },
    });

    payloads.push({
      entityId: `${MATTER_HUB_BRIDGE_BINARY_PREFIX}${slug}_connected`,
      state: isConnected ? "on" : "off",
      attributes: {
        friendly_name: `Matter Bridge: ${data.name} Connectivity`,
        device_class: "connectivity",
        bridge_id: data.id,
        bridge_name: data.name,
        mode,
        commissioned,
        device_count: deviceCount,
        active_sessions: activeSessions,
        failed_entity_count: failedEntityCount,
      },
    });

    summaries.push({
      id: data.id,
      name: data.name,
      slug,
      mode,
      status: data.status,
      connected: isConnected,
      commissioned,
      devices: deviceCount,
      sessions: activeSessions,
      failed_entities: failedEntityCount,
    });
  }

  const totalBridges = bridges.length;
  const totalDevicesLabel = formatDeviceCount(totalDevices);
  const hasProblem = problemReasons.length > 0;

  let globalState: string;
  let globalIcon: string;
  if (totalBridges === 0) {
    globalState = "No Bridges Configured";
    globalIcon = "mdi:hub-outline";
  } else if (hasProblem) {
    globalState = `Degraded (${healthyCount}/${totalBridges} Healthy) · ${totalDevicesLabel}`;
    globalIcon = "mdi:alert-circle";
  } else if (unpairedCount > 0) {
    globalState = `${connectedCount}/${totalBridges} Connected (${unpairedCount} unpaired) · ${totalDevicesLabel}`;
    globalIcon = "mdi:qrcode-scan";
  } else {
    globalState = `${connectedCount}/${totalBridges} Connected · ${totalDevicesLabel}`;
    globalIcon = "mdi:hub";
  }

  payloads.push({
    entityId: MATTER_HUB_STATUS_ENTITY,
    state: globalState,
    attributes: {
      friendly_name: "Matter Hub Status",
      icon: globalIcon,
      total_bridges: totalBridges,
      running_bridges: runningCount,
      connected_bridges: connectedCount,
      unpaired_bridges: unpairedCount,
      failed_bridges: failedBridgesCount,
      stopped_bridges: stoppedBridgesCount,
      total_devices: totalDevices,
      total_active_sessions: totalSessions,
      total_subscriptions: totalSubscriptions,
      total_failed_entities: totalFailedEntities,
      bridges: summaries,
      version,
    },
  });

  payloads.push({
    entityId: MATTER_HUB_PROBLEM_ENTITY,
    state: hasProblem ? "on" : "off",
    attributes: {
      friendly_name: "Matter Hub Health",
      device_class: "problem",
      icon: hasProblem ? "mdi:alert-circle" : "mdi:check-circle",
      reason: hasProblem ? problemReasons.join("; ") : "OK",
    },
  });

  return payloads;
}

export class HomeAssistantTelemetryService extends Service {
  private readonly log: BetterLogger;
  private readonly pollIntervalMs: number;
  private readonly heartbeatResyncMs: number;
  private readonly startupGraceMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly nowFn: () => number;
  private readonly startedAtMs: number;

  private pollTimer?: NodeJS.Timeout;
  private debounceTimer?: NodeJS.Timeout;
  private syncInFlight: Promise<void> | null = null;
  private pendingSync = false;
  private disposed = false;

  private readonly lastPayloads = new Map<string, string>();
  private readonly publishedBridgeEntityIds = new Set<string>();
  private lastFullSyncMs = 0;
  private lastSeenRunningSince = -1;
  private orphanSweepDone = false;

  constructor(
    logger: LoggerService,
    private readonly bridgeService: BridgeService,
    private readonly haClient: HomeAssistantClient,
    private readonly options: HomeAssistantTelemetryOptions,
  ) {
    super("HomeAssistantTelemetryService");
    this.log = logger.get(this);
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.heartbeatResyncMs =
      options.heartbeatResyncMs ?? DEFAULT_HEARTBEAT_RESYNC_MS;
    this.startupGraceMs = options.startupGraceMs ?? DEFAULT_STARTUP_GRACE_MS;
    this.fetchFn = options.fetchFn ?? fetch;
    this.nowFn = options.nowFn ?? Date.now;
    this.startedAtMs = this.nowFn();
  }

  start(): void {
    if (this.disposed || this.pollTimer) {
      return;
    }
    void this.syncNow();
    this.pollTimer = setInterval(() => {
      void this.syncNow();
    }, this.pollIntervalMs);
    this.pollTimer.unref();
  }

  scheduleSync(): void {
    if (this.disposed) {
      return;
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      void this.syncNow();
    }, DEBOUNCE_SYNC_MS);
    this.debounceTimer.unref();
  }

  async syncNow(): Promise<void> {
    if (this.disposed) {
      return;
    }
    if (this.syncInFlight) {
      this.pendingSync = true;
      return this.syncInFlight;
    }
    this.syncInFlight = this.doSync().finally(() => {
      this.syncInFlight = null;
      if (this.pendingSync && !this.disposed) {
        this.pendingSync = false;
        void this.syncNow();
      }
    });
    return this.syncInFlight;
  }

  override async dispose(): Promise<void> {
    this.disposed = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    if (this.syncInFlight) {
      await this.syncInFlight.catch(() => undefined);
    }
  }

  private async doSync(): Promise<void> {
    const baseUrl = this.haClient.baseUrl;
    const token = this.haClient.accessToken;
    if (!baseUrl || !token) {
      return;
    }

    const now = this.nowFn();
    const haConnected = this.haClient.connection?.connected ?? false;
    const runningSince = this.haClient.runningSince;
    const haRestarted =
      runningSince > 0 && runningSince !== this.lastSeenRunningSince;
    const heartbeatDue = now - this.lastFullSyncMs >= this.heartbeatResyncMs;
    const forceRepublish = haRestarted || heartbeatDue;

    const payloads = buildMatterHubTelemetryPayloads({
      bridges: this.bridgeService.bridges,
      haConnected,
      version: this.options.version,
      pastStartupGrace: now - this.startedAtMs >= this.startupGraceMs,
    });

    const activeBridgeEntityIds = new Set<string>(
      payloads
        .map((p) => p.entityId)
        .filter((id) => isMatterHubBridgeEntityId(id)),
    );

    // One-time sweep on startup or HA restart to remove orphaned per-bridge
    // entities from bridges deleted or renamed in a previous session.
    if (!this.orphanSweepDone || haRestarted) {
      const swept = await this.sweepOrphanedBridgeEntities(
        baseUrl,
        token,
        activeBridgeEntityIds,
      );
      if (swept) {
        this.orphanSweepDone = true;
      }
    }

    // Delete entities for bridges removed or renamed during this session.
    for (const prevId of [...this.publishedBridgeEntityIds]) {
      if (!activeBridgeEntityIds.has(prevId)) {
        const deleted = await this.deleteState(baseUrl, token, prevId);
        if (deleted) {
          this.publishedBridgeEntityIds.delete(prevId);
          this.lastPayloads.delete(prevId);
        }
      }
    }

    let allSucceeded = true;
    for (const item of payloads) {
      const serialized = JSON.stringify({
        state: item.state,
        attributes: item.attributes,
      });
      if (
        !forceRepublish &&
        this.lastPayloads.get(item.entityId) === serialized
      ) {
        continue;
      }
      const ok = await this.postState(
        baseUrl,
        token,
        item.entityId,
        serialized,
      );
      if (ok) {
        this.lastPayloads.set(item.entityId, serialized);
        if (isMatterHubBridgeEntityId(item.entityId)) {
          this.publishedBridgeEntityIds.add(item.entityId);
        }
      } else {
        allSucceeded = false;
      }
    }

    if (allSucceeded) {
      if (forceRepublish) {
        this.lastFullSyncMs = now;
      }
      if (runningSince > 0) {
        this.lastSeenRunningSince = runningSince;
      }
    }
  }

  private async sweepOrphanedBridgeEntities(
    baseUrl: string,
    token: string,
    activeBridgeEntityIds: Set<string>,
  ): Promise<boolean> {
    try {
      const res = await this.fetchFn(`${baseUrl}/api/states`, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) {
        return false;
      }
      const list = (await res.json()) as Array<{ entity_id?: unknown }>;
      if (!Array.isArray(list)) {
        return false;
      }
      for (const entry of list) {
        const id = typeof entry?.entity_id === "string" ? entry.entity_id : "";
        if (isMatterHubBridgeEntityId(id) && !activeBridgeEntityIds.has(id)) {
          await this.deleteState(baseUrl, token, id);
          this.publishedBridgeEntityIds.delete(id);
          this.lastPayloads.delete(id);
        }
      }
      return true;
    } catch (err) {
      this.log.debug(
        "Skipping Matter Hub orphan entity sweep (HA unavailable)",
        {
          error: err instanceof Error ? err.message : String(err),
        },
      );
      return false;
    }
  }

  private async postState(
    baseUrl: string,
    token: string,
    entityId: string,
    body: string,
  ): Promise<boolean> {
    try {
      const res = await this.fetchFn(
        `${baseUrl}/api/states/${encodeURIComponent(entityId)}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        },
      );
      return res.ok;
    } catch (err) {
      this.log.debug("Failed to publish Matter Hub dashboard entity", {
        entityId,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  private async deleteState(
    baseUrl: string,
    token: string,
    entityId: string,
  ): Promise<boolean> {
    try {
      const res = await this.fetchFn(
        `${baseUrl}/api/states/${encodeURIComponent(entityId)}`,
        {
          method: "DELETE",
          headers: {
            Authorization: `Bearer ${token}`,
          },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        },
      );
      return res.ok || res.status === 404;
    } catch {
      return false;
    }
  }
}
