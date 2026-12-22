import Constants from "expo-constants";
import { mobileLinkScheme } from "@zeke/shared/desktopSignIn";
import { resolveAppConfig } from "../lib/appConfig.ts";

/**
 * This build's configuration. `EXPO_PUBLIC_*` values are written into the
 * bundle when it is built: only a development build reads
 * `EXPO_PUBLIC_ZEKE_SERVER_URL` and `EXPO_PUBLIC_POSTHOG_INGEST_URL`, and
 * without `EXPO_PUBLIC_POSTHOG_TOKEN` the app sends no analytics.
 */
const resolved = resolveAppConfig({
  scheme: Constants.expoConfig?.scheme ?? mobileLinkScheme.installed,
  serverUrl: process.env.EXPO_PUBLIC_ZEKE_SERVER_URL,
  postHogToken: process.env.EXPO_PUBLIC_POSTHOG_TOKEN,
  postHogIngestUrl: process.env.EXPO_PUBLIC_POSTHOG_INGEST_URL,
});

const version = Constants.expoConfig?.version;

export const appConfig = version === undefined ? resolved : { ...resolved, version };
