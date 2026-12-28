import type { AppearanceViewEncoded, ThemeChoice } from "@zeke/shared";
import { type MainProcessView, useMainProcessView } from "./useMainProcessView.ts";

export type AppearanceController = MainProcessView<AppearanceViewEncoded>;

/** What each theme choice is called, in Settings › Appearance and the account menu. */
export const themeLabels: Record<ThemeChoice, string> = {
  system: "System",
  light: "Light",
  dark: "Dark",
};

const getAppearance = () => window.zeke.getAppearance();
const onAppearanceChanged = (listener: (view: AppearanceViewEncoded) => void) =>
  window.zeke.onAppearanceChanged(listener);

/** The theme and the font chosen on this computer, from the main process (see `useMainProcessView`). */
export function useAppearance(): AppearanceController {
  return useMainProcessView("appearance", getAppearance, onAppearanceChanged);
}
