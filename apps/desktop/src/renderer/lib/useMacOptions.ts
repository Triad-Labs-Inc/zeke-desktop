import type { MacOptionsViewEncoded } from "@zeke/shared";
import { useEffect } from "react";
import { type MainProcessView, useMainProcessView } from "./useMainProcessView.ts";

export type MacOptionsController = MainProcessView<MacOptionsViewEncoded>;

const getMacOptions = () => window.zeke.getMacOptions();
const onMacOptionsChanged = (listener: (view: MacOptionsViewEncoded) => void) =>
  window.zeke.onMacOptionsChanged(listener);

/**
 * "On this Mac", from the main process (see `useMainProcessView`). The
 * login item can also change in System Settings, which tells Zeke
 * nothing, so the view is asked for again whenever the window gets focus.
 */
export function useMacOptions(): MacOptionsController {
  const macOptions = useMainProcessView("Mac options", getMacOptions, onMacOptionsChanged);
  const { act } = macOptions;
  useEffect(() => {
    const askAgain = () => void act(getMacOptions);
    window.addEventListener("focus", askAgain);
    return () => window.removeEventListener("focus", askAgain);
  }, [act]);
  return macOptions;
}
