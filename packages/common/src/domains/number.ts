export interface NumberDeviceAttributes {
  min?: number;
  max?: number;
  step?: number;
  mode?: "auto" | "box" | "slider";
  unit_of_measurement?: string;
}
