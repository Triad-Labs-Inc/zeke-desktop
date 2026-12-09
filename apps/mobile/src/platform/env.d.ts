// Expo's Babel preset writes `process.env.EXPO_PUBLIC_*` into the bundle
// when it is built; nothing else of `process` exists on the phone.
declare const process: {
  readonly env: {
    readonly EXPO_PUBLIC_ZEKE_SERVER_URL?: string;
  };
};
