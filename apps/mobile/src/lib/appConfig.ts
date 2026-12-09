import { mobileLinkScheme, type MobileBuild } from "@zeke/shared/desktopSignIn";
import {
  localServerOrigin,
  productionServerOrigin,
  serverOriginProblem,
} from "@zeke/shared/serverOrigins";

export interface AppConfig {
  readonly build: MobileBuild;
  /** The link scheme this build claims. */
  readonly scheme: string;
  /** The server this build talks to. */
  readonly serverOrigin: string;
  /** Why `serverUrl` was not used, for a development build's banner. */
  readonly serverProblem?: string;
}

/**
 * The build, from the scheme `app.config.ts` gave it, and its server. An
 * installed build always talks to the production server. A development
 * build talks to `serverUrl` when it is a valid origin (a local Worker or a
 * tunnel); if `serverUrl` is malformed, it falls back to `localServerOrigin`
 * rather than silently hitting production and surfaces `serverProblem`.
 */
export const resolveAppConfig = (input: {
  readonly scheme: string | ReadonlyArray<string>;
  readonly serverUrl: string | undefined;
}): AppConfig => {
  const scheme = typeof input.scheme === "string" ? input.scheme : input.scheme[0];
  const build: MobileBuild = scheme === mobileLinkScheme.development ? "development" : "installed";
  const base = { build, scheme: mobileLinkScheme[build] };
  if (build === "installed" || input.serverUrl === undefined || input.serverUrl === "") {
    return { ...base, serverOrigin: productionServerOrigin };
  }
  const problem = serverOriginProblem("EXPO_PUBLIC_ZEKE_SERVER_URL", input.serverUrl);
  return problem === undefined
    ? { ...base, serverOrigin: input.serverUrl }
    : { ...base, serverOrigin: localServerOrigin, serverProblem: problem };
};
