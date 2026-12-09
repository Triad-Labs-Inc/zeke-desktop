import { AppState } from "react-native";
import type { AppActivity, AppActivityState } from "../lib/liveRoom.ts";

/** iOS's `unknown` and `extension` states are treated as on screen; they pass quickly. */
const stateOf = (state: string | null | undefined): AppActivityState =>
  state === "background" ? "background" : state === "inactive" ? "inactive" : "active";

export const reactNativeAppActivity: AppActivity = {
  current: () => stateOf(AppState.currentState),
  subscribe: (listener) => {
    const subscription = AppState.addEventListener("change", (state) => listener(stateOf(state)));
    return () => subscription.remove();
  },
};
