const ADDON_TELEMETRY_ENTITY_RE =
  /^(sensor|binary_sensor)\.(matter_hub|gcs_backup)_/;

/**
 * Identifies Home Assistant dashboard telemetry entities published by our own
 * add-ons (`hamh` and `gcs_backup`). Excluding them from Matter Hub's registry
 * and entity filters guarantees they are never bridged back into Google Home /
 * Matter controllers and never trigger registry refresh loops.
 */
export function isAddonTelemetryEntityId(entityId: string): boolean {
  return ADDON_TELEMETRY_ENTITY_RE.test(entityId);
}
