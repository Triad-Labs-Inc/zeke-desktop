import type { TelemetryViewEncoded } from "@zeke/shared";
import { type MainProcessView, useMainProcessView } from "./useMainProcessView.ts";

export type TelemetryController = MainProcessView<TelemetryViewEncoded>;

const getTelemetry = () => window.zeke.getTelemetry();
const onTelemetryChanged = (listener: (view: TelemetryViewEncoded) => void) =>
  window.zeke.onTelemetryChanged(listener);

/** Settings › General's diagnostics switch, from the main process (see `useMainProcessView`). */
export function useTelemetry(): TelemetryController {
  return useMainProcessView("diagnostics setting", getTelemetry, onTelemetryChanged);
}
