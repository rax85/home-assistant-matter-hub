import {
  type BridgeConfig,
  type BridgeTopologyDiff,
  HomeAssistantMatcherType,
} from "@home-assistant-matter-hub/common";
import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithProviders } from "../../test/render.tsx";
import { TopologyDiffPreview } from "./TopologyDiffPreview.tsx";

const savedBridge: BridgeConfig = {
  name: "Home Bridge",
  port: 5540,
  filter: {
    include: [{ type: HomeAssistantMatcherType.Domain, value: "light" }],
    exclude: [],
  },
  featureFlags: {
    autoComposedDevices: false,
  },
};

const makeDiff = (
  overrides: Partial<BridgeTopologyDiff> = {},
): BridgeTopologyDiff => ({
  hasChanges: true,
  isCommissioned: true,
  fabricCount: 2,
  serverModeChanged: false,
  summary: {
    beforeEndpoints: 3,
    afterEndpoints: 2,
    added: 1,
    removed: 1,
    absorbed: 1,
    recomposed: 1,
    unchanged: 0,
  },
  added: [
    {
      entityId: "switch.garage",
      endpointId: "switch_garage",
      domain: "switch",
      kind: "standalone",
      subEntityIds: [],
      name: "Garage",
      deviceName: "Garage Relay",
      areaName: "Garage",
    },
  ],
  removed: [
    {
      entityId: "light.old",
      endpointId: "light_old",
      domain: "light",
      kind: "standalone",
      subEntityIds: [],
      name: "Old Lamp",
    },
  ],
  absorbed: [
    {
      entityId: "sensor.temp_hum",
      absorbedIntoEntityId: "sensor.temp",
      role: "sub_endpoint",
      name: "Humidity",
    },
  ],
  recomposed: [
    {
      entityId: "sensor.temp",
      endpointId: "sensor_temp",
      beforeKind: "standalone",
      afterKind: "composed_sensor",
      beforeSubEntityIds: [],
      afterSubEntityIds: ["sensor.temp_hum"],
      name: "Temperature",
    },
  ],
  warnings: ["commissionedTopologyChange"],
  ...overrides,
});

describe("TopologyDiffPreview", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("renders nothing when filter and feature flags match the saved bridge", () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    renderWithProviders(
      <TopologyDiffPreview
        bridgeId="b1"
        savedBridge={savedBridge}
        draftConfig={{ ...savedBridge }}
      />,
    );

    act(() => vi.advanceTimersByTime(1000));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(
      screen.queryByText("Pending Endpoint Changes"),
    ).not.toBeInTheDocument();
  });

  it("renders nothing when RJSF materializes schema defaults without actual edits", () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    const minimalSaved: BridgeConfig = {
      name: "Home Bridge",
      port: 5540,
      filter: {
        include: [{ type: HomeAssistantMatcherType.Domain, value: "light" }],
        exclude: [],
      },
    };

    renderWithProviders(
      <TopologyDiffPreview
        bridgeId="b1"
        savedBridge={minimalSaved}
        draftConfig={{
          ...minimalSaved,
          name: "Renamed Bridge",
          filter: {
            ...minimalSaved.filter,
            includeMode: "any",
          },
          featureFlags: {
            autoComposedDevices: true,
            autoBatteryMapping: true,
          },
        }}
      />,
    );

    act(() => vi.advanceTimersByTime(1000));
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("displays summary chips, commissioned warning, and expandable entity diff", async () => {
    const fetchSpy = vi.fn(async () => ({
      ok: true,
      text: async () => JSON.stringify(makeDiff()),
    }));
    vi.stubGlobal("fetch", fetchSpy);

    renderWithProviders(
      <TopologyDiffPreview
        bridgeId="b1"
        savedBridge={savedBridge}
        draftConfig={{
          ...savedBridge,
          featureFlags: { autoComposedDevices: true },
        }}
      />,
    );

    await act(async () => vi.advanceTimersByTime(500));

    expect(fetchSpy).toHaveBeenCalledWith(
      "api/matter/bridges/b1/topology-preview",
      expect.objectContaining({ method: "POST" }),
    );
    expect(screen.getByText("Pending Endpoint Changes")).toBeInTheDocument();
    expect(screen.getByText("3 → 2 Matter endpoints")).toBeInTheDocument();
    expect(screen.getByText("+1 added")).toBeInTheDocument();
    expect(screen.getByText("-1 removed")).toBeInTheDocument();
    expect(screen.getByText("1 composed into parent")).toBeInTheDocument();
    expect(screen.getByText("~1 reshaped")).toBeInTheDocument();
    expect(
      screen.getByText(/paired with 2 controller fabric/i),
    ).toBeInTheDocument();

    const toggle = screen.getByRole("button", { name: /show details/i });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(
      screen.getByRole("button", { name: /hide details/i }),
    ).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Garage")).toBeInTheDocument();
    expect(screen.getByText("Old Lamp")).toBeInTheDocument();
    expect(
      screen.getByText(/sensor\.temp_hum \(merged into sensor\.temp\)/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Standalone \(0\) → Composed Sensor \(1\)/),
    ).toBeInTheDocument();
  });

  it("ignores stale responses arriving out of order", async () => {
    const pending: Array<(val: unknown) => void> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise((resolve) => pending.push(resolve))),
    );

    const { rerender } = renderWithProviders(
      <TopologyDiffPreview
        bridgeId="b1"
        savedBridge={savedBridge}
        draftConfig={{
          ...savedBridge,
          filter: {
            include: [
              { type: HomeAssistantMatcherType.Domain, value: "switch" },
            ],
            exclude: [],
          },
        }}
      />,
    );
    act(() => vi.advanceTimersByTime(500));

    rerender(
      <TopologyDiffPreview
        bridgeId="b1"
        savedBridge={savedBridge}
        draftConfig={{
          ...savedBridge,
          filter: {
            include: [
              { type: HomeAssistantMatcherType.Domain, value: "sensor" },
            ],
            exclude: [],
          },
        }}
      />,
    );
    act(() => vi.advanceTimersByTime(500));
    expect(pending).toHaveLength(2);

    await act(async () =>
      pending[1]({
        ok: true,
        text: async () =>
          JSON.stringify(
            makeDiff({
              summary: {
                beforeEndpoints: 3,
                afterEndpoints: 5,
                added: 2,
                removed: 0,
                absorbed: 0,
                recomposed: 0,
                unchanged: 3,
              },
              warnings: [],
            }),
          ),
      }),
    );
    await act(async () =>
      pending[0]({
        ok: true,
        text: async () =>
          JSON.stringify(
            makeDiff({
              summary: {
                beforeEndpoints: 3,
                afterEndpoints: 1,
                added: 0,
                removed: 2,
                absorbed: 0,
                recomposed: 0,
                unchanged: 1,
              },
            }),
          ),
      }),
    );

    expect(screen.getByText("+2 added")).toBeInTheDocument();
    expect(screen.queryByText("-2 removed")).not.toBeInTheDocument();
  });

  it("clears stale diff on error and recovers when clicking Retry", async () => {
    let attempt = 0;
    const fetchSpy = vi.fn(async () => {
      attempt++;
      if (attempt === 1) {
        return {
          ok: false,
          text: async () => JSON.stringify({ error: "Service unavailable" }),
        };
      }
      return {
        ok: true,
        text: async () => JSON.stringify(makeDiff()),
      };
    });
    vi.stubGlobal("fetch", fetchSpy);

    renderWithProviders(
      <TopologyDiffPreview
        bridgeId="b1"
        savedBridge={savedBridge}
        draftConfig={{
          ...savedBridge,
          featureFlags: { autoComposedDevices: true },
        }}
      />,
    );

    await act(async () => vi.advanceTimersByTime(500));
    expect(screen.getByText("Service unavailable")).toBeInTheDocument();
    expect(screen.queryByText("+1 added")).not.toBeInTheDocument();

    fireEvent.click(screen.getByText("Retry"));
    await act(async () => vi.advanceTimersByTime(500));
    expect(screen.getByText("+1 added")).toBeInTheDocument();
  });
});
