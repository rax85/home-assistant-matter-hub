import type {
  HomeAssistantEntityInformation,
  HomeAssistantEntityState,
  NumberDeviceAttributes,
} from "@home-assistant-matter-hub/common";
import { type Duration, Logger } from "@matter/general";
import type { Endpoint, EndpointType } from "@matter/main";
import {
  GroupsServer,
  OnOffServer,
  ScenesManagementServer,
} from "@matter/main/behaviors";
import { LevelControl } from "@matter/main/clusters/level-control";
import {
  DimmableLightDevice,
  DimmablePlugInUnitDevice,
} from "@matter/main/devices";
import { applyPatchState } from "../../../../utils/apply-patch-state.js";
import { numericState } from "../../../../utils/numeric-state.js";
import { BasicInformationServer } from "../../../behaviors/basic-information-server.js";
import { DefaultTransitionLevelControlServer } from "../../../behaviors/default-transition-level-control-server.js";
import { HomeAssistantEntityBehavior } from "../../../behaviors/home-assistant-entity-behavior.js";
import { IdentifyServer } from "../../../behaviors/identify-server.js";
import {
  shouldSuppressAlexaReset,
  shouldSuppressPostOffMoveToLevel,
} from "../../../behaviors/level-control-server.js";
import {
  LightingOnOffServer,
  PlugOnOffServer,
  setOptimisticOnOff,
} from "../../../behaviors/on-off-server.js";

const logger = Logger.get("NumberDevice");

const MIN_MATTER_LEVEL = 1;
const MAX_MATTER_LEVEL = 0xfe; // 254
const OPTIMISTIC_TIMEOUT_MS = 3000;
const OPTIMISTIC_TOLERANCE = 5;

const lastNonMinValues = new WeakMap<Endpoint, number>();
const optimisticLevels = new WeakMap<
  Endpoint,
  { expectedLevel: number; timestamp: number }
>();

export interface NumberBounds {
  min: number;
  max: number;
  step: number;
}

export function extractNumberBounds(
  attributes: NumberDeviceAttributes | undefined,
): NumberBounds {
  const min =
    typeof attributes?.min === "number" && Number.isFinite(attributes.min)
      ? attributes.min
      : 0;
  const max =
    typeof attributes?.max === "number" && Number.isFinite(attributes.max)
      ? attributes.max
      : 100;
  const step =
    typeof attributes?.step === "number" &&
    Number.isFinite(attributes.step) &&
    attributes.step > 0
      ? attributes.step
      : 1;
  return { min, max, step };
}

function decimalPlaces(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const text = String(value).toLowerCase();
  const expIdx = text.indexOf("e-");
  if (expIdx !== -1) {
    const exp = Number.parseInt(text.slice(expIdx + 2), 10);
    const mantissa = text.slice(0, expIdx);
    const dot = mantissa.indexOf(".");
    const frac = dot === -1 ? 0 : mantissa.length - dot - 1;
    return Math.min(10, exp + frac);
  }
  const dot = text.indexOf(".");
  return dot === -1 ? 0 : Math.min(10, text.length - dot - 1);
}

export function numberValueToPercent(
  value: number,
  min: number,
  max: number,
): number {
  const span = max - min;
  if (!(span > 0)) return 0;
  return Math.max(0, Math.min(1, (value - min) / span));
}

export function percentToNumberValue(
  percent: number,
  min: number,
  max: number,
  step: number,
): number {
  const span = max - min;
  if (!(span > 0)) return min;
  const clampedPct = Math.max(0, Math.min(1, percent));
  const raw = min + clampedPct * span;
  const safeStep = step > 0 && Number.isFinite(step) ? step : 1;
  const snapped = min + Math.round((raw - min) / safeStep) * safeStep;
  const precision = Math.max(decimalPlaces(safeStep), decimalPlaces(min));
  const factor = 10 ** precision;
  const rounded = Math.round(snapped * factor) / factor;
  const clamped = Math.max(min, Math.min(max, rounded));
  // Normalize -0 to 0
  return clamped === 0 ? 0 : clamped;
}

export function matterLevelToPercent(level: number): number {
  if (level <= MIN_MATTER_LEVEL) return 0;
  if (level >= MAX_MATTER_LEVEL) return 1;
  return level / MAX_MATTER_LEVEL;
}

export function percentToMatterLevel(percent: number): number {
  if (percent <= 0) return MIN_MATTER_LEVEL;
  return Math.min(
    MAX_MATTER_LEVEL,
    Math.max(MIN_MATTER_LEVEL, Math.round(percent * MAX_MATTER_LEVEL)),
  );
}

function setValueAction(entityId: string, value: number) {
  const domain = entityId.startsWith("input_number.")
    ? "input_number"
    : "number";
  return {
    action: `${domain}.set_value`,
    data: { value },
  };
}

function createNumberOnOffConfig() {
  return {
    isOn(state: HomeAssistantEntityState) {
      const raw = numericState(state.state);
      if (raw == null) return false;
      const { min } = extractNumberBounds(
        state.attributes as NumberDeviceAttributes,
      );
      return raw > min;
    },
    turnOn(_value: undefined, agent: { get: Function; endpoint: Endpoint }) {
      const homeAssistant = agent.get(
        HomeAssistantEntityBehavior,
      ) as HomeAssistantEntityBehavior;
      const state = homeAssistant.entity.state;
      const { min, max, step } = extractNumberBounds(
        state.attributes as NumberDeviceAttributes,
      );
      if (!(max > min)) {
        return undefined;
      }
      const raw = numericState(state.state);
      // Already above min: keep current value so a controller sending on()
      // ahead of moveToLevel does not jump to 100% first.
      if (raw != null && raw > min) {
        return undefined;
      }
      const remembered = lastNonMinValues.get(agent.endpoint);
      const target =
        remembered != null && remembered > min && remembered <= max
          ? percentToNumberValue(
              numberValueToPercent(remembered, min, max),
              min,
              max,
              step,
            )
          : max;
      if (target > min) {
        lastNonMinValues.set(agent.endpoint, target);
      }
      return setValueAction(homeAssistant.entityId, target);
    },
    turnOff(_value: undefined, agent: { get: Function; endpoint: Endpoint }) {
      const homeAssistant = agent.get(
        HomeAssistantEntityBehavior,
      ) as HomeAssistantEntityBehavior;
      const state = homeAssistant.entity.state;
      const { min } = extractNumberBounds(
        state.attributes as NumberDeviceAttributes,
      );
      const raw = numericState(state.state);
      const optimistic = optimisticLevels.get(agent.endpoint);
      const optimisticFresh =
        optimistic != null &&
        Date.now() - optimistic.timestamp <= OPTIMISTIC_TIMEOUT_MS;
      if (raw != null && raw > min && !optimisticFresh) {
        lastNonMinValues.set(agent.endpoint, raw);
      }
      return setValueAction(homeAssistant.entityId, min);
    },
  };
}

const NumberPlugOnOffServer = PlugOnOffServer(createNumberOnOffConfig());
const NumberLightOnOffServer = LightingOnOffServer(createNumberOnOffConfig());

const NumberLevelControlBase = DefaultTransitionLevelControlServer.with(
  "OnOff",
  "Lighting",
);

class NumberLevelControlServerImpl extends NumberLevelControlBase {
  override async initialize() {
    if (this.state.currentLevel == null) {
      this.state.currentLevel = MIN_MATTER_LEVEL;
    }
    if (this.state.minLevel == null) {
      this.state.minLevel = MIN_MATTER_LEVEL;
    }
    if (this.state.maxLevel == null) {
      this.state.maxLevel = MAX_MATTER_LEVEL;
    }
    this.state.onLevel = null;

    await super.initialize();
    const homeAssistant = await this.agent.load(HomeAssistantEntityBehavior);
    this.update(homeAssistant.entity);
    this.reactTo(homeAssistant.onChange, this.update, { lock: true });
    this.reactTo(homeAssistant.events.actionFailed, this.dropOptimistic);
  }

  private dropOptimistic() {
    optimisticLevels.delete(this.endpoint);
  }

  private update(entity: HomeAssistantEntityInformation) {
    if (!entity.state || !entity.state.attributes) {
      return;
    }
    const { min, max } = extractNumberBounds(
      entity.state.attributes as NumberDeviceAttributes,
    );
    const raw = numericState(entity.state.state);

    let currentLevel =
      raw != null
        ? percentToMatterLevel(numberValueToPercent(raw, min, max))
        : null;

    const optimistic = optimisticLevels.get(this.endpoint);
    if (optimistic != null && currentLevel != null) {
      if (Date.now() - optimistic.timestamp > OPTIMISTIC_TIMEOUT_MS) {
        optimisticLevels.delete(this.endpoint);
      } else if (
        Math.abs(currentLevel - optimistic.expectedLevel) <=
        OPTIMISTIC_TOLERANCE
      ) {
        optimisticLevels.delete(this.endpoint);
      } else {
        currentLevel = null;
      }
    }

    // Only remember non-min values from accepted (non-stale) HA updates.
    if (currentLevel != null && raw != null && raw > min) {
      lastNonMinValues.set(this.endpoint, raw);
    }

    applyPatchState(this.state, {
      minLevel: MIN_MATTER_LEVEL,
      maxLevel: MAX_MATTER_LEVEL,
      ...(currentLevel != null ? { currentLevel } : {}),
    });
  }

  private dispatchTargetLevel(targetLevel: number) {
    const homeAssistant = this.agent.get(HomeAssistantEntityBehavior);
    const state = homeAssistant.entity.state;
    const { min, max, step } = extractNumberBounds(
      state.attributes as NumberDeviceAttributes,
    );
    const clampedLevel = Math.min(
      MAX_MATTER_LEVEL,
      Math.max(MIN_MATTER_LEVEL, Math.round(targetLevel)),
    );
    const targetValue = percentToNumberValue(
      matterLevelToPercent(clampedLevel),
      min,
      max,
      step,
    );
    const snappedLevel = percentToMatterLevel(
      numberValueToPercent(targetValue, min, max),
    );

    if (targetValue > min) {
      lastNonMinValues.set(this.endpoint, targetValue);
    }

    const raw = numericState(state.state);
    const pending = optimisticLevels.get(this.endpoint);
    const pendingFresh =
      pending != null &&
      Date.now() - pending.timestamp <= OPTIMISTIC_TIMEOUT_MS;
    if (raw != null && raw === targetValue && !pendingFresh) {
      this.state.currentLevel = snappedLevel;
      return;
    }

    this.state.currentLevel = snappedLevel;
    optimisticLevels.set(this.endpoint, {
      expectedLevel: snappedLevel,
      timestamp: Date.now(),
    });

    if (this.agent.has(OnOffServer)) {
      const wantOn = targetValue > min;
      const onOff = this.agent.get(OnOffServer);
      if (onOff.state.onOff !== wantOn) {
        applyPatchState(onOff.state, { onOff: wantOn });
        setOptimisticOnOff(homeAssistant.entityId, wantOn);
      }
    }

    logger.debug(
      `[${homeAssistant.entityId}] Setting level ${clampedLevel} (snapped ${snappedLevel}) -> value=${targetValue} (min=${min}, max=${max}, step=${step})`,
    );
    homeAssistant.callAction(
      setValueAction(homeAssistant.entityId, targetValue),
    );
  }

  override moveToLevelLogic(
    level: number,
    _transitionTime: Duration | null,
    _withOnOff = false,
  ) {
    const homeAssistant = this.agent.get(HomeAssistantEntityBehavior);
    const entityId = homeAssistant.entityId;
    const onOffIsFalse =
      this.agent.has(OnOffServer) &&
      this.agent.get(OnOffServer).state.onOff === false;

    // #434: Google "turn off the room" sends OnOff.off followed ~10ms later by
    // moveToLevelWithOnOff carrying the remembered level. Store the level on
    // Matter without sending set_value back to HA.
    const postOff = shouldSuppressPostOffMoveToLevel(
      entityId,
      homeAssistant.entity.state,
      onOffIsFalse,
    );
    if (postOff.suppress) {
      const remembered = Math.min(
        MAX_MATTER_LEVEL,
        Math.max(MIN_MATTER_LEVEL, Math.round(level)),
      );
      this.state.currentLevel = remembered;
      optimisticLevels.set(this.endpoint, {
        expectedLevel: remembered,
        timestamp: Date.now(),
      });
      logger.debug(
        `[${entityId}] Storing level ${remembered} without calling HA - moveToLevel arrived ${postOff.sinceTurnOff}ms after a Matter off (#434)`,
      );
      return;
    }

    // #142: opt-in Alexa workaround for on() + moveToLevel(254) reset pattern.
    const alexaReset = shouldSuppressAlexaReset(
      entityId,
      level,
      MAX_MATTER_LEVEL,
      this.context,
      this.env,
    );
    if (alexaReset.suppress) {
      logger.debug(
        `[${entityId}] Ignoring moveToLevel(${level}) - Alexa brightness reset detected (${alexaReset.timeSinceTurnOn}ms after turn-on)`,
      );
      return;
    }

    this.dispatchTargetLevel(level);
  }

  override stepLogic(
    stepMode: LevelControl.StepMode,
    stepSize: number,
    _transitionTime: Duration | null,
    _withOnOff = false,
  ) {
    const homeAssistant = this.agent.get(HomeAssistantEntityBehavior);
    const state = homeAssistant.entity.state;
    const { min, max } = extractNumberBounds(
      state.attributes as NumberDeviceAttributes,
    );
    const raw = numericState(state.state);
    if (raw == null) {
      return;
    }

    const now = Date.now();
    const optimistic = optimisticLevels.get(this.endpoint);
    const optimisticFresh =
      optimistic != null && now - optimistic.timestamp <= OPTIMISTIC_TIMEOUT_MS;
    const currentLevel =
      optimisticFresh && this.state.currentLevel != null
        ? this.state.currentLevel
        : percentToMatterLevel(numberValueToPercent(raw, min, max));

    const direction = stepMode === LevelControl.StepMode.Up ? 1 : -1;
    const targetLevel = Math.max(
      MIN_MATTER_LEVEL,
      Math.min(MAX_MATTER_LEVEL, currentLevel + stepSize * direction),
    );
    if (targetLevel === currentLevel) {
      return;
    }
    this.dispatchTargetLevel(targetLevel);
  }
}

const NumberLevelControlServer = NumberLevelControlServerImpl.set({
  options: { executeIfOff: true },
});

const NumberPlugInUnitType = DimmablePlugInUnitDevice.with(
  IdentifyServer,
  BasicInformationServer,
  HomeAssistantEntityBehavior,
  GroupsServer,
  ScenesManagementServer,
  NumberPlugOnOffServer,
  NumberLevelControlServer,
);

const NumberDimmableLightType = DimmableLightDevice.with(
  IdentifyServer,
  BasicInformationServer,
  HomeAssistantEntityBehavior,
  GroupsServer,
  ScenesManagementServer,
  NumberLightOnOffServer,
  NumberLevelControlServer,
);

export function NumberDevice(
  homeAssistantEntity: HomeAssistantEntityBehavior.State,
  variant: "dimmable_plugin_unit" | "dimmable_light" = "dimmable_plugin_unit",
): EndpointType {
  if (variant === "dimmable_light") {
    return NumberDimmableLightType.set({ homeAssistantEntity });
  }
  return NumberPlugInUnitType.set({ homeAssistantEntity });
}
