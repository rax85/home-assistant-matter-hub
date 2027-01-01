import {
  type HomeAssistantEntityInformation,
  type HomeAssistantEntityState,
  type SensorDeviceAttributes,
  SensorDeviceClass,
} from "@home-assistant-matter-hub/common";
import type { Agent, ClusterBehavior, EndpointType } from "@matter/main";
import {
  AirQualityServer,
  CarbonDioxideConcentrationMeasurementServer,
  CarbonMonoxideConcentrationMeasurementServer,
  FormaldehydeConcentrationMeasurementServer,
  NitrogenDioxideConcentrationMeasurementServer,
  OzoneConcentrationMeasurementServer,
  Pm1ConcentrationMeasurementServer,
  Pm10ConcentrationMeasurementServer,
  Pm25ConcentrationMeasurementServer,
  RadonConcentrationMeasurementServer,
  TotalVolatileOrganicCompoundsConcentrationMeasurementServer,
} from "@matter/main/behaviors";
import { AirQuality, ConcentrationMeasurement } from "@matter/main/clusters";
import { AirQualitySensorDevice } from "@matter/main/devices";
import { EntityStateProvider } from "../../../../../services/bridges/entity-state-provider.js";
import { HomeAssistantConfig } from "../../../../../services/home-assistant/home-assistant-config.js";
import { applyPatchState } from "../../../../../utils/apply-patch-state.js";
import { Temperature } from "../../../../../utils/converters/temperature.js";
import { numericState } from "../../../../../utils/numeric-state.js";
import { BasicInformationServer } from "../../../../behaviors/basic-information-server.js";
import { HomeAssistantEntityBehavior } from "../../../../behaviors/home-assistant-entity-behavior.js";
import {
  type HumidityMeasurementConfig,
  HumidityMeasurementServer,
} from "../../../../behaviors/humidity-measurement-server.js";
import { IdentifyServer } from "../../../../behaviors/identify-server.js";
import {
  type TemperatureMeasurementConfig,
  TemperatureMeasurementServer,
} from "../../../../behaviors/temperature-measurement-server.js";

export interface AirQualityCompanions {
  aqiEntityId?: string;
  pm1EntityId?: string;
  pm25EntityId?: string;
  pm10EntityId?: string;
  co2EntityId?: string;
  tvocEntityId?: string;
  coEntityId?: string;
  no2EntityId?: string;
  ozoneEntityId?: string;
  formaldehydeEntityId?: string;
  radonEntityId?: string;
  temperatureEntityId?: string;
  humidityEntityId?: string;
}

const AIR_QUALITY_RANK_SLOTS: ReadonlyArray<
  [keyof AirQualityCompanions, SensorDeviceClass]
> = [
  ["pm1EntityId", SensorDeviceClass.pm1],
  ["pm25EntityId", SensorDeviceClass.pm25],
  ["pm10EntityId", SensorDeviceClass.pm10],
  ["co2EntityId", SensorDeviceClass.carbon_dioxide],
  ["tvocEntityId", SensorDeviceClass.volatile_organic_compounds],
  ["coEntityId", SensorDeviceClass.carbon_monoxide],
  ["no2EntityId", SensorDeviceClass.nitrogen_dioxide],
  ["ozoneEntityId", SensorDeviceClass.ozone],
  ["formaldehydeEntityId", SensorDeviceClass.formaldehyde],
  ["radonEntityId", SensorDeviceClass.radon],
];

function byThresholds(
  value: number,
  t: readonly [number, number, number, number, number],
): AirQuality.AirQualityEnum {
  if (value <= t[0]) return AirQuality.AirQualityEnum.Good;
  if (value <= t[1]) return AirQuality.AirQualityEnum.Fair;
  if (value <= t[2]) return AirQuality.AirQualityEnum.Moderate;
  if (value <= t[3]) return AirQuality.AirQualityEnum.Poor;
  if (value <= t[4]) return AirQuality.AirQualityEnum.VeryPoor;
  return AirQuality.AirQualityEnum.ExtremelyPoor;
}

export function airQualityFromSensorState(
  state: HomeAssistantEntityState | undefined,
  fallbackClass?: SensorDeviceClass,
): AirQuality.AirQualityEnum {
  if (!state) return AirQuality.AirQualityEnum.Unknown;
  const value = numericState(state.state);
  if (value == null) return AirQuality.AirQualityEnum.Unknown;
  const attrs = state.attributes as SensorDeviceAttributes | undefined;
  const deviceClass = attrs?.device_class ?? fallbackClass;

  switch (deviceClass) {
    case SensorDeviceClass.aqi:
      return byThresholds(value, [50, 100, 150, 200, 300]);
    case SensorDeviceClass.pm1:
      return byThresholds(value, [10, 25, 50, 100, 200]);
    case SensorDeviceClass.pm25:
      return byThresholds(value, [12, 35, 55, 150, 250]);
    case SensorDeviceClass.pm10:
      return byThresholds(value, [54, 154, 254, 354, 424]);
    case SensorDeviceClass.carbon_dioxide:
      return byThresholds(value, [800, 1000, 1400, 2000, 5000]);
    case SensorDeviceClass.volatile_organic_compounds:
      return byThresholds(value, [300, 1000, 3000, 10000, 25000]);
    case SensorDeviceClass.volatile_organic_compounds_parts:
      return byThresholds(value, [100, 200, 300, 400, 500]);
    case SensorDeviceClass.carbon_monoxide:
      return byThresholds(value, [9, 25, 50, 100, 200]);
    case SensorDeviceClass.nitrogen_dioxide:
      return byThresholds(value, [25, 50, 100, 200, 400]);
    case SensorDeviceClass.ozone:
      return byThresholds(value, [60, 100, 140, 180, 240]);
    case SensorDeviceClass.formaldehyde:
      return byThresholds(value, [30, 60, 100, 200, 500]);
    case SensorDeviceClass.radon:
      return byThresholds(value, [50, 100, 200, 300, 600]);
    default:
      return AirQuality.AirQualityEnum.Unknown;
  }
}

function resolveTargetState(
  agent: Agent,
  homeAssistant: HomeAssistantEntityBehavior,
  targetEntityId: string,
): HomeAssistantEntityState | undefined {
  if (homeAssistant.entityId === targetEntityId) {
    return homeAssistant.entity.state;
  }
  return agent.env.maybeGet(EntityStateProvider)?.getState(targetEntityId);
}

const UnifiedAirQualityServerBase = AirQualityServer.with(
  AirQuality.Feature.Fair,
  AirQuality.Feature.Moderate,
  AirQuality.Feature.VeryPoor,
  AirQuality.Feature.ExtremelyPoor,
);

function createUnifiedAirQualityServer(companions: AirQualityCompanions) {
  return class UnifiedAirQualityServerImpl extends UnifiedAirQualityServerBase {
    override async initialize() {
      if (this.state.airQuality === undefined) {
        this.state.airQuality = AirQuality.AirQualityEnum.Unknown;
      }

      await super.initialize();
      const homeAssistant = await this.agent.load(HomeAssistantEntityBehavior);
      this.update(homeAssistant.entity);
      this.reactTo(homeAssistant.onChange, this.update, {
        offline: true,
        lock: true,
      });
    }

    private update(_entity: HomeAssistantEntityInformation) {
      const homeAssistant = this.agent.get(HomeAssistantEntityBehavior);
      let airQuality = AirQuality.AirQualityEnum.Unknown;

      if (companions.aqiEntityId) {
        const aqiState = resolveTargetState(
          this.agent,
          homeAssistant,
          companions.aqiEntityId,
        );
        airQuality = airQualityFromSensorState(aqiState, SensorDeviceClass.aqi);
      }

      if (airQuality === AirQuality.AirQualityEnum.Unknown) {
        let worst: AirQuality.AirQualityEnum =
          AirQuality.AirQualityEnum.Unknown;
        for (const [slotKey, fallbackClass] of AIR_QUALITY_RANK_SLOTS) {
          const targetId = companions[slotKey];
          if (!targetId) continue;
          const targetState = resolveTargetState(
            this.agent,
            homeAssistant,
            targetId,
          );
          const quality = airQualityFromSensorState(targetState, fallbackClass);
          if (quality > worst) {
            worst = quality;
          }
        }
        airQuality = worst;
      }

      applyPatchState(this.state, { airQuality });
    }
  };
}

// Concentration server factory shared by all 10 Matter concentration clusters.
// Uses only NumericMeasurement (combining with LevelIndication causes
// "Behaviors have errors" in matter.js).
type ConcentrationBaseType = ClusterBehavior.Type;

function createConcentrationServer(
  BaseServer: ConcentrationBaseType,
  targetEntityId: string,
  defaultUnit: ConcentrationMeasurement.MeasurementUnit,
  resolveUnit?: (
    state: HomeAssistantEntityState,
  ) => ConcentrationMeasurement.MeasurementUnit,
): ClusterBehavior.Type {
  const FeaturedBase = (
    BaseServer as unknown as typeof Pm25ConcentrationMeasurementServer
  ).with(ConcentrationMeasurement.Feature.NumericMeasurement);
  class TargetedConcentrationMeasurementServer extends FeaturedBase {
    override async initialize() {
      if (this.state.measuredValue === undefined) {
        this.state.measuredValue = null;
      }
      if (this.state.minMeasuredValue === undefined) {
        this.state.minMeasuredValue = null;
      }
      if (this.state.maxMeasuredValue === undefined) {
        this.state.maxMeasuredValue = null;
      }
      if (this.state.uncertainty === undefined) {
        this.state.uncertainty = 0;
      }
      if (this.state.measurementUnit === undefined) {
        this.state.measurementUnit = defaultUnit;
      }
      if (this.state.measurementMedium === undefined) {
        this.state.measurementMedium =
          ConcentrationMeasurement.MeasurementMedium.Air;
      }

      await super.initialize();
      const homeAssistant = await this.agent.load(HomeAssistantEntityBehavior);
      this.update(homeAssistant.entity);
      this.reactTo(homeAssistant.onChange, this.update, {
        offline: true,
        lock: true,
      });
    }

    private update(_entity: HomeAssistantEntityInformation) {
      const homeAssistant = this.agent.get(HomeAssistantEntityBehavior);
      const targetState = resolveTargetState(
        this.agent,
        homeAssistant,
        targetEntityId,
      );
      if (!targetState) {
        applyPatchState(this.state, { measuredValue: null });
        return;
      }
      const measuredValue = numericState(targetState.state);
      if (resolveUnit) {
        applyPatchState(this.state, {
          measuredValue,
          measurementUnit: resolveUnit(targetState),
        });
      } else {
        applyPatchState(this.state, { measuredValue });
      }
    }
  }
  return TargetedConcentrationMeasurementServer as unknown as ClusterBehavior.Type;
}

function createTemperatureServer(targetEntityId: string): ClusterBehavior.Type {
  const config: TemperatureMeasurementConfig = {
    getValue(_entity, agent) {
      const homeAssistant = agent.get(HomeAssistantEntityBehavior);
      const targetState = resolveTargetState(
        agent,
        homeAssistant,
        targetEntityId,
      );
      if (!targetState) return undefined;
      const temperature = numericState(targetState.state);
      if (temperature == null) return undefined;
      const fallbackUnit =
        agent.env.get(HomeAssistantConfig).unitSystem.temperature;
      const attrs = targetState.attributes as
        | SensorDeviceAttributes
        | undefined;
      return Temperature.withUnit(
        temperature,
        attrs?.unit_of_measurement ?? fallbackUnit,
      );
    },
  };
  return TemperatureMeasurementServer(config);
}

function createHumidityServer(targetEntityId: string): ClusterBehavior.Type {
  const config: HumidityMeasurementConfig = {
    getValue(_entity, agent) {
      const homeAssistant = agent.get(HomeAssistantEntityBehavior);
      const targetState = resolveTargetState(
        agent,
        homeAssistant,
        targetEntityId,
      );
      if (!targetState) return null;
      return numericState(targetState.state);
    },
  };
  return HumidityMeasurementServer(config);
}

function resolveTvocUnit(
  state: HomeAssistantEntityState,
): ConcentrationMeasurement.MeasurementUnit {
  const attrs = state.attributes as SensorDeviceAttributes | undefined;
  return attrs?.device_class ===
    SensorDeviceClass.volatile_organic_compounds_parts
    ? ConcentrationMeasurement.MeasurementUnit.Ppb
    : ConcentrationMeasurement.MeasurementUnit.Ugm3;
}

export function listAirQualityCompanionEntityIds(
  companions: AirQualityCompanions,
  excludeEntityId?: string,
): string[] {
  const ids = new Set<string>();
  const values = [
    companions.aqiEntityId,
    companions.pm1EntityId,
    companions.pm25EntityId,
    companions.pm10EntityId,
    companions.co2EntityId,
    companions.tvocEntityId,
    companions.coEntityId,
    companions.no2EntityId,
    companions.ozoneEntityId,
    companions.formaldehydeEntityId,
    companions.radonEntityId,
    companions.temperatureEntityId,
    companions.humidityEntityId,
  ];
  for (const id of values) {
    if (id && id !== excludeEntityId) {
      ids.add(id);
    }
  }
  return [...ids].sort();
}

/**
 * Matter AirQualitySensor (0x002C) allows stacking AirQuality,
 * TemperatureMeasurement, RelativeHumidityMeasurement, and all 10
 * concentration measurement clusters on a single endpoint.
 */
export function createUnifiedAirQualitySensorType(
  homeAssistantEntity: HomeAssistantEntityBehavior.State,
  companions: AirQualityCompanions,
): EndpointType {
  const clusters: ClusterBehavior.Type[] = [
    createUnifiedAirQualityServer(companions),
  ];

  if (companions.pm1EntityId) {
    clusters.push(
      createConcentrationServer(
        Pm1ConcentrationMeasurementServer,
        companions.pm1EntityId,
        ConcentrationMeasurement.MeasurementUnit.Ugm3,
      ),
    );
  }
  if (companions.pm25EntityId) {
    clusters.push(
      createConcentrationServer(
        Pm25ConcentrationMeasurementServer,
        companions.pm25EntityId,
        ConcentrationMeasurement.MeasurementUnit.Ugm3,
      ),
    );
  }
  if (companions.pm10EntityId) {
    clusters.push(
      createConcentrationServer(
        Pm10ConcentrationMeasurementServer,
        companions.pm10EntityId,
        ConcentrationMeasurement.MeasurementUnit.Ugm3,
      ),
    );
  }
  if (companions.co2EntityId) {
    clusters.push(
      createConcentrationServer(
        CarbonDioxideConcentrationMeasurementServer,
        companions.co2EntityId,
        ConcentrationMeasurement.MeasurementUnit.Ppm,
      ),
    );
  }
  if (companions.tvocEntityId) {
    clusters.push(
      createConcentrationServer(
        TotalVolatileOrganicCompoundsConcentrationMeasurementServer,
        companions.tvocEntityId,
        ConcentrationMeasurement.MeasurementUnit.Ugm3,
        resolveTvocUnit,
      ),
    );
  }
  if (companions.coEntityId) {
    clusters.push(
      createConcentrationServer(
        CarbonMonoxideConcentrationMeasurementServer,
        companions.coEntityId,
        ConcentrationMeasurement.MeasurementUnit.Ppm,
      ),
    );
  }
  if (companions.no2EntityId) {
    clusters.push(
      createConcentrationServer(
        NitrogenDioxideConcentrationMeasurementServer,
        companions.no2EntityId,
        ConcentrationMeasurement.MeasurementUnit.Ugm3,
      ),
    );
  }
  if (companions.ozoneEntityId) {
    clusters.push(
      createConcentrationServer(
        OzoneConcentrationMeasurementServer,
        companions.ozoneEntityId,
        ConcentrationMeasurement.MeasurementUnit.Ugm3,
      ),
    );
  }
  if (companions.formaldehydeEntityId) {
    clusters.push(
      createConcentrationServer(
        FormaldehydeConcentrationMeasurementServer,
        companions.formaldehydeEntityId,
        ConcentrationMeasurement.MeasurementUnit.Ugm3,
      ),
    );
  }
  if (companions.radonEntityId) {
    clusters.push(
      createConcentrationServer(
        RadonConcentrationMeasurementServer,
        companions.radonEntityId,
        ConcentrationMeasurement.MeasurementUnit.Bqm3,
      ),
    );
  }
  if (companions.temperatureEntityId) {
    clusters.push(createTemperatureServer(companions.temperatureEntityId));
  }
  if (companions.humidityEntityId) {
    clusters.push(createHumidityServer(companions.humidityEntityId));
  }

  return AirQualitySensorDevice.with(
    BasicInformationServer,
    IdentifyServer,
    HomeAssistantEntityBehavior,
    ...clusters,
  ).set({ homeAssistantEntity });
}
