import { Platform } from "react-native";
import { fontFamilies } from "./tokens.ts";

/**
 * Platform-resolved font families. Kept separate from `tokens.ts` because
 * `app.config.ts` imports `tokens.ts` in Node during Expo config evaluation,
 * where `react-native` cannot be imported.
 */
export const platformFontFamilies = {
  sans: fontFamilies.sans,
  display: fontFamilies.display,
  mono: Platform.select({ ios: fontFamilies.mono, default: "monospace" }),
} as const;
