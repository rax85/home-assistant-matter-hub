import express from "express";
import { type PluginConfigSchema, SECRET_UNCHANGED } from "../plugins/types.js";
import type { BridgeService } from "../services/bridges/bridge-service.js";

export const EXTERNAL_PLUGINS_DISABLED_ERROR =
  "External plugin installation is disabled in this hardened build. Only built-in plugins are supported.";

// Secret fields never leave the backend; the dialog round-trips the
// placeholder and updateConfig swaps the stored value back in.
function redactSecrets(
  config: Record<string, unknown>,
  schema: PluginConfigSchema | undefined,
): Record<string, unknown> {
  if (!schema) return config;
  const out = { ...config };
  for (const [key, prop] of Object.entries(schema.properties)) {
    if (prop.secret && out[key] != null && out[key] !== "") {
      out[key] = SECRET_UNCHANGED;
    }
  }
  return out;
}

export function pluginApi(
  bridgeService: BridgeService,
  _storageLocation: string,
) {
  const router = express.Router();

  /**
   * GET /api/plugins
   * Returns all plugins across all bridges with metadata, devices, and circuit breaker state.
   */
  router.get("/", (_req, res) => {
    const result: Array<{
      bridgeId: string;
      bridgeName: string;
      plugins: Array<{
        name: string;
        version: string;
        source: string;
        enabled: boolean;
        config: Record<string, unknown>;
        circuitBreaker?: {
          failures: number;
          disabled: boolean;
          lastError?: string;
          disabledAt?: number;
        };
        devices: Array<{
          id: string;
          name: string;
          deviceType: string;
        }>;
      }>;
    }> = [];

    for (const bridge of bridgeService.bridges) {
      // Server mode bridges host no plugins and have no pluginInfo (#430).
      const info = bridge.pluginInfo;
      if (!info) continue;
      const plugins = info.metadata.map((meta) => ({
        name: meta.name,
        version: meta.version,
        source: meta.source,
        enabled: meta.enabled,
        config: redactSecrets(
          meta.config,
          bridge.getPluginConfigSchema?.(meta.name),
        ),
        circuitBreaker: info.circuitBreakers[meta.name],
        devices: info.devices
          .filter((d) => d.pluginName === meta.name)
          .map((d) => ({
            id: d.device.id,
            name: d.device.name,
            // custom endpointType devices have no built-in deviceType key
            deviceType: d.device.deviceType ?? "custom",
          })),
      }));

      result.push({
        bridgeId: bridge.id,
        bridgeName: bridge.data.name,
        plugins,
      });
    }

    res.json(result);
  });

  // Resolve a plugin-capable bridge or answer the request with an error.
  // Server mode bridges have none of the plugin methods (#430).
  function pluginBridge(bridgeId: string, res: express.Response) {
    const bridge = bridgeService.get(bridgeId);
    if (!bridge) {
      res.status(404).json({ error: "Bridge not found" });
      return undefined;
    }
    if (typeof bridge.enablePlugin !== "function") {
      res.status(400).json({ error: "Bridge does not support plugins" });
      return undefined;
    }
    return bridge;
  }

  /**
   * POST /api/plugins/:bridgeId/:pluginName/enable
   */
  router.post("/:bridgeId/:pluginName/enable", async (req, res) => {
    const bridge = pluginBridge(req.params.bridgeId, res);
    if (!bridge) return;
    const { pluginName } = req.params;
    const metadata = await bridge.enablePlugin(pluginName);
    if (!metadata) {
      res.status(404).json({ error: "Plugin not found" });
      return;
    }
    // The manager's resulting state, not the wish: a start the breaker
    // re-disabled reports enabled false here.
    res.json({
      success: metadata.enabled === true,
      pluginName,
      enabled: metadata.enabled,
    });
  });

  /**
   * POST /api/plugins/:bridgeId/:pluginName/disable
   */
  router.post("/:bridgeId/:pluginName/disable", async (req, res) => {
    const bridge = pluginBridge(req.params.bridgeId, res);
    if (!bridge) return;
    const { pluginName } = req.params;
    const metadata = await bridge.disablePlugin(pluginName);
    if (!metadata) {
      res.status(404).json({ error: "Plugin not found" });
      return;
    }
    res.json({
      success: metadata.enabled === false,
      pluginName,
      enabled: metadata.enabled,
    });
  });

  /**
   * GET /api/plugins/:bridgeId/:pluginName/config-schema
   * Get the config schema for a plugin.
   */
  router.get("/:bridgeId/:pluginName/config-schema", (req, res) => {
    const bridge = pluginBridge(req.params.bridgeId, res);
    if (!bridge) return;
    const schema = bridge.getPluginConfigSchema(req.params.pluginName);
    res.json({ pluginName: req.params.pluginName, schema: schema ?? null });
  });

  /**
   * POST /api/plugins/:bridgeId/:pluginName/config
   * Update the config for a plugin.
   * Body: { config: object }
   */
  router.post("/:bridgeId/:pluginName/config", async (req, res) => {
    const bridge = pluginBridge(req.params.bridgeId, res);
    if (!bridge) return;
    const { config } = (req.body ?? {}) as { config?: Record<string, unknown> };
    if (!config || typeof config !== "object") {
      res.status(400).json({ error: "config object is required" });
      return;
    }
    const ok = await bridge.updatePluginConfig(req.params.pluginName, config);
    if (!ok) {
      res.status(404).json({ error: "Plugin not found" });
      return;
    }
    res.json({ success: true, pluginName: req.params.pluginName });
  });

  /**
   * POST /api/plugins/:bridgeId/:pluginName/reset
   * Reset the circuit breaker for a plugin.
   */
  router.post("/:bridgeId/:pluginName/reset", async (req, res) => {
    const bridge = pluginBridge(req.params.bridgeId, res);
    if (!bridge) return;
    const { pluginName } = req.params;
    const metadata = await bridge.resetPlugin(pluginName);
    if (!metadata) {
      res.status(404).json({ error: "Plugin not found" });
      return;
    }
    res.json({
      success: metadata.enabled === true,
      pluginName,
      reset: true,
      enabled: metadata.enabled,
    });
  });

  /**
   * GET /api/plugins/installed
   * External plugins are disabled in this hardened build.
   */
  router.get("/installed", (_req, res) => {
    res.json([]);
  });

  const rejectExternalPlugins: express.RequestHandler = (req, res) => {
    req.resume();
    res.status(403).json({ error: EXTERNAL_PLUGINS_DISABLED_ERROR });
  };

  router.post("/install", rejectExternalPlugins);
  router.post("/uninstall", rejectExternalPlugins);
  router.post("/upload", rejectExternalPlugins);
  router.post("/install-local", rejectExternalPlugins);

  return router;
}
