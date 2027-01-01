import {
  type BridgeConfig,
  type BridgeFeatureFlags,
  type BridgeTopologyDiff,
  bridgeConfigSchema,
  type HomeAssistantFilter,
} from "@home-assistant-matter-hub/common";
import CompareArrowsIcon from "@mui/icons-material/CompareArrows";
import ExpandLessIcon from "@mui/icons-material/ExpandLess";
import ExpandMoreIcon from "@mui/icons-material/ExpandMore";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Card from "@mui/material/Card";
import CardContent from "@mui/material/CardContent";
import Chip from "@mui/material/Chip";
import CircularProgress from "@mui/material/CircularProgress";
import Collapse from "@mui/material/Collapse";
import List from "@mui/material/List";
import ListItem from "@mui/material/ListItem";
import ListItemText from "@mui/material/ListItemText";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { EntityContext } from "../endpoints/EndpointName.tsx";

export interface TopologyDiffPreviewProps {
  bridgeId: string;
  savedBridge: BridgeConfig;
  draftConfig: Partial<BridgeConfig> | undefined;
}

const tryParseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

// Extract schema defaults once so RJSF materializing default flag values when
// the user edits unrelated fields (name, port) does not look like a flag change.
const FEATURE_FLAG_DEFAULTS: Record<string, unknown> = (() => {
  const props = (
    bridgeConfigSchema.properties?.featureFlags as
      | { properties?: Record<string, { default?: unknown }> }
      | undefined
  )?.properties;
  const defaults: Record<string, unknown> = {};
  if (props) {
    for (const [key, def] of Object.entries(props)) {
      if ("default" in def) defaults[key] = def.default;
    }
  }
  return defaults;
})();

function normalizeFilterAndFlags(
  filter: HomeAssistantFilter | undefined,
  flags: BridgeFeatureFlags | undefined,
): string {
  const normalizedFilter = filter
    ? {
        include: filter.include ?? [],
        exclude: filter.exclude ?? [],
        includeMode: filter.includeMode ?? "any",
      }
    : undefined;
  const rawFlags = (flags ?? {}) as Record<string, unknown>;
  const allKeys = [
    ...new Set([
      ...Object.keys(FEATURE_FLAG_DEFAULTS),
      ...Object.keys(rawFlags),
    ]),
  ].sort();
  const normalizedFlags: Record<string, unknown> = {};
  for (const key of allKeys) {
    const val = rawFlags[key];
    const effective = val !== undefined ? val : FEATURE_FLAG_DEFAULTS[key];
    if (effective !== undefined) {
      normalizedFlags[key] = effective;
    }
  }
  return JSON.stringify({
    filter: normalizedFilter,
    featureFlags: normalizedFlags,
  });
}

export function TopologyDiffPreview({
  bridgeId,
  savedBridge,
  draftConfig,
}: TopologyDiffPreviewProps) {
  const { t } = useTranslation();
  const [loading, setLoading] = useState(false);
  const [diff, setDiff] = useState<BridgeTopologyDiff | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [retryTick, setRetryTick] = useState(0);
  const requestRef = useRef(0);
  const lastFetchedKeyRef = useRef("");

  const savedKey = useMemo(
    () => normalizeFilterAndFlags(savedBridge.filter, savedBridge.featureFlags),
    [savedBridge.filter, savedBridge.featureFlags],
  );

  const draftKey = useMemo(
    () =>
      normalizeFilterAndFlags(draftConfig?.filter, draftConfig?.featureFlags),
    [draftConfig?.filter, draftConfig?.featureFlags],
  );

  const hasFilterOrFlagEdits =
    Boolean(draftConfig?.filter) && draftKey !== savedKey;
  const fetchCacheKey = `${bridgeId}:${draftKey}:${retryTick}`;

  useEffect(() => {
    if (!hasFilterOrFlagEdits || !draftConfig?.filter) {
      requestRef.current++;
      lastFetchedKeyRef.current = "";
      setLoading(false);
      setDiff(null);
      setError(null);
      setExpanded(false);
      return;
    }

    if (fetchCacheKey === lastFetchedKeyRef.current) {
      return;
    }

    const filterPayload = draftConfig.filter;
    const flagsPayload = draftConfig.featureFlags;
    const controller = new AbortController();

    const timer = setTimeout(async () => {
      lastFetchedKeyRef.current = fetchCacheKey;
      const request = ++requestRef.current;
      setLoading(true);
      setError(null);
      try {
        const res = await fetch(
          `api/matter/bridges/${encodeURIComponent(bridgeId)}/topology-preview`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            signal: controller.signal,
            body: JSON.stringify({
              filter: filterPayload,
              featureFlags: flagsPayload,
            }),
          },
        );
        const text = await res.text();
        if (request !== requestRef.current) return;
        const parsed = tryParseJson(text);
        if (!res.ok) {
          const message =
            typeof parsed === "object" && parsed !== null && "error" in parsed
              ? String((parsed as { error?: unknown }).error)
              : text || t("topologyPreview.fetchFailed");
          throw new Error(message);
        }
        setDiff(parsed as BridgeTopologyDiff);
      } catch (e) {
        if (controller.signal.aborted) return;
        if (request === requestRef.current) {
          lastFetchedKeyRef.current = "";
          setDiff(null);
          setError(
            e instanceof Error ? e.message : t("topologyPreview.fetchFailed"),
          );
        }
      } finally {
        if (request === requestRef.current) setLoading(false);
      }
    }, 500);

    return () => {
      clearTimeout(timer);
      controller.abort();
      requestRef.current++;
    };
  }, [
    bridgeId,
    draftConfig?.featureFlags,
    draftConfig?.filter,
    fetchCacheKey,
    hasFilterOrFlagEdits,
    t,
  ]);

  if (!hasFilterOrFlagEdits) {
    return null;
  }

  const warningText = (code: string, fabricCount: number): string => {
    switch (code) {
      case "commissionedTopologyChange":
        return t("topologyPreview.commissionedWarning", { count: fabricCount });
      case "serverModeChanged":
        return t("topologyPreview.serverModeChangedWarning");
      case "serverModeCapExceeded":
        return t("topologyPreview.serverModeCapWarning");
      default:
        return code;
    }
  };

  const kindLabel = (kind: string): string =>
    t(`topologyPreview.kinds.${kind}`, { defaultValue: kind });

  const hasDetailItems =
    diff !== null &&
    (diff.added.length > 0 ||
      diff.removed.length > 0 ||
      diff.absorbed.length > 0 ||
      diff.recomposed.length > 0);

  return (
    <Card variant="outlined">
      <CardContent>
        <Stack spacing={1.5}>
          <Box
            display="flex"
            alignItems="center"
            justifyContent="space-between"
            flexWrap="wrap"
            gap={1}
          >
            <Box display="flex" alignItems="center" gap={1}>
              <CompareArrowsIcon fontSize="small" color="primary" />
              <Typography variant="subtitle1" fontWeight={600}>
                {t("topologyPreview.title")}
              </Typography>
              {loading && <CircularProgress size={16} />}
            </Box>
            {diff && (
              <Typography variant="caption" color="text.secondary">
                {t("topologyPreview.endpointCountChange", {
                  before: diff.summary.beforeEndpoints,
                  after: diff.summary.afterEndpoints,
                })}
              </Typography>
            )}
          </Box>

          {loading && !diff && !error && (
            <Typography variant="body2" color="text.secondary">
              {t("topologyPreview.loading")}
            </Typography>
          )}

          {error && (
            <Alert
              severity="error"
              action={
                <Button
                  color="inherit"
                  size="small"
                  onClick={() => setRetryTick((n) => n + 1)}
                >
                  {t("topologyPreview.retry")}
                </Button>
              }
            >
              {error}
            </Alert>
          )}

          {diff && !diff.hasChanges && (
            <Typography variant="body2" color="text.secondary">
              {t("topologyPreview.noChanges")}
            </Typography>
          )}

          {diff?.hasChanges && (
            <>
              <Box display="flex" gap={0.75} flexWrap="wrap">
                {diff.summary.added > 0 && (
                  <Chip
                    size="small"
                    color="success"
                    variant="outlined"
                    label={t("topologyPreview.summaryAdded", {
                      count: diff.summary.added,
                    })}
                  />
                )}
                {diff.summary.removed > 0 && (
                  <Chip
                    size="small"
                    color="error"
                    variant="outlined"
                    label={t("topologyPreview.summaryRemoved", {
                      count: diff.summary.removed,
                    })}
                  />
                )}
                {diff.summary.absorbed > 0 && (
                  <Chip
                    size="small"
                    color="info"
                    variant="outlined"
                    label={t("topologyPreview.summaryAbsorbed", {
                      count: diff.summary.absorbed,
                    })}
                  />
                )}
                {diff.summary.recomposed > 0 && (
                  <Chip
                    size="small"
                    color="warning"
                    variant="outlined"
                    label={t("topologyPreview.summaryRecomposed", {
                      count: diff.summary.recomposed,
                    })}
                  />
                )}
                <Chip
                  size="small"
                  variant="outlined"
                  label={t("topologyPreview.summaryUnchanged", {
                    count: diff.summary.unchanged,
                  })}
                />
              </Box>

              {diff.warnings.map((code) => (
                <Alert key={code} severity="warning" variant="outlined">
                  {warningText(code, diff.fabricCount)}
                </Alert>
              ))}

              {hasDetailItems && (
                <Box>
                  <Button
                    size="small"
                    aria-expanded={expanded}
                    onClick={() => setExpanded((v) => !v)}
                    endIcon={expanded ? <ExpandLessIcon /> : <ExpandMoreIcon />}
                  >
                    {expanded
                      ? t("topologyPreview.hideDetails")
                      : t("topologyPreview.showDetails")}
                  </Button>

                  <Collapse in={expanded}>
                    <Stack spacing={1.5} sx={{ mt: 1 }}>
                      {diff.added.length > 0 && (
                        <Box>
                          <Typography
                            variant="caption"
                            fontWeight={600}
                            color="success.main"
                          >
                            {t("topologyPreview.sectionAdded", {
                              count: diff.added.length,
                            })}
                          </Typography>
                          <List dense disablePadding>
                            {diff.added.map((item) => (
                              <ListItem key={item.entityId} disableGutters>
                                <ListItemText
                                  primary={item.name || item.entityId}
                                  secondary={
                                    <>
                                      {item.entityId}
                                      <EntityContext
                                        name={item.name}
                                        deviceName={item.deviceName}
                                        areaName={item.areaName}
                                      />
                                    </>
                                  }
                                />
                              </ListItem>
                            ))}
                          </List>
                        </Box>
                      )}

                      {diff.removed.length > 0 && (
                        <Box>
                          <Typography
                            variant="caption"
                            fontWeight={600}
                            color="error.main"
                          >
                            {t("topologyPreview.sectionRemoved", {
                              count: diff.removed.length,
                            })}
                          </Typography>
                          <List dense disablePadding>
                            {diff.removed.map((item) => (
                              <ListItem key={item.entityId} disableGutters>
                                <ListItemText
                                  primary={item.name || item.entityId}
                                  secondary={
                                    <>
                                      {item.entityId}
                                      <EntityContext
                                        name={item.name}
                                        deviceName={item.deviceName}
                                        areaName={item.areaName}
                                      />
                                    </>
                                  }
                                />
                              </ListItem>
                            ))}
                          </List>
                        </Box>
                      )}

                      {diff.absorbed.length > 0 && (
                        <Box>
                          <Typography
                            variant="caption"
                            fontWeight={600}
                            color="info.main"
                          >
                            {t("topologyPreview.sectionAbsorbed", {
                              count: diff.absorbed.length,
                            })}
                          </Typography>
                          <List dense disablePadding>
                            {diff.absorbed.map((item) => (
                              <ListItem key={item.entityId} disableGutters>
                                <ListItemText
                                  primary={item.name || item.entityId}
                                  secondary={`${item.entityId} (${t("topologyPreview.absorbedInto", { parent: item.absorbedIntoEntityId })})`}
                                />
                              </ListItem>
                            ))}
                          </List>
                        </Box>
                      )}

                      {diff.recomposed.length > 0 && (
                        <Box>
                          <Typography
                            variant="caption"
                            fontWeight={600}
                            color="warning.main"
                          >
                            {t("topologyPreview.sectionRecomposed", {
                              count: diff.recomposed.length,
                            })}
                          </Typography>
                          <List dense disablePadding>
                            {diff.recomposed.map((item) => (
                              <ListItem key={item.entityId} disableGutters>
                                <ListItemText
                                  primary={item.name || item.entityId}
                                  secondary={`${item.entityId}: ${kindLabel(item.beforeKind)} (${item.beforeSubEntityIds.length}) → ${kindLabel(item.afterKind)} (${item.afterSubEntityIds.length})`}
                                />
                              </ListItem>
                            ))}
                          </List>
                        </Box>
                      )}
                    </Stack>
                  </Collapse>
                </Box>
              )}
            </>
          )}
        </Stack>
      </CardContent>
    </Card>
  );
}
