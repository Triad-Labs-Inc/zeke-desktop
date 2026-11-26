/**
 * THROWAWAY first-days check (check 9: desktop sign-in through the browser),
 * not product code. Delete it with the rest of `checks/`.
 *
 * Drives the whole return path without a browser or a display, against a
 * running `pnpm alchemy dev`, with the app's real sign-in code:
 *
 * 1. `requestAuth()` from `@better-auth/electron/client` (the real plugin; a
 *    stub stands in for the `electron` module, see `electronStub.ts`) makes
 *    the PKCE verifier and state and "opens" the sign-in page address.
 * 2. The browser step. Google consent needs a person, so the TEMPORARY email
 *    stand-in signs in with the same `client_id`, `state` and
 *    `code_challenge` query. The server's `electron()` plugin handles
 *    `/sign-in/*` with the same hook as Google's `/callback/*`: it stores
 *    the one-time code and sets the readable `better-auth.electron` cookie.
 * 3. The sign-in page's script, exactly as the Worker serves it, runs
 *    against a minimal fake DOM holding that cookie. Its
 *    `ensureElectronRedirect()` produces the return link.
 * 4. The app's own code reads the code from the link, exchanges it with
 *    `authenticate({ token })` (`POST /api/auth/electron/token`), and saves
 *    the session in `AccountStore`.
 * 5. Done for two users; then "who am I" for both, sign one out, and check
 *    the other still works and the code cannot be used twice.
 * 6. Google's first leg: the server returns a Google address with the right
 *    redirect and sets the signed transfer cookie.
 *
 * Run from the repository root:
 *
 *   node --import ./apps/desktop/checks/electronStub.ts \
 *     apps/desktop/checks/signInReturnPathCheck.ts [serverUrl]
 */
import { desktopLinkScheme, desktopSignInPath } from "@zeke/shared";
import { Effect, Schema } from "effect";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { makeAccountStore } from "../src/main/accounts/AccountStore.ts";
import { makeAccounts, SignInError } from "../src/main/accounts/accounts.ts";
import { makeDesktopAuthClient } from "../src/main/accounts/desktopAuthClient.ts";
import { makeServerAuth } from "../src/main/accounts/serverAuth.ts";
import { readSignInCode } from "../src/main/accounts/signInLink.ts";
import { freshEmail, preview, signUp, standInPassword } from "./emailStandIn.ts";
import { openedUrls } from "./electronStub.ts";
import { makeTestAccountStoreIo } from "./testCipher.ts";

const serverUrl = process.argv[2] ?? "http://localhost:1337";
const serverOrigin = new URL(serverUrl).origin;
const scheme = desktopLinkScheme.development;

const log = (line: string) => console.log(`[${new Date().toISOString()}] ${line}`);

let failures = 0;
const expect = (passed: boolean, description: string) => {
  if (!passed) failures += 1;
  log(`${passed ? "PASS" : "FAIL"} ${description}`);
};

/** The value of one cookie in a response's `Set-Cookie` headers. */
const readSetCookie = (response: Response, name: string) => {
  for (const header of response.headers.getSetCookie()) {
    const [pair] = header.split(";");
    const separator = pair?.indexOf("=") ?? -1;
    if (pair !== undefined && separator > 0 && pair.slice(0, separator) === name) {
      return pair.slice(separator + 1);
    }
  }
  return undefined;
};

/** The fields of Better Auth's answers that this check reads. */
const decodeSignInBody = Schema.decodeUnknownEffect(
  Schema.Struct({ electron_authorization_code: Schema.optional(Schema.String) }),
);
const decodeSocialBody = Schema.decodeUnknownEffect(
  Schema.Struct({ url: Schema.optional(Schema.String) }),
);

/** The reason a sign-in failed, for the log. */
const failureReason = (error: unknown) =>
  error instanceof SignInError ? String(error.cause) : String(error);

const cookieNames = (response: Response) =>
  response.headers.getSetCookie().map((header) => header.split("=")[0]);

/**
 * Step 3: run the sign-in page's script, as served by the Worker, with a
 * fake `window` and `document` whose cookie is `cookie`. Returns the address
 * the script sent the browser to.
 */
const runSignInPageScript = async (pageUrl: string, cookie: string) => {
  const response = await fetch(new URL("/desktop-sign-in.js", serverUrl));
  const source = await response.text();
  const directory = await mkdtemp(path.join(tmpdir(), "zeke-sign-in-page-"));
  const file = path.join(directory, "desktop-sign-in.mjs");
  await writeFile(file, source);

  const url = new URL(pageUrl);
  const replacedWith: Array<string> = [];
  let documentCookie = cookie;
  const fakeWindow = {
    location: {
      href: url.href,
      origin: url.origin,
      pathname: url.pathname,
      search: url.search,
      replace: (next: string) => replacedWith.push(next),
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const fakeDocument = {
    get cookie() {
      return documentCookie;
    },
    set cookie(value: string) {
      // The script expires the cookie before redirecting.
      if (value.includes("expires=Thu, 01 Jan 1970")) documentCookie = "";
    },
    getElementById: () => null,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  Object.assign(globalThis, { window: fakeWindow, document: fakeDocument });
  try {
    await import(pathToFileURL(file).href);
    // `ensureElectronRedirect()` checks for the cookie every 100 ms.
    for (let waited = 0; waited < 3000 && replacedWith.length === 0; waited += 50) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  } finally {
    Reflect.deleteProperty(globalThis, "window");
    Reflect.deleteProperty(globalThis, "document");
  }
  return { link: replacedWith[0], cookieCleared: documentCookie === "" };
};

const program = Effect.gen(function* () {
  const directory = yield* Effect.promise(() => mkdtemp(path.join(tmpdir(), "zeke-accounts-")));
  const store = yield* makeAccountStore(
    makeTestAccountStoreIo(path.join(directory, "accounts.json")),
  );
  const serverAuth = makeServerAuth(serverUrl);
  const authClient = makeDesktopAuthClient(serverUrl, "development");
  const accounts = makeAccounts({
    store,
    serverAuth,
    signInClient: authClient,
    onAccountsChanged: () => log("(window would be told: accounts changed)"),
  });

  const people = [
    { email: freshEmail("ada"), name: "Ada (first-days check)" },
    { email: freshEmail("grace"), name: "Grace (first-days check)" },
  ];
  let firstUsedCode: string | undefined;

  for (const [index, person] of people.entries()) {
    log(`--- sign-in ${index + 1}: ${person.email}`);
    // The person exists already (the stand-in for "has a Google account").
    yield* Effect.promise(() => signUp(serverUrl, person.email, person.name));

    // 1. The app's "Sign in" button.
    yield* accounts.startSignIn;
    const opened = openedUrls.at(-1);
    if (opened === undefined) throw new Error("requestAuth opened nothing");
    const page = new URL(opened);
    const appRequest = {
      client_id: page.searchParams.get("client_id") ?? "",
      state: page.searchParams.get("state") ?? "",
      code_challenge: page.searchParams.get("code_challenge") ?? "",
    };
    expect(
      page.origin === serverOrigin &&
        page.pathname === desktopSignInPath &&
        page.searchParams.get("desktop_build") === "development" &&
        appRequest.client_id === "electron" &&
        appRequest.state.length > 0 &&
        appRequest.code_challenge.length > 0,
      `requestAuth opened ${page.origin}${page.pathname} with ${[...page.searchParams.keys()].join(", ")}`,
    );

    // 2. The browser step, with the app's query (the page forwards it).
    const signIn = yield* Effect.promise(() =>
      fetch(
        new URL(`/api/auth/sign-in/email?${new URLSearchParams(appRequest).toString()}`, serverUrl),
        {
          method: "POST",
          headers: { "content-type": "application/json", origin: serverOrigin },
          body: JSON.stringify({ email: person.email, password: standInPassword }),
        },
      ),
    );
    const signInBody = yield* decodeSignInBody(yield* Effect.promise(() => signIn.json()));
    const redirectCookie = readSetCookie(signIn, "better-auth.electron");
    expect(
      signIn.ok &&
        redirectCookie !== undefined &&
        signInBody.electron_authorization_code !== undefined,
      `browser sign-in: HTTP ${signIn.status}, cookies set: ${cookieNames(signIn).join(", ")}`,
    );
    if (redirectCookie === undefined) throw new Error("no redirect cookie");

    // 3. The sign-in page's script turns the cookie into the return link.
    const { link, cookieCleared } = yield* Effect.promise(() =>
      runSignInPageScript(opened, `better-auth.electron=${redirectCookie}`),
    );
    expect(
      link?.startsWith(`${scheme}://auth/callback#token=`) === true && cookieCleared,
      `the page sent the browser to ${link?.slice(0, 48) ?? "nowhere"}... and cleared the cookie`,
    );
    if (link === undefined) throw new Error("no return link");

    // 4. The app reads the link and exchanges the code.
    const code = readSignInCode(link, scheme);
    if (code === undefined) throw new Error("the app could not read the link");

    if (index === 0 && signInBody.electron_authorization_code !== undefined) {
      // The plugin's docs and JSDoc call the 32-character
      // `electron_authorization_code` the code to pass to `authenticate`.
      // The source decodes the cookie's base64url JSON instead; show which works.
      const raw = yield* Effect.flip(
        accounts.completeSignIn(signInBody.electron_authorization_code),
      );
      expect(
        raw instanceof SignInError,
        `authenticate() with the raw ${signInBody.electron_authorization_code.length}-character electron_authorization_code is rejected: ${failureReason(raw)}`,
      );
    }

    const account = yield* accounts.completeSignIn(code);
    expect(
      account.email === person.email,
      `authenticate() returned a session for ${account.email}`,
    );
    if (index === 0) firstUsedCode = code;
  }

  log("--- both accounts at once");
  const saved = yield* accounts.list;
  expect(saved.length === 2, `accounts saved: ${saved.map((a) => a.email).join(", ")}`);
  for (const account of saved) {
    const session = yield* accounts.whoAmI(account.userId);
    expect(
      session?.user.email === account.email,
      `who am I for ${account.email}: ${session?.user.email ?? "no session"}`,
    );
    log(`  token on file for ${account.email}: ${preview(yield* store.getToken(account.userId))}`);
  }

  const [first, second] = saved;
  if (first === undefined || second === undefined) throw new Error("missing");
  const firstToken = yield* store.getToken(first.userId);
  yield* accounts.signOut(first.userId);
  expect(
    (yield* serverAuth.getSession(firstToken)) === null,
    `after signing out ${first.email}, its token has no session`,
  );
  const secondSession = yield* accounts.whoAmI(second.userId);
  expect(
    secondSession?.user.email === second.email,
    `${second.email} still answers as itself: ${secondSession?.user.email ?? "no session"}`,
  );

  if (firstUsedCode !== undefined) {
    const replay = yield* Effect.flip(accounts.completeSignIn(firstUsedCode));
    expect(replay instanceof SignInError, `reusing a spent code fails: ${failureReason(replay)}`);
  }

  log("--- Google's first leg (consent itself needs a person)");
  const google = yield* Effect.promise(() =>
    fetch(
      new URL(
        `/api/auth/sign-in/social?${new URLSearchParams({ client_id: "electron", state: "check-state", code_challenge: "check-challenge" }).toString()}`,
        serverUrl,
      ),
      {
        method: "POST",
        headers: { "content-type": "application/json", origin: serverOrigin },
        body: JSON.stringify({
          provider: "google",
          callbackURL: `${desktopSignInPath}?desktop_build=development&client_id=electron&state=check-state&code_challenge=check-challenge`,
        }),
      },
    ),
  );
  const googleBody = yield* decodeSocialBody(yield* Effect.promise(() => google.json()));
  const googleUrl = googleBody.url === undefined ? undefined : new URL(googleBody.url);
  expect(
    googleUrl?.hostname === "accounts.google.com" &&
      googleUrl.searchParams.get("redirect_uri") === `${serverOrigin}/api/auth/callback/google` &&
      googleUrl.searchParams.get("prompt") === "select_account" &&
      cookieNames(google).includes("better-auth.transfer_token"),
    `sign-in/social: ${googleUrl?.origin ?? "?"}${googleUrl?.pathname ?? ""}, redirect_uri=${googleUrl?.searchParams.get("redirect_uri") ?? "?"}, prompt=${googleUrl?.searchParams.get("prompt") ?? "?"}, cookies set: ${cookieNames(google).join(", ")}`,
  );
});

await Effect.runPromise(program);
log(
  failures === 0
    ? "RESULT: the return path works up to Google consent"
    : `RESULT: ${failures} check(s) failed`,
);
process.exitCode = failures === 0 ? 0 : 1;
