import type { DesktopBuild } from "@zeke/shared";

/**
 * The one place that decides which Zeke server the app talks to. It is
 * never taken from the window or from a link.
 *
 * - A development run (`pnpm --filter @zeke/desktop dev` or `start`) uses
 *   the local Worker from `pnpm alchemy dev`. It must be `localhost`, not
 *   `127.0.0.1`: `http://localhost:1337` is the address registered with
 *   Google, and the browser keeps the sign-in cookies per host name.
 * - An installed build has no server before launch: no deployed stage has
 *   a database until issue #10. Set its address here then; until that,
 *   the app says it has no server to sign in to.
 */
const developmentServerAddress = "http://localhost:1337";

const installedServerAddress: string | undefined = undefined;

/** The server's origin for this build, or `undefined` when there is none. */
export const serverAddressFor = (build: DesktopBuild): string | undefined =>
  build === "development" ? developmentServerAddress : installedServerAddress;
