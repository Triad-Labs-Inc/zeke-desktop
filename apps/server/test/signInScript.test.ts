import { assert, describe, it } from "@effect/vitest";
import { electronProxyClient } from "@better-auth/electron/proxy";
import {
  desktopCallbackPath,
  desktopLinkScheme,
  localServerOrigin,
  mobileLinkScheme,
} from "@zeke/shared";
import { Effect, Schema } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import vm from "node:vm";
import { signInPageResponse } from "../src/signInPage/signInPage.ts";
import { desktopCodeCookieName, signInScript } from "../src/signInPage/signInScript.ts";
import { makeSignInServer, withAuthContext } from "./testBetterAuth.ts";

/**
 * The sign-in page's script, run in a bare JavaScript context with just
 * enough of a browser faked around it. The desktop hand-off is compared with
 * `@better-auth/electron/proxy`, the plugin's own browser client, so a
 * Better Auth upgrade that changes the cookie or the link fails here.
 */

/** The parts of a DOM element the script touches. */
class FakeElement {
  textContent = "";
  value = "";
  hidden = true;
  disabled = false;
  readonly listeners = new Map<string, () => void>();
  addEventListener(type: string, listener: () => void) {
    this.listeners.set(type, listener);
  }
  select() {}
  click() {
    this.listeners.get("click")?.();
  }
}

type FakeFetch = (url: string | URL, init?: RequestInit) => Promise<Response>;

interface PageRun {
  readonly element: (id: string) => FakeElement;
  readonly document: { cookie: string };
  readonly replacedWith: Array<string>;
  readonly assignedTo: Array<string>;
}

const unexpectedFetch: FakeFetch = (url) =>
  Promise.reject(new Error(`Unexpected fetch ${String(url)}`));

/** Runs the page script once, as a browser would on page load. */
const runPageScript = (options: {
  readonly search: string;
  readonly cookie?: string;
  readonly fetch?: FakeFetch;
}): PageRun => {
  const elements = new Map<string, FakeElement>();
  const element = (id: string) => {
    const existing = elements.get(id);
    if (existing !== undefined) return existing;
    const created = new FakeElement();
    elements.set(id, created);
    return created;
  };
  const document = { cookie: options.cookie ?? "", getElementById: element };
  const replacedWith: Array<string> = [];
  const assignedTo: Array<string> = [];
  const location = {
    search: options.search,
    pathname: "/sign-in",
    origin: localServerOrigin,
    replace: (url: string) => replacedWith.push(url),
    assign: (url: string) => assignedTo.push(url),
  };
  vm.runInNewContext(signInScript, {
    window: { location },
    document,
    fetch: options.fetch ?? unexpectedFetch,
    URL,
    URLSearchParams,
  });
  return { element, document, replacedWith, assignedTo };
};

/** Waits until `condition` holds, for the script's fetches to settle. */
const waitFor = (condition: () => boolean) =>
  Effect.promise(async () => {
    const deadline = Date.now() + 5_000;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error("Timed out waiting for the page script");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  });

/**
 * What the plugin's own browser client does with the same cookie: the link
 * it opens and the cookie it writes to forget the code.
 */
const runPluginProxyClient = (scheme: string, cookie: string) =>
  Effect.promise(
    () =>
      new Promise<{ link: string; cookieAfter: string }>((resolve, reject) => {
        const fakeDocument = { cookie };
        let timer: ReturnType<typeof setTimeout> | undefined;
        const fakeWindow = {
          location: {
            replace: (link: string) => {
              clearTimeout(timer);
              resolve({ link, cookieAfter: fakeDocument.cookie });
            },
          },
        };
        // The proxy client reads the globals `document` and `window`.
        Object.assign(globalThis, { document: fakeDocument, window: fakeWindow });
        const actions = electronProxyClient({ protocol: { scheme } }).getActions();
        actions.ensureElectronRedirect({ interval: 5, timeout: 1_000 });
        timer = setTimeout(() => reject(new Error("The plugin did not redirect")), 2_000);
      }),
  ).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        Reflect.deleteProperty(globalThis, "document");
        Reflect.deleteProperty(globalThis, "window");
      }),
    ),
  );

/** A code shaped like the plugin's: base64url of `{ identifier, state }`. */
const sampleCode = Buffer.from(
  JSON.stringify({ identifier: "AbCdEfGhIjKlMnOpQrStUvWxYz012345", state: "desktop-state" }),
).toString("base64url");

const appRequest = "client_id=electron&state=desktop-state&code_challenge=challenge";

const desktopSearch = (build: string) => `?${appRequest}&desktop_build=${build}`;

const appSearch = (build: string) => `?${appRequest}&app_build=${build}`;

describe("the sign-in page script", () => {
  it.effect("uses only element ids the page has", () =>
    Effect.gen(function* () {
      const page = signInPageResponse("/sign-in", true);
      assert.isDefined(page);
      if (page === undefined) return;
      const html = yield* Effect.promise(() => HttpServerResponse.toWeb(page).text());
      const ids = [...signInScript.matchAll(/element\("([^"]+)"\)/g)].map((match) => match[1]);
      assert.isAbove(ids.length, 5);
      for (const id of ids) {
        assert.include(html, `id="${String(id)}"`);
      }
    }),
  );

  it.effect("hands the code to the desktop app exactly as the Electron plugin's client does", () =>
    Effect.gen(function* () {
      for (const build of ["development", "installed"] as const) {
        const scheme = desktopLinkScheme[build];
        const cookie = `other=1; ${desktopCodeCookieName}=${sampleCode}`;

        const page = runPageScript({ search: desktopSearch(build), cookie });
        const plugin = yield* runPluginProxyClient(scheme, cookie);

        assert.deepStrictEqual(page.replacedWith, [plugin.link]);
        assert.strictEqual(plugin.link, `${scheme}:/${desktopCallbackPath}#token=${sampleCode}`);
        // Both forget the code the same way.
        assert.strictEqual(page.document.cookie, plugin.cookieAfter);

        // The whole code is shown for pasting, in place of the bare
        // identifier inside it.
        assert.isFalse(page.element("fallback").hidden);
        assert.strictEqual(page.element("code").value, sampleCode);
      }
    }),
  );

  it("never opens a scheme taken from the address", () => {
    const cookie = `${desktopCodeCookieName}=${sampleCode}`;
    for (const build of ["javascript", "https://evil.example", "zeke-desktop-dev:", ""]) {
      const page = runPageScript({ search: desktopSearch(encodeURIComponent(build)), cookie });
      assert.deepStrictEqual(page.replacedWith, [
        `${desktopLinkScheme.installed}://auth/callback#token=${sampleCode}`,
      ]);
    }
  });

  it("hands the code to the mobile app named by app_build or desktop_build", () => {
    const cookie = `${desktopCodeCookieName}=${sampleCode}`;
    const cases = [
      [appSearch("mobile"), mobileLinkScheme.installed],
      [appSearch("mobile-development"), mobileLinkScheme.development],
      [desktopSearch("mobile"), mobileLinkScheme.installed],
      [desktopSearch("mobile-development"), mobileLinkScheme.development],
      [appSearch("development"), desktopLinkScheme.development],
      [appSearch("installed"), desktopLinkScheme.installed],
    ] as const;
    for (const [search, scheme] of cases) {
      const page = runPageScript({ search, cookie });
      assert.deepStrictEqual(page.replacedWith, [`${scheme}://auth/callback#token=${sampleCode}`]);
      assert.isFalse(page.element("fallback").hidden);
      assert.strictEqual(page.element("code").value, sampleCode);
      assert.notInclude(page.document.cookie, sampleCode);
    }
  });

  it("never opens a scheme taken from app_build", () => {
    const cookie = `${desktopCodeCookieName}=${sampleCode}`;
    const searches = [
      appSearch("javascript"),
      appSearch("__proto__"),
      appSearch("toString"),
      appSearch("constructor"),
      appSearch(encodeURIComponent("https://evil.example")),
      appSearch(""),
      // A present but unknown app_build wins over a known desktop_build.
      `${appSearch("evil")}&desktop_build=mobile`,
    ];
    for (const search of searches) {
      const page = runPageScript({ search, cookie });
      assert.deepStrictEqual(page.replacedWith, [
        `${desktopLinkScheme.installed}://auth/callback#token=${sampleCode}`,
      ]);
      assert.isFalse(page.element("fallback").hidden);
      assert.strictEqual(page.element("code").value, sampleCode);
    }
  });

  it("keeps a code from adding to the app link's fragment", () => {
    const code = "abc&state=evil#x";
    const page = runPageScript({
      search: appSearch("mobile"),
      cookie: `${desktopCodeCookieName}=${encodeURIComponent(code)}`,
    });
    assert.deepStrictEqual(page.replacedWith, [
      `${mobileLinkScheme.installed}://auth/callback#token=${encodeURIComponent(code)}`,
    ]);
    assert.strictEqual(page.element("code").value, code);
  });

  it.effect("shows who is signed in, as text", () =>
    Effect.gen(function* () {
      const name = '<img src=x onerror="alert(1)">';
      const page = runPageScript({
        search: "",
        fetch: (url) => {
          assert.strictEqual(String(url), "/api/me");
          return Promise.resolve(
            Response.json({ _tag: "CurrentUser", id: "u1", name, email: "ada@example.com" }),
          );
        },
      });
      yield* waitFor(() => !page.element("signed-in").hidden);
      assert.isTrue(page.element("sign-in").hidden);
      assert.strictEqual(page.element("user-name").textContent, name);
      assert.strictEqual(page.element("user-email").textContent, "ada@example.com");
    }),
  );

  it.effect("offers Google sign-in when the browser is not signed in", () =>
    Effect.gen(function* () {
      const page = runPageScript({
        search: "",
        fetch: () => Promise.resolve(Response.json({ _tag: "NotSignedIn" }, { status: 401 })),
      });
      yield* waitFor(() => !page.element("sign-in").hidden);
      assert.isTrue(page.element("signed-in").hidden);
    }),
  );

  it.live(
    "comes back from Google to the same address, with app_build and without an old error",
    () =>
      Effect.gen(function* () {
        const { betterAuth, handler } = yield* makeSignInServer;
        const bodies: Array<unknown> = [];
        const search = `${appSearch("mobile-development")}&error=access_denied&error_description=nope`;
        const page = runPageScript({
          search,
          fetch: async (url, init) => {
            bodies.push(init?.body);
            const headers = new Headers(init?.headers);
            headers.set("origin", localServerOrigin);
            return handler(String(url), { ...init, headers });
          },
        });
        page.element("continue").click();
        yield* waitFor(() => page.assignedTo.length > 0);

        const body = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(
            Schema.Struct({ callbackURL: Schema.String, errorCallbackURL: Schema.String }),
          ),
        )(bodies[0]);
        const expected = `/sign-in${appSearch("mobile-development")}`;
        assert.strictEqual(body.callbackURL, expected);
        assert.strictEqual(body.errorCallbackURL, expected);

        const oauthState = new URL(page.assignedTo[0] ?? "").searchParams.get("state") ?? "";
        yield* withAuthContext(betterAuth, (context) =>
          context.internalAdapter.deleteVerificationByIdentifier(`auth-state:${oauthState}`),
        );
      }),
    15_000,
  );

  it.live(
    "starts Google sign-in through the real server, forwarding the desktop app's values",
    () =>
      Effect.gen(function* () {
        const { betterAuth, handler } = yield* makeSignInServer;
        const requests: Array<{ url: string; init: RequestInit | undefined }> = [];
        const responses: Array<Response> = [];
        const page = runPageScript({
          search: desktopSearch("development"),
          fetch: async (url, init) => {
            requests.push({ url: String(url), init });
            const headers = new Headers(init?.headers);
            // A browser sends the page's origin with a same-origin POST.
            headers.set("origin", localServerOrigin);
            const response = await handler(String(url), { ...init, headers });
            responses.push(response.clone());
            return response;
          },
        });
        assert.isFalse(page.element("desktop-note").hidden);

        page.element("continue").click();
        yield* waitFor(() => page.assignedTo.length > 0);

        assert.strictEqual(requests.length, 1);
        const request = new URL(requests[0]?.url ?? "");
        assert.strictEqual(request.pathname, "/api/auth/sign-in/social");
        assert.strictEqual(request.searchParams.get("client_id"), "electron");
        assert.strictEqual(request.searchParams.get("state"), "desktop-state");
        assert.strictEqual(request.searchParams.get("code_challenge"), "challenge");
        assert.strictEqual(requests[0]?.init?.referrerPolicy, "same-origin");
        const body = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(
            Schema.Struct({ provider: Schema.String, callbackURL: Schema.String }),
          ),
        )(requests[0]?.init?.body);
        assert.strictEqual(body.provider, "google");
        assert.strictEqual(body.callbackURL, `/sign-in${desktopSearch("development")}`);

        assert.strictEqual(page.assignedTo.length, 1);
        const google = new URL(page.assignedTo[0] ?? "");
        assert.strictEqual(google.origin, "https://accounts.google.com");
        assert.include(
          responses[0]?.headers.getSetCookie().join("\n") ?? "",
          "better-auth.transfer_token=",
        );

        const oauthState = google.searchParams.get("state") ?? "";
        yield* withAuthContext(betterAuth, (context) =>
          context.internalAdapter.deleteVerificationByIdentifier(`auth-state:${oauthState}`),
        );
      }),
    15_000,
  );
});
