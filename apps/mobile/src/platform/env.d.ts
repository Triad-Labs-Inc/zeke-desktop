// Expo's Babel preset writes `process.env.EXPO_PUBLIC_*` into the bundle
// when it is built; nothing else of `process` exists on the phone.
declare const process: {
  readonly env: {
    readonly EXPO_PUBLIC_ZEKE_SERVER_URL?: string;
    readonly EXPO_PUBLIC_POSTHOG_TOKEN?: string;
    readonly EXPO_PUBLIC_POSTHOG_INGEST_URL?: string;
  };
};
