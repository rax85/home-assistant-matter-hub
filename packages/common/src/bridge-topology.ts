import type { EntityNames } from "./bridge-data.js";

export type TopologyEndpointKind =
  | "standalone"
  | "composed_sensor"
  | "unified_air_quality"
  | "composed_event"
  | "composed_air_purifier"
  | "composed_climate_fan"
  | "user_composed";

export interface TopologyEndpointEntry extends EntityNames {
  readonly entityId: string;
  readonly endpointId: string;
  readonly domain: string;
  readonly kind: TopologyEndpointKind;
  readonly subEntityIds: string[];
  readonly batteryEntityId?: string;
}

export type TopologyAbsorbedRole =
  | "sub_endpoint"
  | "stacked_cluster"
  | "companion_cluster"
  | "battery";

export interface TopologyAbsorbedEntry extends EntityNames {
  readonly entityId: string;
  readonly absorbedIntoEntityId: string;
  readonly role: TopologyAbsorbedRole;
}

export interface TopologyRecomposedEntry extends EntityNames {
  readonly entityId: string;
  readonly endpointId: string;
  readonly beforeKind: TopologyEndpointKind;
  readonly afterKind: TopologyEndpointKind;
  readonly beforeSubEntityIds: string[];
  readonly afterSubEntityIds: string[];
}

export interface BridgeTopologyDiffSummary {
  readonly beforeEndpoints: number;
  readonly afterEndpoints: number;
  readonly added: number;
  readonly removed: number;
  readonly absorbed: number;
  readonly recomposed: number;
  readonly unchanged: number;
}

export interface BridgeTopologyDiff {
  readonly hasChanges: boolean;
  readonly isCommissioned: boolean;
  readonly fabricCount: number;
  readonly serverModeChanged: boolean;
  readonly summary: BridgeTopologyDiffSummary;
  readonly added: TopologyEndpointEntry[];
  readonly removed: TopologyEndpointEntry[];
  readonly absorbed: TopologyAbsorbedEntry[];
  readonly recomposed: TopologyRecomposedEntry[];
  readonly warnings: string[];
}
