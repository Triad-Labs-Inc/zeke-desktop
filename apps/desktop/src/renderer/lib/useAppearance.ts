import type { AppearanceViewEncoded } from "@zeke/shared";
import { type MainProcessView, useMainProcessView } from "./useMainProcessView.ts";

export type AppearanceController = MainProcessView<AppearanceViewEncoded>;

const getAppearance = () => window.zeke.getAppearance();
const onAppearanceChanged = (listener: (view: AppearanceViewEncoded) => void) =>
  window.zeke.onAppearanceChanged(listener);

/** The theme chosen on this computer, from the main process (see `useMainProcessView`). */
export function useAppearance(): AppearanceController {
  return useMainProcessView("appearance", getAppearance, onAppearanceChanged);
}
