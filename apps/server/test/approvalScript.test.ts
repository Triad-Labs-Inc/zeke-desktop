import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import vm from "node:vm";
import {
  allowMorePage,
  approvePage,
  type AskingApp,
  problemPage,
  signInToConnectPage,
} from "../src/connectedAgents/approvalPages.ts";
import { approvalScript } from "../src/connectedAgents/approvalScript.ts";
import { appIdentityOf } from "../src/connectedAgents/appIdentity.ts";
import { timeout } from "./testRoutes.ts";

/**
 * The approval pages' script, run on the pages' own buttons and choices with
 * just enough of a browser faked around it, like `inviteScript.test.ts`.
 */

const app: AskingApp = {
  identity: appIdentityOf({
    clientId: "made-up",
    clientDiscoveryId: null,
    name: "Notes",
    redirectUris: ["http://127.0.0.1/callback"],
  }),
  returnsTo: "http://127.0.0.1:4000/callback",
};
const workspace = (id: string, name: string, more: object = {}) => ({
  id,
  name,
  turnedOff: false,
  allowed: false,
  mustAllowAgain: false,
  ...more,
});

class FakeElement {
  textContent = "";
  hidden = false;
  disabled: boolean;
  checked: boolean;
  readonly isForm: boolean;
  readonly attributes: ReadonlyMap<string, string>;
  readonly listeners = new Map<string, () => void>();
  constructor(tag: string) {
    this.attributes = new Map(
      [...tag.matchAll(/([a-z-]+)="([^"]*)"/g)].map((match) => [
        match[1] ?? "",
        (match[2] ?? "").replaceAll("&amp;", "&"),
      ]),
    );
    this.isForm = / data-form/.test(tag);
    this.disabled = / disabled/.test(tag);
    this.checked = / checked/.test(tag);
  }
  get value() {
    return this.attributes.get("value") ?? "";
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  addEventListener(type: string, listener: () => void) {
    this.listeners.set(type, listener);
  }
  click() {
    this.listeners.get("click")?.();
  }
}

/** Runs the script on a page; `answers` are what the server says, in order. */
const open = (html: string, answers: ReadonlyArray<() => Response> = []) => {
  const elements = [...html.matchAll(/<[a-z][^>]*>/g)].map((match) => new FakeElement(match[0]));
  const byId = (id: string) => elements.find((one) => one.getAttribute("id") === id) ?? null;
  const inputs = (name: string) => elements.filter((one) => one.getAttribute("name") === name);
  const sent: Array<{ readonly url: string; readonly init: RequestInit; readonly body: unknown }> =
    [];
  const assignedTo: Array<string> = [];
  vm.runInNewContext(approvalScript, {
    window: {
      location: { search: "?client_id=a&sig=b", assign: (url: string) => assignedTo.push(url) },
      addEventListener: () => undefined,
    },
    document: {
      getElementById: byId,
      querySelector: () => elements.find((one) => one.isForm) ?? null,
      querySelectorAll: (selector: string) =>
        inputs(/name="([^"]+)"/.exec(selector)?.[1] ?? "none"),
    },
    fetch: (url: string, init: RequestInit) => {
      const answer = answers[sent.length];
      sent.push({ url, init, body: JSON.parse(typeof init.body === "string" ? init.body : "") });
      return answer === undefined
        ? Promise.reject(new Error("offline"))
        : Promise.resolve(answer());
    },
    Error,
  });
  const element = (id: string) => {
    const found = byId(id);
    assert.isNotNull(found);
    return found;
  };
  const tick = (name: string, value: string) => {
    for (const input of inputs(name)) {
      if (input.getAttribute("type") === "radio") {
        input.checked = input.value === value;
      } else if (input.value === value) {
        input.checked = true;
        input.listeners.get("change")?.();
      }
    }
  };
  return { element, tick, sent, assignedTo };
};

const settled = Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)));
const goTo = (url: string) => () => Response.json({ url });

const twoWorkspaces = approvePage({
  app,
  email: "ada@test.invalid",
  seen: "as shown",
  workspaces: [workspace("w1", "Fernhill"), workspace("w2", "Marlow")],
});

const expectBodies = (
  sent: ReadonlyArray<{ readonly body: unknown }>,
  bodies: ReadonlyArray<object>,
) => {
  assert.deepStrictEqual(
    sent.map(({ body }) => body),
    bodies.map((body) => ({ ...body, request: "client_id=a&sig=b" })),
  );
};

describe("the approval pages' script", () => {
  it.live(
    "asks for a workspace, then sends the choices once and goes where it is told",
    () =>
      Effect.gen(function* () {
        const page = open(twoWorkspaces, [goTo("http://127.0.0.1:4000/callback?code=c")]);
        page.element("yes").click();
        yield* settled;
        assert.strictEqual(page.element("problem").textContent, "Pick at least one workspace.");
        assert.isFalse(page.element("yes").disabled);
        assert.deepStrictEqual(page.sent, []);

        page.tick("where", "all");
        page.tick("workspace", "w2");
        page.tick("messages", "send");
        page.element("yes").click();
        page.element("yes").click();
        page.element("no").click();
        assert.isTrue(page.element("yes").disabled && page.element("no").disabled);
        yield* settled;
        assert.strictEqual(page.sent.length, 1);
        assert.strictEqual(page.sent[0]?.url, "/connect/approve");
        assert.strictEqual(page.sent[0]?.init.referrerPolicy, "same-origin");
        // Ticking a workspace took "All my workspaces" back.
        assert.deepStrictEqual(page.sent[0]?.body, {
          kind: "connect",
          seen: "as shown",
          workspaces: ["w2"],
          send: true,
          edit: true,
          request: "client_id=a&sig=b",
        });
        assert.deepStrictEqual(page.assignedTo, ["http://127.0.0.1:4000/callback?code=c"]);
        assert.strictEqual(
          page.element("finished").textContent,
          "Connected. You can go back to Notes.",
        );
      }),
    timeout,
  );

  it.live(
    "says what the server said and can be tried again",
    () =>
      Effect.gen(function* () {
        const page = open(twoWorkspaces, [
          () => Response.json({ message: "Reload this page." }, { status: 409 }),
        ]);
        page.tick("where", "all");
        page.element("yes").click();
        yield* settled;
        assert.strictEqual(page.element("problem").textContent, "Reload this page.");
        page.element("no").click();
        yield* settled;
        assert.strictEqual(page.element("problem").textContent, "Something went wrong. Try again.");
        expectBodies(page.sent, [
          { kind: "connect", seen: "as shown", workspaces: "all", send: false, edit: true },
          { kind: "cancel" },
        ]);
        assert.deepStrictEqual(page.assignedTo, []);
      }),
    timeout,
  );

  it.live(
    "allows only what the page asked for",
    () =>
      Effect.gen(function* () {
        const html = allowMorePage({
          app,
          email: "ada@test.invalid",
          seen: "as shown",
          workspaces: [workspace("w1", "Fernhill", { allowed: true })],
          all: false,
          send: true,
          edit: false,
        });
        const page = open(html, [goTo("notes://done")]);
        page.element("yes").click();
        yield* settled;
        expectBodies(page.sent, [{ kind: "more", seen: "as shown", send: true, edit: false }]);
        assert.deepStrictEqual(page.assignedTo, ["notes://done"]);
      }),
    timeout,
  );

  it.live(
    "starts Google with the two addresses the page gives",
    () =>
      Effect.gen(function* () {
        const html = signInToConnectPage({
          app,
          continueTo: "/api/auth/oauth2/authorize?a=1&b=2",
          comeBackTo: "/connect/sign-in?a=1",
          failed: false,
        });
        const page = open(html, [goTo("https://accounts.google.com/x")]);
        page.element("google").click();
        yield* settled;
        assert.strictEqual(page.sent[0]?.url, "/api/auth/sign-in/social");
        assert.deepStrictEqual(page.sent[0]?.body, {
          provider: "google",
          callbackURL: "/api/auth/oauth2/authorize?a=1&b=2",
          errorCallbackURL: "/connect/sign-in?a=1",
        });
        assert.deepStrictEqual(page.assignedTo, ["https://accounts.google.com/x"]);
      }),
    timeout,
  );
});

const checked = (html: string) =>
  [...html.matchAll(/value="([^"]+)" checked/g)].map((match) => match[1]);

describe("the approval pages", () => {
  it("escape whatever an app or a person named", () => {
    const nasty = `<img src=x onerror="a">&'`;
    const asking: AskingApp = {
      identity: { ...app.identity, name: nasty },
      returnsTo: `http://127.0.0.1/${nasty}`,
    };
    const workspaces = [workspace(nasty, nasty, { allowed: true })];
    for (const html of [
      approvePage({ app: asking, email: nasty, seen: "as shown", workspaces }),
      approvePage({ app: asking, email: nasty, seen: "as shown", workspaces: [] }),
      allowMorePage({
        app: asking,
        email: nasty,
        seen: "as shown",
        workspaces,
        all: false,
        send: true,
        edit: true,
      }),
      signInToConnectPage({ app: asking, continueTo: nasty, comeBackTo: nasty, failed: true }),
      problemPage("signedOut", nasty),
    ]) {
      assert.notInclude(html, "<img");
      assert.notInclude(html, `onerror="`);
      assert.include(html, "&lt;img");
    }
  });

  it("start a connection to everything from the workspaces it works in, when one must be allowed again", () => {
    const connected = { canSend: false, canEdit: true, allWorkspaces: true };
    const allowed = workspace("w1", "Fernhill", { allowed: true });
    const off = workspace("w3", "Triage", { turnedOff: true });
    const again = "Agents were turned off and on again here. Tick it to allow it again.";

    const html = approvePage({
      app,
      email: "ada@test.invalid",
      seen: "as shown",
      workspaces: [allowed, workspace("w2", "Marlow"), off],
      connected,
    });
    assert.deepStrictEqual(checked(html), ["picked", "w1", "read", "edit"]);
    assert.strictEqual(html.split(again).length, 2);
    assert.include(html, "Connected already, but not in every workspace now.");
    // One that is off now is no choice to make here.
    const works = approvePage({
      app,
      email: "ada@test.invalid",
      seen: "as shown",
      workspaces: [allowed, off],
      connected,
    });
    assert.deepStrictEqual(checked(works), ["w1", "all", "read", "edit"]);
    assert.notInclude(works, again);
    // Not picked is not turned off.
    assert.notInclude(
      approvePage({
        app,
        email: "ada@test.invalid",
        seen: "as shown",
        workspaces: [allowed, workspace("w2", "Marlow")],
        connected: { ...connected, allWorkspaces: false },
      }),
      again,
    );
  });

  it("show an unproven app's whole return address, a lookalike host in its real letters", () => {
    const html = approvePage({
      app: { ...app, returnsTo: new URL("https://cl\u0430ude.ai/callback").href },
      email: "ada@test.invalid",
      seen: "as shown",
      workspaces: [],
    });
    assert.include(html, '<p class="return-address">https://xn--clude-5ve.ai/callback</p>');
    assert.include(html, "Zeke can&#39;t confirm who this is.");
  });
});
