import { assert, describe, it } from "@effect/vitest";
import {
  CreatedInvite,
  desktopInviteLink,
  desktopLinkScheme,
  invitePreviewPath,
  mobileLinkScheme,
  Workspace,
  workspaceInvitesPath,
  workspacesPath,
  localServerOrigin,
} from "@zeke/shared";
import { Effect } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import vm from "node:vm";
import { invitePageResponse } from "../src/invitePage/invitePage.ts";
import { inviteScript } from "../src/invitePage/inviteScript.ts";
import { expectJson, jsonRequest, timeout, withSignInServer } from "./testRoutes.ts";

/**
 * The invite page's script, run in a bare JavaScript context with just
 * enough of a browser faked around it, like `signInScript.test.ts`.
 */

/** The parts of a DOM element the script touches. */
class FakeElement {
  textContent = "";
  value = "";
  hidden = true;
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

const unexpectedFetch: FakeFetch = (url) =>
  Promise.reject(new Error(`Unexpected fetch ${String(url)}`));

/** Runs the page script once, as a browser would on page load. */
const runPageScript = (options: {
  readonly hash: string;
  readonly search?: string;
  readonly fetch?: FakeFetch;
}) => {
  const elements = new Map<string, FakeElement>();
  const element = (id: string) => {
    const existing = elements.get(id);
    if (existing !== undefined) return existing;
    const created = new FakeElement();
    elements.set(id, created);
    return created;
  };
  const assignedTo: Array<string> = [];
  const location = {
    hash: options.hash,
    search: options.search ?? "",
    pathname: "/invite",
    origin: localServerOrigin,
    assign: (url: string) => assignedTo.push(url),
  };
  vm.runInNewContext(inviteScript, {
    window: { location },
    document: { getElementById: element },
    fetch: options.fetch ?? unexpectedFetch,
    URLSearchParams,
  });
  return { element, assignedTo };
};

/** Waits until `condition` holds, for the script's fetch to settle. */
const waitFor = (condition: () => boolean) =>
  Effect.promise(async () => {
    const deadline = Date.now() + 5_000;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error("Timed out waiting for the page script");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  });

const previewAnswer =
  (workspaceName: string, role = "member"): FakeFetch =>
  () =>
    Promise.resolve(Response.json({ _tag: "InvitePreview", workspaceName, role }));

const notValidText =
  "This invite link is not valid any more. Ask the person who sent it for a new one.";

const pageHtml = (available: boolean) =>
  Effect.gen(function* () {
    const page = invitePageResponse("/invite", available);
    assert.isDefined(page);
    if (page === undefined) return "";
    const response = HttpServerResponse.toWeb(page);
    assert.include(response.headers.get("content-security-policy") ?? "", "script-src 'self'");
    assert.strictEqual(response.headers.get("referrer-policy"), "no-referrer");
    return yield* Effect.promise(() => response.text());
  });

describe("the invite page", () => {
  it.effect("uses only element ids the page has", () =>
    Effect.gen(function* () {
      const html = yield* pageHtml(true);
      const ids = [...inviteScript.matchAll(/element\("([^"]+)"\)/g)].map((match) => match[1]);
      assert.isAbove(ids.length, 4);
      for (const id of ids) {
        assert.include(html, `id="${String(id)}"`);
      }
    }),
  );

  it.effect("says invites are not available, with no script, on a server without them", () =>
    Effect.gen(function* () {
      const html = yield* pageHtml(false);
      assert.include(html, "Invites are not available on this server.");
      assert.notInclude(html, "<script");
    }),
  );
});

describe("the invite page script", () => {
  it.effect("shows the invite, writes the workspace name as text, and opens the app", () =>
    Effect.gen(function* () {
      const name = '<img src=x onerror="alert(1)">';
      const requests: Array<{ url: string; init: RequestInit | undefined }> = [];
      const page = runPageScript({
        hash: "#the-code_1",
        fetch: (url, init) => {
          requests.push({ url: String(url), init });
          return previewAnswer(name, "guest")(url, init);
        },
      });
      yield* waitFor(() => !page.element("invite").hidden);

      assert.strictEqual(requests[0]?.url, invitePreviewPath);
      assert.strictEqual(requests[0]?.init?.method, "POST");
      assert.strictEqual(requests[0]?.init?.body, JSON.stringify({ code: "the-code_1" }));
      assert.strictEqual(page.element("workspace-name").textContent, name);
      assert.strictEqual(page.element("role-phrase").textContent, "a guest");
      assert.strictEqual(page.element("code").value, "the-code_1");
      assert.strictEqual(page.element("status").textContent, "");

      page.element("open-app").click();
      assert.deepStrictEqual(page.assignedTo, [
        desktopInviteLink(desktopLinkScheme.installed, "the-code_1"),
      ]);
      assert.strictEqual(page.assignedTo[0], "zeke-desktop://invite#code=the-code_1");
    }),
  );

  it.effect("opens the development app only when desktop_build=development says so", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<readonly [string, string]> = [
        ["?desktop_build=development", desktopLinkScheme.development],
        ["", desktopLinkScheme.installed],
        ["?desktop_build=javascript", desktopLinkScheme.installed],
        [
          `?desktop_build=${encodeURIComponent("https://evil.example")}`,
          desktopLinkScheme.installed,
        ],
        ["?desktop_build=zeke-desktop-dev:", desktopLinkScheme.installed],
      ];
      for (const [search, scheme] of cases) {
        const page = runPageScript({ hash: "#abc", search, fetch: previewAnswer("Acme") });
        yield* waitFor(() => !page.element("invite").hidden);
        page.element("open-app").click();
        assert.deepStrictEqual(page.assignedTo, [`${scheme}://invite#code=abc`], search);
      }
    }),
  );

  it.effect("opens the mobile app named by app_build or desktop_build, and nothing else", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<readonly [string, string]> = [
        ["?app_build=mobile", mobileLinkScheme.installed],
        ["?app_build=mobile-development", mobileLinkScheme.development],
        ["?desktop_build=mobile", mobileLinkScheme.installed],
        ["?desktop_build=mobile-development", mobileLinkScheme.development],
        ["?app_build=development", desktopLinkScheme.development],
        ["?app_build=javascript", desktopLinkScheme.installed],
        ["?app_build=__proto__", desktopLinkScheme.installed],
        ["?app_build=toString", desktopLinkScheme.installed],
        [`?app_build=${encodeURIComponent("https://evil.example")}`, desktopLinkScheme.installed],
        // A present but unknown app_build wins over a known desktop_build.
        ["?app_build=evil&desktop_build=mobile", desktopLinkScheme.installed],
      ];
      for (const [search, scheme] of cases) {
        const page = runPageScript({ hash: "#abc", search, fetch: previewAnswer("Acme") });
        yield* waitFor(() => !page.element("invite").hidden);
        page.element("open-app").click();
        assert.deepStrictEqual(page.assignedTo, [`${scheme}://invite#code=abc`], search);
      }
    }),
  );

  it.effect("says the link is not valid, and nothing more, without a code or for the 404", () =>
    Effect.gen(function* () {
      for (const hash of ["", "#", "#   ", `#${"x".repeat(257)}`]) {
        // No code: nothing is fetched (the fake fetch would fail).
        const page = runPageScript({ hash });
        assert.strictEqual(page.element("status").textContent, notValidText, hash);
        assert.isTrue(page.element("invite").hidden);
      }
      const notFound = runPageScript({
        hash: "#dead-code",
        fetch: () =>
          Promise.resolve(
            Response.json({ _tag: "InviteNotFound", message: "ignored" }, { status: 404 }),
          ),
      });
      yield* waitFor(() => notFound.element("status").textContent === notValidText);
      assert.isTrue(notFound.element("invite").hidden);
      assert.strictEqual(notFound.element("workspace-name").textContent, "");
    }),
  );

  it.effect("says invites are not available right now when the server answers 503", () =>
    Effect.gen(function* () {
      const page = runPageScript({
        hash: "#abc",
        fetch: () => Promise.resolve(Response.json({}, { status: 503 })),
      });
      yield* waitFor(() => page.element("status").textContent.includes("not available"));
      assert.isTrue(page.element("invite").hidden);
    }),
  );

  it.effect("treats an answer with a role an invite cannot give as not valid", () =>
    Effect.gen(function* () {
      const page = runPageScript({ hash: "#abc", fetch: previewAnswer("Acme", "owner") });
      yield* waitFor(() => page.element("status").textContent === notValidText);
      assert.isTrue(page.element("invite").hidden);
    }),
  );

  it.live(
    "previews a real invite through the real server",
    () =>
      withSignInServer(({ handler, fetch, signIn }) =>
        Effect.gen(function* () {
          const ada = yield* signIn("Ada");
          const createdWorkspace = yield* fetch(
            workspacesPath,
            jsonRequest("POST", ada.token, { name: "Analytical Engines" }),
          );
          const workspace = yield* expectJson(createdWorkspace, 200, Workspace);
          const createdInvite = yield* fetch(
            workspaceInvitesPath(workspace.id),
            jsonRequest("POST", ada.token, { role: "member" }),
          );
          const invite = yield* expectJson(createdInvite, 200, CreatedInvite);

          const page = runPageScript({
            hash: new URL(invite.link).hash,
            fetch: (url, init) => handler(String(url), init),
          });
          yield* waitFor(() => !page.element("invite").hidden);
          assert.strictEqual(page.element("workspace-name").textContent, "Analytical Engines");
          assert.strictEqual(page.element("role-phrase").textContent, "a member");
        }),
      ),
    timeout,
  );
});
