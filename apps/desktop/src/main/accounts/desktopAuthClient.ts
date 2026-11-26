import { electronClient } from "@better-auth/electron/client";
import {
  type DesktopBuild,
  desktopBuildQueryParameter,
  desktopLinkScheme,
  desktopSignInPath,
} from "@zeke/shared/desktopLinks";
import { type BetterAuthClientPlugin, createAuthClient } from "better-auth/client";

/**
 * FIRST-DAYS CHECK (check 9). The one module that wraps Better Auth's
 * Electron client. The app uses it for sign-in only:
 *
 * - `requestAuth()` makes a PKCE verifier and a state, keeps them in memory,
 *   and opens the system browser at the server's sign-in page with the
 *   matching challenge and state in the address.
 * - `authenticate({ token })` takes the code from the return link, sends it
 *   with the verifier to `POST /api/auth/electron/token`, and returns a new
 *   session `{ token, user }`.
 *
 * Everything after sign-in (who am I, sign out) goes through `serverAuth.ts`
 * with each account's own token.
 */

/**
 * The client keeps one cookie jar for one session, saved through `storage`.
 * We keep sessions per account ourselves (`AccountStore.ts`), so the jar is
 * given nowhere to save and stays empty: every request it makes carries no
 * session cookie. (When `safeStorage` is unavailable the plugin keeps the
 * jar in memory instead; the only request it makes, the code exchange, does
 * not read a session.)
 */
const noPluginStorage = {
  getItem: () => null,
  setItem: () => {},
};

/** The sign-in page's address; it tells the page which scheme to return to. */
export const signInPageUrl = (serverUrl: string, build: DesktopBuild) => {
  const url = new URL(desktopSignInPath, serverUrl);
  url.searchParams.set(desktopBuildQueryParameter, build);
  return url.toString();
};

export const makeDesktopAuthClient = (serverUrl: string, build: DesktopBuild) => {
  const plugin = electronClient({
    signInURL: signInPageUrl(serverUrl, build),
    protocol: { scheme: desktopLinkScheme[build] },
    storage: noPluginStorage,
    // Do not cache `get-session` answers in the (empty) storage.
    disableCache: true,
    // The `user-image://` scheme is registered only by `setupMain()`, which
    // the app does not call.
    userImageProxy: { enabled: false },
  });
  return createAuthClient({
    // Better Auth's routes live under `/api/auth` on this origin.
    baseURL: serverUrl,
    // @better-auth/electron 1.7.28's fetch plugin types do not fit
    // better-auth's client types under our `exactOptionalPropertyTypes`
    // (its `init` may return `duplex: undefined`). This is a typing
    // mismatch only. The intersection satisfies the constraint; the plugin's
    // own type comes last so the client reads `requestAuth` and
    // `authenticate` from it (in the other order they are lost).
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see above
    plugins: [plugin as BetterAuthClientPlugin & typeof plugin],
  });
};

/** The two calls the sign-in flow uses; the tests pass a fake. */
export interface SignInClient {
  readonly requestAuth: () => Promise<void>;
  readonly authenticate: (data: { readonly token: string }) => Promise<{
    readonly data: unknown;
    readonly error: { readonly message?: string | undefined; readonly status: number } | null;
  }>;
}
