import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { afterAll, describe, expect, it } from "vitest";
import type { BridgeService } from "../services/bridges/bridge-service.js";
import { EXTERNAL_PLUGINS_DISABLED_ERROR, pluginApi } from "./plugin-api.js";

// A server mode bridge carries none of the plugin surface: no pluginInfo, no
// enablePlugin and friends. The plugins API must skip it in the listing and
// answer the per-bridge routes cleanly instead of 500ing the page (#430).

const dir = mkdtempSync(join(tmpdir(), "hamh-plugin-api-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const pluginBridge = {
  id: "b1",
  data: { name: "Bridge One" },
  pluginInfo: {
    metadata: [
      {
        name: "camera",
        version: "1.0.0",
        source: "builtin",
        enabled: true,
        config: {},
      },
    ],
    circuitBreakers: {},
    devices: [],
  },
};
const serverModeBridge = {
  id: "sm1",
  data: { name: "Vacuum" },
  // no pluginInfo, no plugin methods
};

function service(bridges: object[] = [pluginBridge, serverModeBridge]) {
  return {
    bridges,
    get: (id: string) =>
      bridges.find((b) => (b as { id: string }).id === id) as never,
  } as unknown as BridgeService;
}

async function withRouter(
  fn: (baseUrl: string) => Promise<void>,
  bridges?: object[],
): Promise<void> {
  const app = express();
  app.use(express.json());
  app.use("/plugins", pluginApi(service(bridges), dir));
  const server = app.listen(0);
  try {
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const { port } = server.address() as AddressInfo;
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("plugin api with a server mode bridge present (#430)", () => {
  it("lists plugins without 500ing, skipping the server mode bridge", async () => {
    await withRouter(async (base) => {
      const res = await fetch(`${base}/plugins`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as Array<{ bridgeId: string }>;
      const ids = body.map((b) => b.bridgeId);
      expect(ids).toContain("b1");
      expect(ids).not.toContain("sm1");
    });
  });

  it("answers per-bridge plugin routes with 400 for a server mode bridge", async () => {
    await withRouter(async (base) => {
      const res = await fetch(`${base}/plugins/sm1/camera/enable`, {
        method: "POST",
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toContain("does not support plugins");
    });
  });

  it("answers a config update without a JSON body with 400", async () => {
    await withRouter(
      async (base) => {
        const res = await fetch(`${base}/plugins/b1/camera/config`, {
          method: "POST",
        });
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({
          error: "config object is required",
        });
      },
      [{ ...pluginBridge, enablePlugin: async () => undefined }],
    );
  });

  it("still 404s for an unknown bridge id", async () => {
    await withRouter(async (base) => {
      const res = await fetch(`${base}/plugins/nope/camera/enable`, {
        method: "POST",
      });
      expect(res.status).toBe(404);
    });
  });
});

describe("secret config values in the listing", () => {
  const bridgeWithToken = {
    id: "b1",
    data: { name: "Bridge One" },
    getPluginConfigSchema: (name: string) =>
      name === "camera"
        ? {
            title: "Camera",
            properties: {
              haToken: { type: "string", title: "Token", secret: true },
              cameras: { type: "string", title: "Cameras" },
            },
          }
        : undefined,
    pluginInfo: {
      metadata: [
        {
          name: "camera",
          version: "1.0.0",
          source: "builtin",
          enabled: true,
          config: { cameras: "camera.x", haToken: "very-secret-token" },
        },
      ],
      circuitBreakers: {},
      devices: [],
    },
  };

  it("never serves a stored secret to the browser", async () => {
    await withRouter(
      async (base) => {
        const res = await fetch(`${base}/plugins`);
        const body = (await res.json()) as Array<{
          plugins: Array<{ config: Record<string, unknown> }>;
        }>;
        expect(body[0].plugins[0].config).toEqual({
          cameras: "camera.x",
          haToken: "__unchanged__",
        });
      },
      [bridgeWithToken],
    );
  });

  it("leaves an unset secret alone so the dialog shows it empty", async () => {
    const noToken = {
      ...bridgeWithToken,
      pluginInfo: {
        ...bridgeWithToken.pluginInfo,
        metadata: [
          {
            ...bridgeWithToken.pluginInfo.metadata[0],
            config: { cameras: "camera.x" },
          },
        ],
      },
    };
    await withRouter(
      async (base) => {
        const res = await fetch(`${base}/plugins`);
        const body = (await res.json()) as Array<{
          plugins: Array<{ config: Record<string, unknown> }>;
        }>;
        expect(body[0].plugins[0].config).toEqual({ cameras: "camera.x" });
      },
      [noToken],
    );
  });
});

// #439 review: the enable/disable routes answered {enabled:true/false} no
// matter what happened. The response has to carry the manager's resulting
// state, and an unknown plugin name is a 404, not a fake success.
describe("enable/disable route honesty (#439 review)", () => {
  const meta = (enabled: boolean) => ({
    name: "camera",
    version: "1.0.0",
    source: "builtin",
    enabled,
    config: {},
  });
  const togglingBridge = {
    id: "b1",
    data: { name: "Bridge One" },
    pluginInfo: { metadata: [meta(true)], circuitBreakers: {}, devices: [] },
    enablePlugin: async (name: string) =>
      name === "camera" ? meta(false) : undefined,
    disablePlugin: async (name: string) =>
      name === "camera" ? meta(false) : undefined,
  };

  it("404s an unknown plugin name on enable", async () => {
    await withRouter(
      async (base) => {
        const res = await fetch(`${base}/plugins/b1/nope/enable`, {
          method: "POST",
        });
        expect(res.status).toBe(404);
      },
      [togglingBridge],
    );
  });

  it("404s an unknown plugin name on disable", async () => {
    await withRouter(
      async (base) => {
        const res = await fetch(`${base}/plugins/b1/nope/disable`, {
          method: "POST",
        });
        expect(res.status).toBe(404);
      },
      [togglingBridge],
    );
  });

  it("reports the resulting state when an enable did not stick", async () => {
    await withRouter(
      async (base) => {
        const res = await fetch(`${base}/plugins/b1/camera/enable`, {
          method: "POST",
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          enabled: boolean;
          success: boolean;
        };
        expect(body.enabled).toBe(false);
        expect(body.success).toBe(false);
      },
      [togglingBridge],
    );
  });

  it("reports the resulting state on disable", async () => {
    await withRouter(
      async (base) => {
        const res = await fetch(`${base}/plugins/b1/camera/disable`, {
          method: "POST",
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          enabled: boolean;
          success: boolean;
        };
        expect(body.enabled).toBe(false);
        expect(body.success).toBe(true);
      },
      [togglingBridge],
    );
  });
});

describe("hardened external plugin lockdown", () => {
  it("returns an empty list for installed external packages", async () => {
    await withRouter(async (base) => {
      const res = await fetch(`${base}/plugins/installed`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual([]);
    });
  });

  it.each([
    ["install", { packageName: "hamh-plugin-example" }],
    ["uninstall", { packageName: "hamh-plugin-example" }],
    ["install-local", { path: "/tmp/my-plugin" }],
  ])("rejects POST /plugins/%s with 403", async (route, payload) => {
    await withRouter(async (base) => {
      const res = await fetch(`${base}/plugins/${route}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({
        error: EXTERNAL_PLUGINS_DISABLED_ERROR,
      });
    });
  });

  it("rejects POST /plugins/upload with 403", async () => {
    await withRouter(async (base) => {
      const res = await fetch(`${base}/plugins/upload`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: "fake-tgz-bytes",
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({
        error: EXTERNAL_PLUGINS_DISABLED_ERROR,
      });
    });
  });
});
