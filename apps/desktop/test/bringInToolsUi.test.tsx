// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { WorkspacesViewEncoded } from "@zeke/shared";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type {
  ConnectionImportCandidate,
  ConnectionImportResult,
  ConnectionImportReview,
  ConnectionImportSource,
} from "../src/connectionImportsIpc.ts";
import type { ConnectionEncoded, ConnectionsAnswer } from "../src/connectionsIpc.ts";
import { App } from "../src/renderer/App.tsx";
import { sortFind } from "../src/renderer/lib/agentSetupWords.ts";
import {
  answered,
  type ConnectionsAnswers,
  fakeConnection,
  overviewOf,
} from "./fakeConnections.ts";
import { adaAccount, emptyView, installDialogShims, stubZeke } from "./fakeZeke.tsx";

/** Settings › Connections › "Bring in tools you already use", and what a connection's page says. */

installDialogShims();

// The app loads this page when it is opened, which can take longer than a test waits for it.
beforeAll(() => import("../src/renderer/components/connections/connections-settings.tsx"));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const fernhill = { id: "w-fernhill", name: "Fernhill Labs", role: "owner" } as const;
const workspaces: WorkspacesViewEncoded = {
  _tag: "WorkspacesView",
  accounts: [{ accountId: adaAccount.id, status: "loaded", workspaces: [fernhill] }],
  selected: { accountId: adaAccount.id, workspaceId: fernhill.id },
  notice: null,
};
const projects = [
  { projectId: "p-checkout", name: "Checkout" },
  { projectId: "p-website", name: "Website" },
];

const source = (more: Partial<ConnectionImportSource> = {}): ConnectionImportSource => ({
  provider: "claude-code",
  level: "user",
  projectId: null,
  codebaseId: null,
  file: "~/.claude.json",
  name: "tool",
  isOff: false,
  ...more,
});
const inCodex = source({ provider: "codex", file: "~/.codex/config.toml" });

const runs = (command: string, ...args: ReadonlyArray<string>) => ({
  _tag: "local" as const,
  command,
  args: args.map((text) => ({ text, isLeftOut: false })),
  folder: null,
  environmentNames: [],
});
const found = (
  name: string,
  more: Partial<ConnectionImportCandidate> = {},
): ConnectionImportCandidate => ({
  candidateId: `found-${name}`,
  name,
  sources: [source()],
  projectIds: null,
  server: runs("npx", `${name}@1.0.0`),
  leftOut: [],
  needs: ["trust"],
  blockedBy: [],
  existing: null,
  appId: null,
  isReadOnly: false,
  canImport: true,
  ...more,
});

const tokens = found("Tokens");
const files = found("Files", { sources: [source(), inCodex] });
const off = found("Off", { sources: [source({ isOff: true })] });
const database = found("Database", {
  server: {
    ...runs("npx", "pg-reader@3.1.0"),
    folder: "~/projects/website",
    environmentNames: ["DATABASE_URL"],
  },
  sources: [source({ level: "project", projectId: "p-website", codebaseId: "code-website" })],
  projectIds: ["p-website"],
  leftOut: [{ kind: "environment_value", name: "DATABASE_URL" }],
  needs: ["trust", "environment"],
});
const latest = found("Latest", {
  server: runs("npx", "drawer@latest"),
  blockedBy: ["unpinned_package"],
  canImport: false,
});
const script = found("Script", {
  server: runs("sh", "-c", "run it"),
  blockedBy: ["shell_command"],
  canImport: false,
});
const remote = (name: string, url: string, more: Partial<ConnectionImportCandidate> = {}) =>
  found(name, { server: { _tag: "remote", url }, needs: ["sign_in"], ...more });
const linear = remote("Linear", "https://mcp.linear.app/mcp", { appId: "linear" });
const rota = remote("Rota", "https://rota.fernhill.example/mcp");
const here = found("Here", {
  existing: { connectionId: "connection-linear", isInWorkspace: true },
  canImport: false,
});

const added = ({ candidateId }: ConnectionImportCandidate): ConnectionImportResult => ({
  _tag: "added",
  candidateId,
  connectionId: `connection-${candidateId}`,
  needs: ["trust"],
});
const refused = ({ candidateId }: ConnectionImportCandidate): ConnectionImportResult => ({
  _tag: "refused",
  candidateId,
  reason: "changed",
});
/** As main keeps it until the person trusts it. */
const untrusted = (name: string): ConnectionEncoded =>
  fakeConnection({
    connectionId: `connection-found-${name}`,
    appId: null,
    name,
    status: "needs_trust",
    accountLabel: null,
    tools: [],
    server: {
      _tag: "local",
      command: "npx",
      args: [`${name}@1.0.0`],
      folder: "/projects/checkout",
      environmentNames: [],
    },
  });

const reviewOf = (...candidates: ReadonlyArray<ConnectionImportCandidate>) =>
  answered<ConnectionImportReview>({ candidates, problems: [] });

const openConnections = async (
  more: ConnectionsAnswers,
  connections = [fakeConnection()],
  main = { connections },
) => {
  const zeke = stubZeke({
    view: { ...emptyView, accounts: [adaAccount] },
    workspaces,
    connections: {
      getConnections: () => overviewOf(main.connections),
      getConnectionProjects: () => answered(projects),
      findLocalValues: () => answered([]),
      readConnection: (_account, _workspace, id) => {
        const one = main.connections.find(({ connectionId }) => connectionId === id);
        return one === undefined ? { status: "ended" } : answered(one);
      },
      ...more,
    },
  });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole("heading", { level: 2, name: fernhill.name });
  act(() => zeke.pushOpenSettings("connections"));
  await screen.findByRole("tab", { name: /^Discover/ });
  const callsTo = (name: string) => zeke.connectionCalls.filter((call) => call.name === name);
  return { main, zeke, user, callsTo };
};

const openReview = async (
  more: ConnectionsAnswers,
  connections?: Array<ConnectionEncoded>,
  main?: { connections: Array<ConnectionEncoded> },
) => {
  const opened = await openConnections(more, connections, main);
  await opened.user.click(screen.getByRole("button", { name: "Bring in tools" }));
  await screen.findByRole("heading", { level: 1, name: "Bring in tools you already use" });
  return opened;
};
const group = (name: string) => screen.findByRole("region", { name });
const box = (name: string) => screen.findByRole("checkbox", { name });
const focused = () => document.activeElement;

const wordsFor = (candidate: ConnectionImportCandidate) => {
  const sorted = sortFind(candidate);
  return sorted.kind === "app" ? sorted.detail : sorted.kind;
};

describe("Bringing in what agents have already", () => {
  it("looks only once the person opens it, and ticks nothing that can't come in", async () => {
    const { user, callsTo } = await openConnections({
      reviewAgentSetups: () =>
        reviewOf(tokens, files, off, database, latest, script, linear, rota, here),
    });
    expect(callsTo("reviewAgentSetups")).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "Bring in tools" }));

    const ready = within(await group("Can come in"));
    expect(ready.getAllByRole("checkbox").map((one) => [one.getAttribute("aria-checked")])).toEqual(
      [["true"], ["true"], ["false"]],
    );
    expect(screen.getAllByRole("checkbox")).toHaveLength(3);
    expect(ready.getByText(/Claude Code: ~\/\.claude\.json · Codex: ~\/\.codex/)).toBeTruthy();

    const first = within(await group("Need something first"));
    expect(first.getByText(/^Left out: DATABASE_URL\./)).toBeTruthy();
    expect(first.getByText(/can change by itself/)).toBeTruthy();

    const staying = within(await group("Stay where they are"));
    expect(staying.getByText(/put together by a script/)).toBeTruthy();
    expect(staying.getByText(/^Already in Zeke\./)).toBeTruthy();
    expect(staying.getByRole("button", { name: "Connect Linear" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Check 2 commands" })).toBeTruthy();
  });

  it("adds the ticked ones only, and lists them as still to be checked", async () => {
    const { main, user, callsTo } = await openReview({
      reviewAgentSetups: () => reviewOf(tokens, files, off),
      bringInFromAgents: () => {
        main.connections = [...main.connections, untrusted("Files"), untrusted("Off")];
        return answered([added(files), added(off)]);
      },
    });
    await user.click(await box("Tokens"));
    await user.click(await box("Off"));
    await user.click(screen.getByRole("button", { name: "Check 2 commands" }));
    expect(await screen.findByText(/^2 tools came in\./)).toBeTruthy();
    expect(callsTo("bringInFromAgents").map(({ args }) => args[2])).toEqual([
      [files.candidateId, off.candidateId],
    ]);
    expect(callsTo("trustLocalServer")).toHaveLength(0);
    expect(screen.getAllByText(/Check its command before agents can use it\.$/)).toHaveLength(2);
  });

  it("opens the page of the only one, where its command is checked", async () => {
    const { main, user } = await openReview({
      reviewAgentSetups: () => reviewOf(tokens),
      bringInFromAgents: () => {
        main.connections = [...main.connections, untrusted("Tokens")];
        return answered([added(tokens)]);
      },
    });
    await user.click(await screen.findByRole("button", { name: "Check 1 command" }));
    const title = await screen.findByRole("heading", { level: 1, name: "Tokens" });
    await waitFor(() => expect(focused()).toBe(title));
  });

  it("names those that did not come in with the others", async () => {
    const { main, user } = await openReview({
      reviewAgentSetups: () => reviewOf(tokens, files),
      bringInFromAgents: () => {
        main.connections = [...main.connections, untrusted("Tokens")];
        return answered([added(tokens), refused(files)]);
      },
    });
    await user.click(await screen.findByRole("button", { name: "Check 2 commands" }));
    expect(await screen.findByText(/Files didn’t come in\./)).toBeTruthy();
  });

  it("says why nothing can be checked while nothing is ticked", async () => {
    await openReview({ reviewAgentSetups: () => reviewOf(off) });
    const check = await screen.findByRole("button", { name: "Check the commands" });
    expect(check).toHaveProperty("disabled", true);
    const why = document.getElementById(check.getAttribute("aria-describedby") ?? "");
    expect(why?.textContent).toBe("Tick what should come in.");
  });

  it("connects a listed app only once Zeke's own list is read, and says when it can't be", async () => {
    let list: ReturnType<typeof overviewOf> | { status: "error"; message: string } = {
      status: "error",
      message: "No list.",
    };
    const { user } = await openReview({
      reviewAgentSetups: () => reviewOf(linear, rota),
      getConnections: () => list,
    });
    const connect = await screen.findByRole("button", { name: "Connect Linear" });
    expect(connect).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: "Connect Rota" })).toHaveProperty("disabled", false);
    expect(screen.getByRole("alert").textContent).toBe("No list.");
    list = overviewOf([]);
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(connect).toHaveProperty("disabled", false));
    expect(screen.queryByRole("alert")).toBeNull();
    await user.click(connect);
    expect(await screen.findByRole("dialog", { name: "Connect Linear" })).toBeTruthy();
  });

  it("opens a connection only once it is in Zeke's own list, and says when that can't be read", async () => {
    let list: ReturnType<typeof overviewOf> | { status: "error"; message: string } = {
      status: "error",
      message: "No list.",
    };
    const { user } = await openReview({
      reviewAgentSetups: () => reviewOf(here),
      getConnections: () => list,
    });
    const open = await screen.findByRole("button", { name: "Open Here" });
    expect(open).toHaveProperty("disabled", true);
    expect(screen.getByRole("alert").textContent).toBe("No list.");
    list = overviewOf([fakeConnection()]);
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(open).toHaveProperty("disabled", false));
    await user.click(open);
    expect(await screen.findByRole("heading", { level: 1, name: "Linear" })).toBeTruthy();
  });

  it("looks again when main says that something changed", async () => {
    let now = reviewOf(tokens);
    const { zeke } = await openReview({ reviewAgentSetups: () => now });
    await box("Tokens");
    now = reviewOf(files);
    act(() =>
      zeke.pushConnectionsNotice({
        accountId: adaAccount.id,
        workspaceId: fernhill.id,
        kind: "changed",
      }),
    );
    expect(await box("Files")).toBeTruthy();
    expect(screen.queryByRole("checkbox", { name: "Tokens" })).toBeNull();
  });

  it("looks again once an app was connected from here", async () => {
    let now = reviewOf(linear);
    let canRead = true;
    const { zeke, user, callsTo } = await openReview(
      {
        reviewAgentSetups: () => now,
        startConnecting: () => answered(null),
        getConnections: () =>
          canRead ? overviewOf([]) : { status: "error", message: "Not read." },
      },
      [],
    );
    await user.click(await screen.findByRole("button", { name: "Connect Linear" }));
    const dialog = await screen.findByRole("dialog", { name: "Connect Linear" });
    await user.click(within(dialog).getByRole("button", { name: "Open Linear" }));
    now = reviewOf({ ...linear, existing: here.existing, canImport: false });
    canRead = false;
    act(() =>
      zeke.pushConnectionsNotice({
        accountId: adaAccount.id,
        workspaceId: fernhill.id,
        kind: "connecting",
        attemptId: String(callsTo("startConnecting")[0]?.args[2]),
        update: { step: "connected", connection: fakeConnection() },
      }),
    );
    await user.click(await within(dialog).findByRole("button", { name: "Done" }));
    expect(await screen.findByRole("button", { name: "Open Linear" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Connect Linear" })).toBeNull();
    expect(await screen.findByText("Not read.")).toBeTruthy();
  });

  it("connects an app that an agent can only look things up in no wider, unless asked to", async () => {
    const { user, callsTo } = await openReview(
      {
        reviewAgentSetups: () =>
          reviewOf(
            remote("Reader", "https://mcp.linear.example/mcp/readonly", {
              appId: "linear",
              isReadOnly: true,
            }),
            linear,
          ),
        startConnecting: () => answered(null),
      },
      [],
    );
    for (const [button, picked] of [
      ["Connect Reader", "Look up only"],
      ["Connect Linear", "Look up and change"],
    ] as const) {
      await user.click(await screen.findByRole("button", { name: button }));
      const dialog = await screen.findByRole("dialog", { name: "Connect Linear" });
      expect(
        within(dialog).getByRole("radio", { checked: true }).getAttribute("aria-labelledby"),
      ).toBe(within(dialog).getByText(picked).id);
      await user.click(within(dialog).getByRole("button", { name: "Open Linear" }));
      await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() =>
        expect(screen.queryByRole("dialog", { name: /Linear|browser/ })).toBeNull(),
      );
    }
    expect(callsTo("startConnecting").map(({ args }) => args[3])).toEqual([
      { kind: "app", appId: "linear", access: "read", candidateId: "found-Reader" },
      { kind: "app", appId: "linear", access: "all", candidateId: "found-Linear" },
    ]);
  });

  it("reads again when the settings changed meanwhile", async () => {
    let now = reviewOf(tokens);
    const { user } = await openReview({
      reviewAgentSetups: () => now,
      bringInFromAgents: () => {
        now = reviewOf(found("Renamed"));
        return answered([refused(tokens)]);
      },
    });
    await user.click(await screen.findByRole("button", { name: "Check 1 command" }));
    expect(await box("Renamed")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toMatch(/^Their settings changed meanwhile/);
  });

  it("doesn't say it read them again when that failed", async () => {
    let canRead = true;
    const { user } = await openReview({
      reviewAgentSetups: () =>
        canRead ? reviewOf(tokens) : { status: "error", message: "Not read." },
      bringInFromAgents: () => {
        canRead = false;
        return answered([refused(tokens)]);
      },
    });
    await user.click(await screen.findByRole("button", { name: "Check 1 command" }));
    expect(
      await screen.findByText("Their settings changed meanwhile, so nothing came in."),
    ).toBeTruthy();
    expect(screen.getByText("Not read.")).toBeTruthy();
  });

  it("leaves someone who went on meanwhile where they are", async () => {
    const answer =
      Promise.withResolvers<ConnectionsAnswer<ReadonlyArray<ConnectionImportResult>>>();
    const listed = Promise.withResolvers<null>();
    let isSlow = false;
    const main = { connections: [fakeConnection()] };
    const { user } = await openReview(
      {
        getConnections: async () => {
          if (isSlow) await listed.promise;
          return overviewOf(main.connections);
        },
        reviewAgentSetups: () => reviewOf(tokens, database, linear, here),
        bringInFromAgents: () => answer.promise,
      },
      undefined,
      main,
    );
    await user.click(await screen.findByRole("button", { name: "Check 1 command" }));
    for (const name of ["Fill it in: Database", "Connect Linear", "Open Here"]) {
      expect(screen.getByRole("button", { name })).toHaveProperty("disabled", true);
    }
    isSlow = true;
    main.connections = [...main.connections, untrusted("Tokens")];
    await act(async () => answer.resolve(answered([added(tokens)])));
    await user.click(screen.getByRole("button", { name: "Back to Connections" }));
    await user.click(screen.getByRole("button", { name: "Add unlisted app" }));
    const form = screen.getByRole("heading", { level: 1 });
    const title = form.textContent;
    await act(async () => listed.resolve(null));
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(title);
    await user.click(screen.getByRole("button", { name: "Back to Connections" }));
    expect(await screen.findByText(/^1 tool came in\./)).toBeTruthy();
  });

  it("stays on the tabs when the list could not be read, also once it can", async () => {
    let canRead = true;
    const main = { connections: [fakeConnection()] };
    const { zeke, user } = await openReview(
      {
        getConnections: () =>
          canRead ? overviewOf(main.connections) : { status: "error", message: "Not read." },
        reviewAgentSetups: () => reviewOf(tokens),
        bringInFromAgents: () => {
          canRead = false;
          main.connections = [...main.connections, untrusted("Tokens")];
          return answered([added(tokens)]);
        },
      },
      undefined,
      main,
    );
    const readAgain = () =>
      act(async () =>
        zeke.pushConnectionsNotice({
          accountId: adaAccount.id,
          workspaceId: fernhill.id,
          kind: "changed",
        }),
      );
    await user.click(await screen.findByRole("button", { name: "Check 1 command" }));
    expect(await screen.findByText("Not read.")).toBeTruthy();
    canRead = true;
    await readAgain();
    expect(await screen.findByRole("button", { name: /^Tokens/ })).toBeTruthy();
    expect(screen.queryByRole("heading", { level: 1, name: "Tokens" })).toBeNull();
    expect(await screen.findByText(/^1 tool came in\./)).toBeTruthy();
  });

  it("opens the page of the only one also when main said meanwhile that it is there", async () => {
    const reads: Array<PromiseWithResolvers<null>> = [];
    let isSlow = false;
    const main = { connections: [fakeConnection()] };
    const { zeke, user } = await openReview(
      {
        getConnections: async () => {
          if (isSlow) {
            const read = Promise.withResolvers<null>();
            reads.push(read);
            await read.promise;
          }
          return overviewOf(main.connections);
        },
        reviewAgentSetups: () => reviewOf(tokens),
        bringInFromAgents: () => {
          isSlow = true;
          main.connections = [...main.connections, untrusted("Tokens")];
          return answered([added(tokens)]);
        },
      },
      undefined,
      main,
    );
    await user.click(await screen.findByRole("button", { name: "Check 1 command" }));
    await waitFor(() => expect(reads).toHaveLength(1));
    act(() =>
      zeke.pushConnectionsNotice({
        accountId: adaAccount.id,
        workspaceId: fernhill.id,
        kind: "changed",
      }),
    );
    expect(reads).toHaveLength(2);
    for (const read of reads) await act(async () => read.resolve(null));
    expect(await screen.findByRole("heading", { level: 1, name: "Tokens" })).toBeTruthy();
  });

  it("says how many to untick when more are ticked than can come in", async () => {
    const many = Array.from({ length: 101 }, (_, index) => found(`Tool ${index}`));
    const { user } = await openReview({ reviewAgentSetups: () => reviewOf(...many) });
    const check = await screen.findByRole("button", { name: "Check 101 commands" });
    expect(check).toHaveProperty("disabled", true);
    const why = document.getElementById(check.getAttribute("aria-describedby") ?? "");
    expect(why?.textContent).toBe("At most 100 can come in. Untick 1 first.");
    await user.click(await box("Tool 7"));
    expect(check).toHaveProperty("disabled", false);
    expect(check.textContent).toBe("Check 100 commands");
  });

  it("fills in the form for one that lacks a value, only for its own project", async () => {
    const { user, callsTo } = await openReview({
      reviewAgentSetups: () => reviewOf(database),
      reviewLocalServer: () => ({ status: "error", message: "Not now." }),
    });
    await user.click(await screen.findByRole("button", { name: "Fill it in: Database" }));
    await screen.findByText("Something is missing in this command");
    expect(screen.getByText(/^Left out: DATABASE_URL\./)).toBeTruthy();
    const only = screen.getByRole("radio", { name: "Only in Website" });
    await waitFor(() => expect(only.getAttribute("aria-checked")).toBe("true"));
    await user.click(screen.getByRole("button", { name: /^Check/ }));
    await waitFor(() => expect(callsTo("reviewLocalServer")).toHaveLength(1));
    expect(JSON.stringify(callsTo("reviewLocalServer")[0]?.args)).toMatch(
      /pg-reader@3\.1\.0.*DATABASE_URL.*p-website/,
    );
    await user.click(screen.getByRole("button", { name: "Bring in tools you already use" }));
    expect(await group("Need something first")).toBeTruthy();
  });

  it("asks where a tool goes when none of its own projects is there any more", async () => {
    const { user, callsTo } = await openReview({
      reviewAgentSetups: () => reviewOf({ ...database, projectIds: ["p-gone"] }),
      reviewLocalServer: () => ({ status: "error", message: "Not now." }),
    });
    await user.click(await screen.findByRole("button", { name: "Fill it in: Database" }));
    const checkout = await screen.findByRole("radio", { name: "Only in Checkout" });
    const check = screen.getByRole("button", { name: "Check the command" });
    expect(screen.queryByRole("radio", { checked: true })).toBeNull();
    expect(check).toHaveProperty("disabled", true);
    await user.click(checkout);
    await user.click(check);
    expect(callsTo("reviewLocalServer")[0]?.args[2]).toMatchObject({ projectIds: ["p-checkout"] });
  });

  it("keeps a tool to its own projects also when it is added the other way", async () => {
    const { user, callsTo } = await openReview({
      reviewAgentSetups: () => reviewOf(database),
      startConnecting: () => answered(null),
    });
    await user.click(await screen.findByRole("button", { name: "Fill it in: Database" }));
    await user.click(await screen.findByRole("tab", { name: "From a link" }));
    await user.type(
      await screen.findByRole("textbox", { name: "Link" }),
      "https://db.fernhill.example/mcp",
    );
    await user.click(screen.getByRole("button", { name: "Check" }));
    expect(callsTo("startConnecting")[0]?.args[3]).toMatchObject({
      candidateId: database.candidateId,
    });
  });

  it("says beforehand that an app which got a key may have no sign-in Zeke can use", () => {
    const withKey = { leftOut: [{ kind: "header", name: "X-API-Key" }] } as const;
    const noKeys = "Zeke can’t use keys, but you can try signing in instead.";
    expect(wordsFor({ ...rota, ...withKey })).toContain(noKeys);
    expect(wordsFor({ ...rota, ...withKey })).toContain("Left out: X-API-Key.");
    expect(wordsFor(rota)).not.toContain(noKeys);
    // It is known of a listed one that it has one.
    expect(wordsFor({ ...linear, ...withKey })).not.toContain(noKeys);
  });

  it("gives an unlisted app's link to the form, and connects nothing by itself", async () => {
    const { user, callsTo } = await openReview({ reviewAgentSetups: () => reviewOf(rota) });
    await user.click(await screen.findByRole("button", { name: "Connect Rota" }));
    expect(await screen.findByRole("textbox", { name: "Link" })).toHaveProperty(
      "value",
      "https://rota.fernhill.example/mcp",
    );
    expect(callsTo("startConnecting")).toHaveLength(0);
    expect(callsTo("bringInFromAgents")).toHaveLength(0);
  });

  it("connects an app that is only in some projects for those alone, and says so", async () => {
    const only = { projectIds: ["p-website"] };
    const { user, callsTo } = await openReview(
      {
        reviewAgentSetups: () =>
          reviewOf(
            { ...linear, ...only },
            { ...rota, ...only },
            { ...remote("Hook", ""), ...only, needs: ["sign_in", "values"], canImport: false },
          ),
        startConnecting: () => answered(null),
      },
      [],
    );
    expect(await screen.findAllByText(/ Only in Website\./)).toHaveLength(3);
    await user.click(screen.getByRole("button", { name: "Connect Linear" }));
    const dialog = await screen.findByRole("dialog", { name: "Connect Linear" });
    expect(within(dialog).getByText(/Agents will use it only in Website\./)).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Open Linear" }));
    const targets = () => callsTo("startConnecting").map(({ args }) => args[3]);
    expect(targets()).toEqual([
      { kind: "app", appId: "linear", access: "all", candidateId: linear.candidateId },
    ]);
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));

    for (const [button, url, candidateId] of [
      ["Connect Rota", "https://rota.fernhill.example/mcp", "found-Rota"],
      ["Add its link: Hook", "https://hook.fernhill.example/mcp", "found-Hook"],
    ] as const) {
      await user.click(await screen.findByRole("button", { name: button }));
      const field = await screen.findByRole("textbox", { name: "Link" });
      expect(screen.getByText(/Agents will use it only in Website\./)).toBeTruthy();
      await user.clear(field);
      await user.type(field, url);
      await user.click(screen.getByRole("button", { name: "Check" }));
      expect(targets().at(-1)).toEqual({ kind: "link", url, candidateId });
      await user.click(screen.getByRole("button", { name: "Bring in tools you already use" }));
    }
  });

  it("says which file it could not read, and shows it", async () => {
    const { user, callsTo } = await openReview({
      reviewAgentSetups: () =>
        answered({
          candidates: [],
          problems: [{ provider: "codex", file: "~/.codex/config.toml", problem: "broken" }],
        }),
      showAgentSetup: () => ({ status: "error", message: "It is gone." }),
    });
    expect(await screen.findByText("There is a mistake in ~/.codex/config.toml.")).toBeTruthy();
    expect(screen.queryByText("Nothing to bring in to your projects")).toBeNull();
    await user.click(screen.getByRole("button", { name: /^Show ~\/\.codex/ }));
    expect((await screen.findByRole("alert")).textContent).toBe("It is gone.");
    expect(callsTo("showAgentSetup")[0]?.args[2]).toBe("~/.codex/config.toml");
  });

  it("says nothing of an older file once a newer one showed", async () => {
    const older = Promise.withResolvers<ConnectionsAnswer<null>>();
    const { user } = await openReview({
      reviewAgentSetups: () =>
        answered({
          candidates: [],
          problems: [
            { provider: "codex", file: "~/.codex/config.toml", problem: "broken" },
            { provider: "claude-code", file: "~/.claude.json", problem: "broken" },
          ],
        }),
      showAgentSetup: (_account, _workspace, file) =>
        file === "~/.codex/config.toml" ? older.promise : answered(null),
    });
    await user.click(await screen.findByRole("button", { name: /^Show ~\/\.codex/ }));
    await user.click(screen.getByRole("button", { name: /^Show ~\/\.claude/ }));
    await act(async () => older.resolve({ status: "error", message: "It is gone." }));
    expect(screen.queryByText("It is gone.")).toBeNull();
  });

  it("says when it could not look, and gives the focus back at the end", async () => {
    let answer: ConnectionsAnswer<ConnectionImportReview> = { status: "error", message: "No." };
    const { user } = await openReview({ reviewAgentSetups: () => answer });
    expect((await screen.findByRole("alert")).textContent).toBe("No.");
    answer = reviewOf();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Nothing to bring in to your projects")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Back to Connections" }));
    await waitFor(() =>
      expect(focused()).toBe(screen.getByRole("button", { name: "Bring in tools" })),
    );
  });
});

describe("A connection that an agent also has by itself", () => {
  it("says where, and that Zeke's rules don't count there", async () => {
    const { user, callsTo } = await openConnections({
      findOwnCopies: () => answered([{ connectionId: "connection-linear", source: inCodex }]),
      showAgentSetup: () => answered(null),
    });
    await user.click(screen.getByRole("tab", { name: /^Connected/ }));
    await user.click(await screen.findByRole("button", { name: /^Linear/ }));
    const own = within(await group("Also set up outside Zeke"));
    expect(own.getByText("Codex has its own Linear")).toBeTruthy();
    expect(own.getByText(/Blocking a tool here doesn’t block it there/)).toBeTruthy();
    await user.click(own.getByRole("button", { name: /^Show me where/ }));
    expect(callsTo("findOwnCopies")[0]?.args[2]).toEqual({
      kind: "connection",
      connectionId: "connection-linear",
    });
    expect(callsTo("showAgentSetup")[0]?.args[2]).toBe("~/.codex/config.toml");
  });

  it("looks again when main says that something changed", async () => {
    let copies: ReadonlyArray<{ connectionId: string; source: ConnectionImportSource }> = [];
    const { zeke, user, callsTo } = await openConnections({
      findOwnCopies: () => answered(copies),
    });
    await user.click(screen.getByRole("tab", { name: /^Connected/ }));
    await user.click(await screen.findByRole("button", { name: /^Linear/ }));
    await waitFor(() => expect(callsTo("findOwnCopies")).toHaveLength(1));
    copies = [{ connectionId: "connection-linear", source: inCodex }];
    act(() =>
      zeke.pushConnectionsNotice({
        accountId: adaAccount.id,
        workspaceId: fernhill.id,
        kind: "changed",
      }),
    );
    expect(await screen.findByText("Codex has its own Linear")).toBeTruthy();
  });

  it("looks for it once the connection is used in this workspace", async () => {
    const away = { ...fakeConnection(), workspaceIds: ["w-other"] };
    const main = { connections: [away] };
    const { user, callsTo } = await openConnections(
      {
        findOwnCopies: () => answered([{ connectionId: away.connectionId, source: inCodex }]),
        setConnectionWorkspaces: (_account, _workspace, _id, workspaceIds) => {
          const nowHere = { ...away, workspaceIds: [...workspaceIds] };
          main.connections = [nowHere];
          return answered(nowHere);
        },
      },
      main.connections,
      main,
    );
    await user.click(screen.getByRole("tab", { name: /^Connected/ }));
    await user.click(await screen.findByRole("button", { name: /^Linear/ }));
    await user.click(await screen.findByRole("button", { name: /workspaces/i }));
    expect(callsTo("findOwnCopies")).toHaveLength(0);
    const dialog = within(await screen.findByRole("dialog"));
    await user.click(dialog.getByRole("checkbox", { name: fernhill.name }));
    await user.click(dialog.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Codex has its own Linear")).toBeTruthy();
  });
});
