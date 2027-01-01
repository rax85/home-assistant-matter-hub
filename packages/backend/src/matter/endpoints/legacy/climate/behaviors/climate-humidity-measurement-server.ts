import type {
  ClimateDeviceAttributes,
  HomeAssistantEntityState,
} from "@home-assistant-matter-hub/common";
import { EntityStateProvider } from "../../../../../services/bridges/entity-state-provider.js";
import { numericState } from "../../../../../utils/numeric-state.js";
import { HomeAssistantEntityBehavior } from "../../../../behaviors/home-assistant-entity-behavior.js";
import {
  type HumidityMeasurementConfig,
  HumidityMeasurementServer,
} from "../../../../behaviors/humidity-measurement-server.js";

const humidityConfig: HumidityMeasurementConfig = {
  getValue(entity: HomeAssistantEntityState, agent) {
    const attributes = entity.attributes as ClimateDeviceAttributes;
    const humidityEntity = agent.get(HomeAssistantEntityBehavior).state.mapping
      ?.humidityEntity;
    if (humidityEntity) {
      const fromCompanion = agent.env
        .maybeGet(EntityStateProvider)
        ?.getNumericState(humidityEntity);
      if (fromCompanion != null) {
        return fromCompanion;
      }
    }
    return numericState(attributes.current_humidity);
  },
};

export const ClimateHumidityMeasurementServer =
  HumidityMeasurementServer(humidityConfig);
