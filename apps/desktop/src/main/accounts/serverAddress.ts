// From the shared files that import nothing, so that plain Node can read
// the production address (`scripts/packaged-app-check.mjs`).
import type { DesktopBuild } from "@zeke/shared/desktopSignIn";
import { localServerOrigin, serverOriginProblem } from "@zeke/shared/serverOrigins";
import { createHash } from "node:crypto";

/**
 * The one place that decides which Zeke server the app talks to. It is
 * never taken from the window, from a link or from pasted text.
 *
 * - A development run (`pnpm --filter @zeke/desktop dev` or `start`) uses
 *   the local Worker from `pnpm alchemy dev`. It must be `localhost`, not
 *   `127.0.0.1`: `http://localhost:1337` is the address registered with
 *   Google, and the browser keeps the sign-in cookies per host name.
 * - A development run started with {@link serverAddressSetting} uses that
 *   address instead, such as a Cloudflare Tunnel's, to test with two
 *   computers (see `docs/operations/two-computer-test.md`). It must pass
 *   the same rule as the server's `ZEKE_PUBLIC_URL` (`serverOrigins.ts`).
 *   A value that does not is not replaced by `localhost`: the app then
 *   talks to no server and says why, so nobody signs in to a server they
 *   did not mean.
 * - An installed build talks to production, {@link installedServerAddress},
 *   and to nothing else: it ignores the setting and every other outside
 *   input, so a packaged app cannot be pointed at another server, by
 *   accident or on purpose. Test another server with a development run.
 *
 * It also decides where the run keeps its saved sign-ins and remembered
 * selection ({@link ServerChoice.storageFolder}), so a session token is
 * only ever sent to the server that issued it: every saved token is
 * checked against this run's server at start-up, and another server would
 * answer 401, which drops the account.
 */
export const installedServerAddress = "https://work.zeke.so";

/** The environment variable that points a development run at another server. */
export const serverAddressSetting = "ZEKE_SERVER_URL";

/** Which server this run talks to. */
export interface ServerChoice {
  /** The server's origin, or `undefined` when the app talks to none. */
  readonly address: string | undefined;
  /**
   * Why there is no server, as a sentence for people, when the setting was
   * given but is not valid; `undefined` otherwise.
   */
  readonly problem: string | undefined;
  /**
   * Where this run keeps `accounts.json`, `workspace-selection.json` and
   * `channel-selection.json`, relative to the app's user-data folder. The
   * build's own server keeps them in that folder itself (`""`), where they
   * always were. Any other server gets `servers/<hash>`, its own folder:
   * see {@link storageFolderFor}. A run with no server keeps the build's
   * own folder; it sends no token anywhere, so nothing there can be
   * dropped.
   */
  readonly storageFolder: string;
}

/** The server a build talks to when nothing else is set. */
const defaultServerAddress = (build: DesktopBuild) =>
  build === "installed" ? installedServerAddress : localServerOrigin;

/**
 * The storage folder for a server other than the build's own. An origin
 * holds `:` and `/`, which file systems refuse or read as folders, so the
 * folder is named by the first 16 hex digits of the origin's SHA-256: safe
 * on every file system, the same on every run, and different for every
 * origin in practice (64 bits).
 */
export const storageFolderFor = (origin: string) =>
  `servers/${createHash("sha256").update(origin).digest("hex").slice(0, 16)}`;

/** The choice for `address`, with its storage folder. */
const choose = (build: DesktopBuild, address: string): ServerChoice => ({
  address,
  problem: undefined,
  storageFolder: address === defaultServerAddress(build) ? "" : storageFolderFor(address),
});

/**
 * The server for this build, from the environment the app started with.
 * An empty setting counts as not set, as shells use it to unset a value.
 */
export const serverAddressFor = (
  build: DesktopBuild,
  environment: Readonly<Record<string, string | undefined>>,
): ServerChoice => {
  if (build === "installed") {
    return choose(build, installedServerAddress);
  }
  const setting = environment[serverAddressSetting];
  if (setting === undefined || setting === "") {
    return choose(build, localServerOrigin);
  }
  const problem = serverOriginProblem(serverAddressSetting, setting);
  if (problem !== undefined) {
    return {
      address: undefined,
      problem: `${problem} Zeke is not talking to any server. Quit, fix ${serverAddressSetting}, and start Zeke again.`,
      storageFolder: "",
    };
  }
  return choose(build, setting);
};
