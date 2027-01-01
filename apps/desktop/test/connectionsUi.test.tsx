// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { WorkspacesViewEncoded } from "@zeke/shared";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type {
  ConnectingUpdate,
  ConnectionActivityPage,
  ConnectionActivityView,
  ConnectionEncoded,
  ConnectionsAnswer,
  ConnectionSuggestionReason,
  ConnectionSuggestions,
  FoundApp,
} from "../src/connectionsIpc.ts";
import { connectionDirectory } from "../src/connectionDirectory.ts";
import { App } from "../src/renderer/App.tsx";
import { wantConnectionPage } from "../src/renderer/lib/connectionsPlace.ts";
import { withRuleChange } from "../src/renderer/lib/useConnectionChanges.ts";
import { useDialogSave } from "../src/renderer/lib/useDialogSave.ts";
import { useLateRefusal } from "../src/renderer/lib/useLateRefusal.ts";
import { type ConnectionsScope, useConnections } from "../src/renderer/lib/useConnections.ts";
import {
  answered,
  type ConnectionsAnswers,
  fakeConnection,
  fakeTool,
  fingerprintOf,
  linearApp,
  linearTools,
  overviewOf,
} from "./fakeConnections.ts";
import { adaAccount, emptyView, installDialogShims, stubZeke } from "./fakeZeke.tsx";

installDialogShims();

// The settings load on first use, which can take longer than a test waits.
beforeAll(() => import("../src/renderer/components/connections/connections-settings.tsx"));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const fernhill = { id: "w-fernhill", name: "Fernhill Labs", role: "owner" } as const;
const marlow = { id: "w-marlow", name: "Marlow Studio", role: "member" } as const;
const scope = { accountId: adaAccount.id, workspaceId: fernhill.id };

const workspaces: WorkspacesViewEncoded = {
  _tag: "WorkspacesView",
  accounts: [{ accountId: adaAccount.id, status: "loaded", workspaces: [fernhill, marlow] }],
  selected: scope,
  notice: null,
};
const view = { ...emptyView, accounts: [adaAccount] };

const openSettings = async (connections?: ConnectionsAnswers) => {
  const zeke = stubZeke({
    view,
    workspaces,
    answerWorkspaces: {
      selectWorkspace: { ...workspaces, selected: { ...scope, workspaceId: marlow.id } },
    },
    ...(connections === undefined ? {} : { connections }),
  });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole("heading", { level: 2, name: fernhill.name });
  act(() => zeke.pushOpenSettings("general"));
  const sections = await screen.findByRole("navigation", { name: "Settings sections" });
  return { zeke, user, sections };
};

type Change = (connection: ConnectionEncoded) => ConnectionEncoded;

/** Main, whose saved connections the calls change as it would. */
const mainWith = (first: ReadonlyArray<ConnectionEncoded> = []) => {
  const main = { connections: [...first] };
  const save = (id: string, change: Change): ConnectionsAnswer<ConnectionEncoded> => {
    const before = main.connections.find((one) => one.connectionId === id);
    if (before === undefined) return { status: "ended" };
    const after = change(before);
    main.connections = main.connections.map((one) => (one === before ? after : one));
    return answered(after);
  };
  const answers = {
    getConnections: () => overviewOf(main.connections),
    startConnecting: () => answered(null),
    openConnectingPage: () => answered(null),
    cancelConnecting: () => answered(null),
    setConnectionRule: (_account, _workspace, id, change) =>
      save(id, (one) => withRuleChange(one, change)),
    readConnection: (_account, _workspace, id) => save(id, (one) => one),
    setConnectionWorkspaces: (_account, _workspace, id, workspaceIds) =>
      save(id, (one) => ({ ...one, workspaceIds })),
    setConnectionOnInNewThreads: (_account, _workspace, id, isOn) =>
      save(id, (one) => ({ ...one, isOnInNewThreads: isOn })),
    setConnectionStillAsks: (_account, _workspace, id, isOn) =>
      save(id, (one) => ({ ...one, stillAsksInFullAccess: isOn })),
    tryConnectionAgain: (_account, _workspace, id) =>
      save(id, (one) => ({ ...one, status: "ready" })),
    disconnectConnection: (_account, _workspace, id) => {
      main.connections = main.connections.filter((one) => one.connectionId !== id);
      return answered(null);
    },
  } satisfies ConnectionsAnswers;
  return { main, answers };
};

const openConnections = async (answers: ConnectionsAnswers) => {
  const opened = await openSettings(answers);
  await opened.user.click(
    await within(opened.sections).findByRole("button", { name: "Connections" }),
  );
  await screen.findByRole("tab", { name: /^Discover/ });
  /** What main says of the attempt the window started last. */
  const pushUpdate = (update: ConnectingUpdate) => {
    const started = opened.zeke.connectionCalls.findLast((call) => call.name === "startConnecting");
    act(() =>
      opened.zeke.pushConnectionsNotice({
        ...scope,
        kind: "connecting",
        attemptId: String(started?.args[2]),
        update,
      }),
    );
  };
  const callsTo = (name: string) => opened.zeke.connectionCalls.filter((one) => one.name === name);
  return { ...opened, pushUpdate, callsTo };
};

const openDialog = async (answers: ConnectionsAnswers) => {
  const opened = await openConnections(answers);
  await opened.user.click(await screen.findByRole("button", { name: "Connect Linear" }));
  const dialog = await screen.findByRole("dialog", { name: "Connect Linear" });
  return { ...opened, dialog };
};

const openPage = async (answers: ConnectionsAnswers) => {
  const opened = await openConnections(answers);
  await opened.user.click(screen.getByRole("button", { name: "Add unlisted app" }));
  await screen.findByRole("heading", { level: 1, name: "Add an app that isn’t listed" });
  const link = screen.getByRole("textbox", { name: "Link" });
  await opened.user.type(link, "https://rota.fernhill.example/mcp");
  await opened.user.click(screen.getByRole("button", { name: "Check" }));
  return { ...opened, link };
};

const awaiting = {
  appId: "untried",
  name: "Untried",
  state: { kind: "awaiting_check" },
} as const;

const suggestionsFor = (reason: ConnectionSuggestionReason): ConnectionSuggestions => ({
  projectId: "checkout",
  apps: [{ appId: "linear", reason }],
});
const suggesting = (reason: ConnectionSuggestionReason) => ({
  getConnectionSuggestions: () => answered(suggestionsFor(reason)),
  getConnectionProjects: () => answered([{ projectId: "checkout", name: "Checkout" }]),
});

const rejected = () => Promise.reject(new Error("no handler"));
const focused = () => document.activeElement;

describe("Settings while connections are off", () => {
  it("shows no section, in Settings or by its name", async () => {
    const { zeke, sections } = await openSettings();
    await waitFor(() => expect(zeke.connectionCalls.length).toBeGreaterThan(0));
    expect(within(sections).queryByRole("button", { name: "Connections" })).toBeNull();
    act(() => zeke.pushOpenSettings("connections"));
    expect(await screen.findByRole("main", { name: "General" })).toBeTruthy();
    expect(screen.queryByRole("tab", { name: /^Discover/ })).toBeNull();
    expect(new Set(zeke.connectionCalls.map((call) => call.name))).toEqual(
      new Set(["getConnections"]),
    );
  });

  it("looks through nothing while they are on and Settings is closed", async () => {
    const zeke = stubZeke({ view, workspaces, connections: mainWith().answers });
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: fernhill.name });
    await waitFor(() => expect(zeke.connectionCalls.length).toBeGreaterThan(0));
    expect(zeke.connectionCalls.some((call) => call.name === "getConnectionSuggestions")).toBe(
      false,
    );
  });
});

describe("The connections of the workspace on screen", () => {
  it("stay when something that began in the workspace before asks to read them again", async () => {
    const zeke = stubZeke({
      view,
      workspaces,
      connections: {
        getConnections: (_accountId, workspaceId) =>
          workspaceId === marlow.id
            ? overviewOf([fakeConnection()])
            : { status: "error", message: "Another workspace is open." },
      },
    });
    const there = { ...scope, workspaceId: marlow.id };
    const first: { at: ConnectionsScope } = { at: scope };
    const { result, rerender } = renderHook(({ at }: typeof first) => useConnections(at, false), {
      initialProps: first,
    });
    const reloadBefore = result.current.reload;
    rerender({ at: there });
    await waitFor(() => expect(result.current.overview?.connections).toHaveLength(1));
    const asked = zeke.connectionCalls.length;
    await act(async () => {
      await reloadBefore();
    });
    expect(result.current.overview?.connections).toHaveLength(1);
    expect(result.current.error).toBeNull();
    expect(zeke.connectionCalls).toHaveLength(asked);
  });
});

describe("Settings without a workspace", () => {
  it("has no Connections, and shows General in its place", async () => {
    const { zeke } = await openConnections(mainWith().answers);
    act(() =>
      zeke.pushWorkspaces({
        ...workspaces,
        accounts: [{ accountId: adaAccount.id, status: "loaded", workspaces: [] }],
        selected: null,
      }),
    );
    act(() => zeke.pushOpenSettings("connections"));
    expect(await screen.findByRole("main", { name: "General" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Connections" })).toBeNull();
  });
});

describe("Finding an app", () => {
  it("lists the apps by what they are for, and finds one by its name", async () => {
    const { user } = await openConnections(mainWith([fakeConnection()]).answers);
    const planning = await screen.findByRole("region", { name: "Plan and write" });
    expect(within(planning).getAllByRole("listitem")).toHaveLength(2);
    expect(within(planning).getByText("Connected")).toBeTruthy();
    const search = screen.getByRole("searchbox", { name: "Search apps, or what you want done" });
    await user.type(search, "file a bug");
    const found = screen.getByRole("list", { name: "Apps found" });
    expect(within(found).getAllByRole("listitem")).toHaveLength(1);
    expect(within(found).getByRole("button", { name: /^Linear/ })).toBeTruthy();
    expect(within(found).getByText("Connected")).toBeTruthy();
    const said = within(screen.getByRole("tabpanel")).getByRole("status");
    expect(said.textContent).toBe("1 app found");
    await user.clear(search);
    expect(said.textContent).toBe("");
    await user.type(search, "rota");
    expect(said.textContent).toBe("No apps found");
    expect(screen.getByText("No app matches “rota”")).toBeTruthy();
  });

  it("finds a connected app that isn’t listed, and connected ones by what they are for", async () => {
    const rota = fakeConnection({ connectionId: "rota", appId: null, name: "Team rota" });
    const { user } = await openConnections(mainWith([fakeConnection(), rota]).answers);
    const search = await screen.findByRole("searchbox", {
      name: "Search apps, or what you want done",
    });
    await user.type(search, "rota");
    const found = screen.getByRole("list", { name: "Apps found" });
    expect(within(found).getByRole("button", { name: "Team rota" })).toBeTruthy();
    await user.click(screen.getByRole("tab", { name: /^Connected/ }));
    await user.type(screen.getByRole("searchbox", { name: "Search your apps" }), "issues");
    expect(screen.getByRole("button", { name: /^Linear/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Team rota/ })).toBeNull();
    await user.clear(screen.getByRole("searchbox", { name: "Search your apps" }));
    expect(screen.getByRole("button", { name: /^Team rota/ })).toBeTruthy();
  });

  it("finds a connected app also when one that isn’t connected fits the words better", async () => {
    const stripe = fakeConnection({ connectionId: "stripe", appId: "stripe", name: "Stripe" });
    const { user } = await openConnections({
      ...mainWith([stripe]).answers,
      getConnections: () => overviewOf([stripe], connectionDirectory),
    });
    await user.click(await screen.findByRole("tab", { name: /^Connected/ }));
    const search = screen.getByRole("searchbox", { name: "Search your apps" });
    await user.type(search, "customer refund requests");
    expect(screen.getByRole("button", { name: /^Stripe/ })).toBeTruthy();
  });

  it("suggests apps for the project with the reason, once a visit", async () => {
    const { user, callsTo } = await openConnections({
      ...mainWith().answers,
      ...suggesting({ kind: "pasted_links", count: 6 }),
    });
    const group = await screen.findByRole("region", { name: "Suggested for Checkout" });
    expect(
      within(group).getByText("You pasted six Linear links in this project this week"),
    ).toBeTruthy();
    expect(within(group).getByText(/^Worked out on this computer/)).toBeTruthy();
    // It is in one place only.
    expect(screen.getAllByRole("button", { name: "Connect Linear" })).toHaveLength(1);
    await user.type(screen.getByRole("searchbox"), "whiteboard");
    expect(screen.queryByRole("region", { name: "Suggested for Checkout" })).toBeNull();
    await user.clear(screen.getByRole("searchbox"));
    await user.click(screen.getByRole("button", { name: /^Linear/ }));
    await user.click(await screen.findByRole("button", { name: "Back to Connections" }));
    await waitFor(() => expect(focused()?.textContent).toMatch(/^Linear/));
    expect(callsTo("getConnectionSuggestions")).toHaveLength(1);
  });

  it("says what a project needs an app for, and nothing of one that can’t be opened", async () => {
    const answers = { ...mainWith().answers, ...suggesting({ kind: "package" }) };
    await openConnections(answers);
    const group = await screen.findByRole("region", { name: "Suggested for Checkout" });
    expect(within(group).getByText("Checkout works with Linear")).toBeTruthy();
    cleanup();
    await openConnections({ ...answers, getConnectionProjects: () => answered([]) });
    const unnamed = await screen.findByRole("region", { name: "Suggested for you" });
    expect(within(unnamed).getByText(linearApp.summary)).toBeTruthy();
    expect(screen.queryByText(/works with Linear/)).toBeNull();
  });

  it("shows the apps without suggestions that take too long, and does not add them later", async () => {
    const late = Promise.withResolvers<ConnectionsAnswer<ConnectionSuggestions>>();
    const { callsTo } = await openConnections({
      ...mainWith().answers,
      ...suggesting({ kind: "package" }),
      getConnectionSuggestions: () => late.promise,
    });
    expect(await screen.findByRole("button", { name: "Connect Linear" })).toBeTruthy();
    const before = callsTo("getConnectionProjects").length;
    await act(async () => {
      late.resolve(answered(suggestionsFor({ kind: "package" })));
      await late.promise;
    });
    expect(screen.queryByRole("region", { name: "Suggested for Checkout" })).toBeNull();
    expect(callsTo("getConnectionProjects")).toHaveLength(before);
  });

  it("asks nothing more for suggestions once the page is gone", async () => {
    const late = Promise.withResolvers<ConnectionsAnswer<ConnectionSuggestions>>();
    const { callsTo } = await openConnections({
      ...mainWith().answers,
      ...suggesting({ kind: "package" }),
      getConnectionSuggestions: () => late.promise,
    });
    await waitFor(() => expect(callsTo("getConnectionSuggestions")).toHaveLength(1));
    const before = callsTo("getConnectionProjects").length;
    cleanup();
    await act(async () => {
      late.resolve(answered(suggestionsFor({ kind: "package" })));
      await late.promise;
    });
    expect(callsTo("getConnectionProjects")).toHaveLength(before);
  });

  it("asks again for suggestions when somebody left before they came", async () => {
    const late = Promise.withResolvers<ConnectionsAnswer<ConnectionSuggestions>>();
    const answers = [late.promise, answered(suggestionsFor({ kind: "package" }))];
    const { user, callsTo } = await openConnections({
      ...mainWith().answers,
      ...suggesting({ kind: "package" }),
      getConnectionSuggestions: () => answers.shift() ?? answered(null),
    });
    await waitFor(() => expect(callsTo("getConnectionSuggestions")).toHaveLength(1));
    await user.click(screen.getByRole("tab", { name: /^Connected/ }));
    await user.click(screen.getByRole("tab", { name: /^Discover/ }));
    expect(await screen.findByRole("region", { name: "Suggested for Checkout" })).toBeTruthy();
  });

  it.each([
    ["gives the focus to a row that comes after the page", false],
    ["leaves the focus where somebody put it before the row came", true],
  ])("%s", async (_, movesOn) => {
    const late = Promise.withResolvers<ConnectionsAnswer<ConnectionSuggestions | null>>();
    wantConnectionPage(scope, fakeConnection().connectionId);
    const { user } = await openSettings({
      ...mainWith([fakeConnection()]).answers,
      getConnectionSuggestions: () => late.promise,
    });
    await user.click(screen.getByRole("button", { name: "Connections" }));
    await user.click(await screen.findByRole("button", { name: "Back to Connections" }));
    const title = screen.getByRole("heading", { level: 1, name: "Connections" });
    expect(focused()).toBe(title);
    if (movesOn) act(() => screen.getByRole("searchbox").focus());
    await act(async () => {
      late.resolve(answered(null));
      await late.promise;
    });
    await screen.findByRole("region", { name: "Plan and write" });
    const row = screen.getByRole("button", { name: /^Linear/ });
    expect(focused()).toBe(movesOn ? screen.getByRole("searchbox") : row);
  });

  it("shows what agents could do with one, and gives the focus back", async () => {
    const { user } = await openConnections(mainWith().answers);
    await user.click(await screen.findByRole("button", { name: /^Linear/ }));
    const title = await screen.findByRole("heading", { level: 1, name: "Linear" });
    await waitFor(() => expect(focused()).toBe(title));
    expect(screen.getByText("Look things up")).toBeTruthy();
    expect(screen.getByText("issues, projects and comments")).toBeTruthy();
    expect(screen.getByText("Allowed")).toBeTruthy();
    expect(screen.getByText("Create and update")).toBeTruthy();
    expect(screen.getByText("Delete")).toBeTruthy();
    expect(screen.getAllByText("Asks you first")).toHaveLength(2);
    await user.click(screen.getByRole("button", { name: "Back to Connections" }));
    await waitFor(() => expect(focused()?.textContent).toMatch(/^Linear/));
  });

  it("says that nothing is connected, and leads back to the apps", async () => {
    const { user } = await openConnections(mainWith().answers);
    await user.click(screen.getByRole("tab", { name: /^Connected/ }));
    expect(await screen.findByText("Give your agents the apps you work in")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Find an app" }));
    expect(await screen.findByRole("button", { name: "Connect Linear" })).toBeTruthy();
  });

  it("says that an app was checked only when somebody did", async () => {
    const { user } = await openConnections({
      ...mainWith().answers,
      getConnections: () => overviewOf([], [linearApp, { ...linearApp, ...awaiting }]),
    });
    await user.click(await screen.findByRole("button", { name: /^Linear/ }));
    expect(screen.getByText(/checked by Zeke in/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Back to Connections" }));
    await user.click(await screen.findByRole("button", { name: /^Untried/ }));
    expect(screen.getByText("Made by Linear")).toBeTruthy();
    expect(screen.queryByText(/checked by Zeke in/)).toBeNull();
  });

  it("says why the apps could not be read, and tries again", async () => {
    let works = false;
    const { user } = await openConnections({
      getConnections: () =>
        works ? overviewOf([]) : { status: "error", message: "Zeke could not load this." },
    });
    expect((await screen.findByRole("alert")).textContent).toBe("Zeke could not load this.");
    works = true;
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: "Connect Linear" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the apps and says so when main does not answer, and tries again", async () => {
    let works = true;
    const { zeke } = await openConnections({
      getConnections: () => (works ? overviewOf([]) : Promise.reject(new Error("no answer"))),
    });
    await screen.findByRole("button", { name: "Connect Linear" });
    works = false;
    act(() => zeke.pushConnectionsNotice({ ...scope, kind: "changed" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Zeke could not load this. Try again in a moment.",
    );
    expect(screen.getByRole("button", { name: "Connect Linear" })).toBeTruthy();
    works = true;
    act(() => zeke.pushConnectionsNotice({ ...scope, kind: "changed" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it("keeps its place in another workspace, whose apps take a moment", async () => {
    const { user, callsTo } = await openConnections({
      getConnections: (_account, workspaceId) =>
        workspaceId === fernhill.id ? overviewOf([]) : new Promise(() => undefined),
    });
    await screen.findByRole("button", { name: "Connect Linear" });
    await user.click(screen.getByRole("button", { name: /^Switch workspace/ }));
    await user.click(await screen.findByRole("option", { name: /^Marlow Studio/ }));
    expect(screen.queryByRole("button", { name: "Connect Linear" })).toBeNull();
    // The region is there before its words, or nobody hears them.
    const loading = within(screen.getByRole("tabpanel")).getByRole("status");
    expect(loading.textContent).toBe("");
    await waitFor(() => expect(loading.textContent).toBe("Loading…"));
    expect(screen.getByRole("tab", { name: "Discover" })).toBeTruthy();
    // Read once, though Settings is open and the workspace another.
    expect(callsTo("getConnections").filter((call) => call.args[1] === marlow.id)).toHaveLength(1);
  });

  it("says when this computer is offline", async () => {
    await openConnections(mainWith().answers);
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    act(() => void window.dispatchEvent(new Event("offline")));
    expect(screen.getByText("You’re offline")).toBeTruthy();
    online.mockReturnValue(true);
    act(() => void window.dispatchEvent(new Event("online")));
    expect(screen.queryByText("You’re offline")).toBeNull();
  });
});

describe("Connecting an app", () => {
  it("asks how much, waits for the browser, and shows who is signed in", async () => {
    const { main, answers } = mainWith();
    const { user, dialog, pushUpdate, callsTo } = await openDialog(answers);
    await user.click(within(dialog).getByRole("radio", { name: "Look up only" }));
    await user.click(within(dialog).getByRole("button", { name: "Open Linear" }));
    expect(callsTo("startConnecting")[0]?.args).toEqual([
      scope.accountId,
      scope.workspaceId,
      expect.stringMatching(/^[0-9a-f-]{36}$/),
      { kind: "app", appId: "linear", access: "read" },
    ]);
    pushUpdate({ step: "browser" });
    const waiting = await screen.findByRole("heading", { name: "Finish in your browser" });
    await waitFor(() => expect(focused()).toBe(waiting));
    await user.click(within(dialog).getByRole("button", { name: "Open the page again" }));
    expect(callsTo("openConnectingPage")).toHaveLength(1);

    const connection = fakeConnection();
    main.connections.push(connection);
    pushUpdate({ step: "connected", connection });
    await screen.findByRole("heading", { name: "Linear is connected" });
    expect(within(dialog).getByText("maya@fernhill.example")).toBeTruthy();
    const writing = within(dialog).getByRole("radiogroup", { name: "Create and update" });
    expect(within(writing).getByRole("radio", { name: "Ask" })).toHaveProperty("checked", true);
    await user.click(within(writing).getByRole("radio", { name: "Block" }));
    await waitFor(() => expect(main.connections[0]?.rules.groups.write).toBe("block"));
    await user.click(within(dialog).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // Nothing is left to cancel, and the app says it is connected.
    expect(callsTo("cancelConnecting")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "Connect Linear" })).toBeNull();
    expect(screen.getByText("Connected", { selector: "li span" })).toBeTruthy();
  });

  it("waits for the browser from the first press on, and keeps the focus", async () => {
    const { user, dialog, pushUpdate, callsTo } = await openDialog(mainWith().answers);
    await user.click(within(dialog).getByRole("button", { name: "Open Linear" }));
    const waiting = within(dialog).getByRole("heading", { name: "Finish in your browser" });
    expect(within(dialog).queryByRole("button", { name: "Open Linear" })).toBeNull();
    expect(focused()).toBe(waiting);
    // The page opening is no other step: the focus stays where the person took it.
    act(() => within(dialog).getByRole("button", { name: "Cancel" }).focus());
    pushUpdate({ step: "browser" });
    expect(focused()).toBe(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(callsTo("startConnecting")).toHaveLength(1);
  });

  it("hears nothing of its attempt from another workspace", async () => {
    const { zeke, user, dialog, callsTo } = await openDialog(mainWith().answers);
    await user.click(within(dialog).getByRole("button", { name: "Open Linear" }));
    act(() =>
      zeke.pushConnectionsNotice({
        ...scope,
        workspaceId: marlow.id,
        kind: "connecting",
        attemptId: String(callsTo("startConnecting")[0]?.args[2]),
        update: { step: "connected", connection: fakeConnection() },
      }),
    );
    expect(within(dialog).queryByRole("heading", { name: "Linear is connected" })).toBeNull();
  });

  it("takes Space on the rule already chosen as an answer", async () => {
    const { user, dialog, pushUpdate, callsTo } = await openDialog(mainWith().answers);
    await user.click(within(dialog).getByRole("button", { name: "Open Linear" }));
    pushUpdate({ step: "connected", connection: fakeConnection() });
    const writing = await within(dialog).findByRole("radiogroup", { name: "Create and update" });
    // Alone: a browser makes no click of Space on a checked radio, and user-event does.
    fireEvent.keyDown(within(writing).getByRole("radio", { name: "Ask" }), { key: " " });
    await waitFor(() => expect(callsTo("setConnectionRule")).toHaveLength(1));
    expect(callsTo("setConnectionRule")[0]?.args[3]).toMatchObject({ rule: "ask" });
  });

  it("ends the attempt when the person cancels, and gives the focus back", async () => {
    const { user, dialog, pushUpdate, callsTo } = await openDialog(mainWith().answers);
    await user.click(within(dialog).getByRole("button", { name: "Open Linear" }));
    pushUpdate({ step: "browser" });
    await user.click(await within(dialog).findByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(callsTo("cancelConnecting")).toHaveLength(1));
    expect(callsTo("cancelConnecting")[0]?.args[2]).toBe(callsTo("startConnecting")[0]?.args[2]);
    await waitFor(() => expect(focused()?.getAttribute("aria-label")).toBe("Connect Linear"));
  });

  it("says when the person did not agree, and starts again", async () => {
    const { user, dialog, pushUpdate, callsTo } = await openDialog(mainWith().answers);
    await user.click(within(dialog).getByRole("button", { name: "Open Linear" }));
    pushUpdate({ step: "stopped", reason: "declined" });
    expect(await screen.findByRole("heading", { name: "Linear isn’t connected" })).toBeTruthy();
    expect(
      within(dialog).getByText("Linear didn’t get your agreement. Nothing was saved."),
    ).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(callsTo("startConnecting")).toHaveLength(2));
    expect(callsTo("startConnecting")[0]?.args[2]).not.toBe(callsTo("startConnecting")[1]?.args[2]);
  });

  it("offers a request to send when an admin has to agree", async () => {
    const { user, dialog, pushUpdate } = await openDialog(mainWith().answers);
    await user.click(within(dialog).getByRole("button", { name: "Open Linear" }));
    pushUpdate({ step: "stopped", reason: "needs_admin" });
    await user.click(await within(dialog).findByRole("button", { name: "Copy the request" }));
    expect(await navigator.clipboard.readText()).toContain("connect to Linear");
  });

  it("says what main says when it could not start", async () => {
    const { user, dialog } = await openDialog({
      ...mainWith().answers,
      startConnecting: () => ({ status: "error", message: "You are in another workspace now." }),
    });
    await user.click(within(dialog).getByRole("button", { name: "Open Linear" }));
    expect(await within(dialog).findByText("You are in another workspace now.")).toBeTruthy();
  });

  it("waits for nothing when main does not answer, and ends what may have begun", async () => {
    const { user, dialog, callsTo } = await openDialog({
      ...mainWith().answers,
      startConnecting: () => Promise.reject(new Error("no answer")),
    });
    await user.click(within(dialog).getByRole("button", { name: "Open Linear" }));
    expect(
      await within(dialog).findByText("Zeke could not start that. Try again in a moment."),
    ).toBeTruthy();
    expect(callsTo("cancelConnecting")[0]?.args[2]).toBe(callsTo("startConnecting")[0]?.args[2]);
  });

  it("takes a rule back when main does not save it", async () => {
    const { user, dialog, pushUpdate } = await openDialog({
      ...mainWith().answers,
      setConnectionRule: () => ({ status: "error", message: "Zeke could not save that." }),
    });
    await user.click(within(dialog).getByRole("button", { name: "Open Linear" }));
    pushUpdate({ step: "connected", connection: fakeConnection() });
    const writing = await within(dialog).findByRole("radiogroup", { name: "Create and update" });
    await user.click(within(writing).getByRole("radio", { name: "Allow" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe(
      "Zeke could not save that.",
    );
    expect(within(writing).getByRole("radio", { name: "Ask" })).toHaveProperty("checked", true);
  });
});

/** Linear connected, its rule for writing set to Block, and main yet to answer. */
const blockWriting = async () => {
  const saves: Array<PromiseWithResolvers<ConnectionsAnswer<ConnectionEncoded>>> = [];
  const opened = await openDialog({
    ...mainWith().answers,
    setConnectionRule: () => {
      const save = Promise.withResolvers<ConnectionsAnswer<ConnectionEncoded>>();
      saves.push(save);
      return save.promise;
    },
  });
  const { user, dialog, pushUpdate } = opened;
  await user.click(within(dialog).getByRole("button", { name: "Open Linear" }));
  pushUpdate({ step: "connected", connection: fakeConnection() });
  const writing = await within(dialog).findByRole("radiogroup", { name: "Create and update" });
  await user.click(within(writing).getByRole("radio", { name: "Block" }));
  await waitFor(() => expect(saves).toHaveLength(1));
  const answer = (at: number, given: ConnectionsAnswer<ConnectionEncoded>) =>
    act(async () => saves[at]?.resolve(given));
  return { ...opened, writing, saves, answer };
};

describe("Leaving the dialog while a rule is being saved", () => {
  const refused = { status: "error", message: "Zeke could not save that." } as const;
  const ways = [
    ["Done", "{Enter}"],
    ["Escape", "{Escape}"],
  ] as const;

  it.each(ways)(
    "stays open with %s when main refuses, and closes the next time",
    async (_, key) => {
      const { user, dialog, writing, answer } = await blockWriting();
      const done = within(dialog).getByRole("button", { name: "Done" });
      act(() => done.focus());
      await user.keyboard(key);
      expect(screen.queryByRole("dialog")).toBe(dialog);
      expect(done.textContent).toBe("Saving…");
      expect(within(dialog).getByRole("status").textContent).toBe("Saving…");
      expect(focused()).toBe(done);
      await answer(0, refused);
      expect(within(dialog).getByRole("alert").textContent).toBe(refused.message);
      expect(within(writing).getByRole("radio", { name: "Ask" })).toHaveProperty("checked", true);
      expect(done.textContent).toBe("Done");
      await user.keyboard(key);
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    },
  );

  it.each(ways)(
    "stays open when %s is pressed again once the first of two saves is refused",
    async (_, key) => {
      const { user, dialog, writing, saves, answer } = await blockWriting();
      await user.click(within(writing).getByRole("radio", { name: "Allow" }));
      act(() => within(dialog).getByRole("button", { name: "Done" }).focus());
      await user.keyboard(key);
      await answer(0, refused);
      await user.keyboard(key);
      await waitFor(() => expect(saves).toHaveLength(2));
      await answer(1, answered(fakeConnection()));
      expect(screen.queryByRole("dialog")).toBe(dialog);
      expect(within(dialog).getByRole("alert").textContent).toBe(refused.message);
      expect(within(dialog).getByRole("button", { name: "Done" })).toBeTruthy();
    },
  );

  it.each(ways)("lets the person leave with %s when main takes long to answer", async (way) => {
    const { dialog } = await blockWriting();
    const button = within(dialog).getByRole("button", { name: "Done" });
    const press = () =>
      way === "Done" ? fireEvent.click(button) : fireEvent.keyDown(button, { key: "Escape" });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    press();
    act(() => void vi.advanceTimersByTime(4_900));
    press();
    expect(button.textContent).toBe("Saving…");
    act(() => void vi.advanceTimersByTime(200));
    vi.useRealTimers();
    expect(within(dialog).getByRole("status").textContent).toMatch(/^Still saving/);
    expect(within(dialog).queryByRole("alert")).toBeNull();
    press();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it.each(ways)("closes with %s once every rule is saved", async (_, key) => {
    const { user, dialog, writing, saves, answer } = await blockWriting();
    act(() => within(dialog).getByRole("button", { name: "Done" }).focus());
    await user.keyboard(key);
    // Another choice while it waits is waited for too.
    await user.click(within(writing).getByRole("radio", { name: "Allow" }));
    await answer(0, answered(fakeConnection()));
    await waitFor(() => expect(saves).toHaveLength(2));
    expect(screen.queryByRole("dialog")).toBe(dialog);
    await answer(1, answered(fakeConnection()));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});

describe("Adding an app by its link", () => {
  const rota: FoundApp = {
    name: "Rota",
    host: "rota.fernhill.example",
    accountLabel: "maya@fernhill.example",
    tools: [fakeTool("find_shift", "read"), fakeTool("swap_shift", "write")],
  };

  it("finds it, starts everything at Ask, and adds it with the person's choices", async () => {
    const { main, answers } = mainWith();
    const added = fakeConnection({ connectionId: "rota", appId: null, name: "Team rota" });
    const { user, pushUpdate, callsTo } = await openPage({
      ...answers,
      addLinkedApp: () => {
        main.connections.push(added);
        return answered(added);
      },
    });
    expect(callsTo("startConnecting")[0]?.args[3]).toEqual({
      kind: "link",
      url: "https://rota.fernhill.example/mcp",
    });
    pushUpdate({ step: "found", app: rota });
    expect((await screen.findByText(/signed in as/)).textContent).toBe(
      "rota.fernhill.example · signed in as maya@fernhill.example",
    );
    const find = screen.getByRole("radiogroup", { name: "Find shift" });
    expect(within(find).getByRole("radio", { name: "Ask" })).toHaveProperty("checked", true);
    await user.click(within(find).getByRole("radio", { name: "Allow" }));
    await user.click(screen.getByRole("button", { name: "Rename" }));
    await user.clear(screen.getByRole("textbox", { name: "Name" }));
    await user.type(screen.getByRole("textbox", { name: "Name" }), "Team rota{Enter}");
    await user.click(screen.getByRole("button", { name: "Add app" }));
    expect(await screen.findByText("Team rota is connected.")).toBeTruthy();
    expect(callsTo("addLinkedApp")[0]?.args[3]).toEqual({
      name: "Team rota",
      tools: rota.tools.map(({ name, fingerprint }, index) => ({
        name,
        fingerprint,
        rule: index === 0 ? "allow" : "ask",
      })),
    });
    expect(callsTo("cancelConnecting")).toHaveLength(0);
    expect(screen.getByRole("tab", { name: /^Connected\s*1$/ }).ariaSelected).toBe("true");
  });

  it("can be cancelled before main answers that it began to check again", async () => {
    const answers: Array<Promise<ConnectionsAnswer<null>>> = [Promise.resolve(answered(null))];
    const { user, pushUpdate, callsTo } = await openPage({
      ...mainWith().answers,
      startConnecting: () => answers.pop() ?? new Promise(() => undefined),
    });
    pushUpdate({ step: "stopped", reason: "declined" });
    await user.click(
      within(screen.getByRole("main")).getAllByRole("button", { name: "Check again" })[1]!,
    );
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(callsTo("cancelConnecting")).toHaveLength(1);
  });

  it("keeps the focus somewhere while its buttons come and go", async () => {
    const { user, link, pushUpdate } = await openPage(mainWith().answers);
    // The attribute would take the focus away in a browser, though not in jsdom.
    const check = screen.getByRole<HTMLButtonElement>("button", { name: "Check again" });
    expect(focused()).toBe(check);
    expect([check.disabled, check.ariaDisabled]).toEqual([false, "true"]);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(focused()).toBe(link);
    await user.click(check);
    pushUpdate({ step: "browser" });
    act(() => screen.getByRole("button", { name: "Open the page again" }).focus());
    pushUpdate({ step: "stopped", reason: "declined" });
    expect(focused()).toBe(link);
    await user.click(
      within(screen.getByRole("main")).getAllByRole("button", { name: "Check again" })[1]!,
    );
    expect(focused()).toBe(link);
    // Nobody's focus is taken from where it is.
    const back = screen.getByRole("button", { name: "Back to Connections" });
    act(() => back.focus());
    pushUpdate({ step: "found", app: rota });
    expect(focused()).toBe(back);
  });

  it("marks what the app hides in its words, and saves the name as it was read", async () => {
    const { user, pushUpdate, callsTo } = await openPage({
      ...mainWith().answers,
      addLinkedApp: () => answered(fakeConnection()),
    });
    pushUpdate({
      step: "found",
      app: {
        ...rota,
        name: `Ro\u202Eta${"!".repeat(95)}`,
        accountLabel: "maya\u200B@fernhill.example",
        tools: [
          fakeTool("find_shift", "read", {
            title: "Find\u3164shift",
            description: "Looks\u2066 it up",
          }),
        ],
      },
    });
    const shownName = `Ro[U+202E]ta${"!".repeat(88)}`;
    for (const words of [
      shownName,
      "maya[U+200B]@fernhill.example",
      "Find[U+3164]shift",
      "Looks[U+2066] it up",
    ]) {
      // On its own, so its direction never reaches the words beside it.
      expect((await screen.findByText(words)).tagName).toBe("BDI");
    }
    expect(screen.getByRole("radiogroup", { name: "Find[U+3164]shift" })).toBeTruthy();
    expect(screen.getByText(`Zeke found ${shownName}.`)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Add app" }));
    await waitFor(() => expect(callsTo("addLinkedApp")).toHaveLength(1));
    expect(callsTo("addLinkedApp")[0]?.args[3]).toMatchObject({ name: shownName });
  });

  it("says how it goes in a region that was there before, with no buttons in it", async () => {
    const { zeke, user } = await openConnections(mainWith().answers);
    await user.click(screen.getByRole("button", { name: "Add unlisted app" }));
    const page = screen.getByRole("main");
    const region = within(page).getByRole("status");
    expect(region.textContent).toBe("");
    await user.type(screen.getByRole("textbox", { name: "Link" }), "https://rota.example/mcp");
    await user.click(screen.getByRole("button", { name: "Check" }));
    expect(region.textContent).toMatch(/^Looking at the link/);
    const started = zeke.connectionCalls.findLast((call) => call.name === "startConnecting");
    act(() =>
      zeke.pushConnectionsNotice({
        ...scope,
        kind: "connecting",
        attemptId: String(started?.args[2]),
        update: { step: "stopped", reason: "nothing_answered" },
      }),
    );
    expect(region.textContent).toMatch(/^Nothing answered there/);
    expect(within(region).queryByRole("button")).toBeNull();
  });

  it("leaves why the page did not open with the attempt it was about", async () => {
    const { user, pushUpdate } = await openPage({
      ...mainWith().answers,
      openConnectingPage: () => ({ status: "error", message: "Zeke could not open it." }),
    });
    pushUpdate({ step: "browser" });
    await user.click(screen.getByRole("button", { name: "Open the page again" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Zeke could not open it.");
    pushUpdate({ step: "stopped", reason: "declined" });
    await user.click(
      within(screen.getByRole("main")).getAllByRole("button", { name: "Check again" })[0]!,
    );
    pushUpdate({ step: "browser" });
    expect(screen.queryByText("Zeke could not open it.")).toBeNull();
    expect(screen.getByText("Sign in there and agree. Zeke carries on by itself.")).toBeTruthy();
  });

  it("says that the app is added in a region that was there before", async () => {
    const added = Promise.withResolvers<ConnectionsAnswer<ConnectionEncoded>>();
    const { user, pushUpdate } = await openPage({
      ...mainWith().answers,
      addLinkedApp: () => added.promise,
    });
    pushUpdate({ step: "found", app: rota });
    await user.click(await screen.findByRole("button", { name: "Add app" }));
    const wereEmpty = new Set<Element>();
    const watcher = new MutationObserver(() => {
      for (const region of document.querySelectorAll('[role="status"]')) {
        if (region.textContent === "") wereEmpty.add(region);
      }
    });
    watcher.observe(document.body, { childList: true, subtree: true });
    await act(async () => {
      added.resolve(answered(fakeConnection({ name: "Rota" })));
      await added.promise;
    });
    const region = await screen.findByText("Rota is connected.");
    watcher.disconnect();
    expect(region.getAttribute("role")).toBe("status");
    expect(wereEmpty.has(region)).toBe(true);
  });

  it("shows among the connected apps whatever was searched for before", async () => {
    const { main, answers } = mainWith();
    const added = fakeConnection({ connectionId: "rota", appId: null, name: "Team planner" });
    const { user, pushUpdate } = await openConnections({
      ...answers,
      addLinkedApp: () => {
        main.connections = [added];
        return answered(added);
      },
    });
    await user.type(await screen.findByRole("searchbox", { name: /^Search apps/ }), "shifts");
    await user.click(
      within(screen.getByRole("tabpanel")).getByRole("button", { name: "Add unlisted app" }),
    );
    await user.type(screen.getByRole("textbox", { name: "Link" }), "https://rota.example/mcp");
    await user.click(screen.getByRole("button", { name: "Check" }));
    pushUpdate({ step: "found", app: rota });
    await user.click(await screen.findByRole("button", { name: "Add app" }));
    expect(await screen.findByText("Team planner")).toBeTruthy();
    expect(screen.getByRole("searchbox", { name: "Search your apps" })).toHaveProperty("value", "");
  });

  it("is added once however often the button is pressed, and not at all once the link changes", async () => {
    const added = Promise.withResolvers<ConnectionsAnswer<ConnectionEncoded>>();
    const { user, link, pushUpdate, callsTo } = await openPage({
      ...mainWith().answers,
      addLinkedApp: () => added.promise,
    });
    pushUpdate({ step: "found", app: rota });
    const add = await screen.findByRole("button", { name: "Add app" });
    // Both before React can draw anything in between.
    act(() => {
      add.click();
      add.click();
    });
    await user.dblClick(add);
    act(() => add.focus());
    await user.keyboard("{Enter} ");
    expect(callsTo("addLinkedApp")).toHaveLength(1);
    await user.type(link, "2");
    // Main takes away what this cancel finds saved.
    expect(callsTo("cancelConnecting")[0]?.args[2]).toBe(callsTo("addLinkedApp")[0]?.args[2]);
    await act(async () => added.resolve(answered(fakeConnection({ name: "Rota" }))));
    expect(screen.queryByText("Rota is connected.")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("changes nothing of what was sent until main answers, and keeps the focus", async () => {
    const added = Promise.withResolvers<ConnectionsAnswer<ConnectionEncoded>>();
    const { user, pushUpdate } = await openPage({
      ...mainWith().answers,
      addLinkedApp: () => added.promise,
    });
    pushUpdate({ step: "found", app: rota });
    const add = await screen.findByRole("button", { name: "Add app" });
    const find = screen.getByRole("radiogroup", { name: "Find shift" });
    await user.click(add);
    expect(focused()).toBe(add);
    await user.click(within(find).getByRole("radio", { name: "Allow" }));
    expect(within(find).getByRole("radio", { name: "Ask" })).toHaveProperty("checked", true);
    await user.click(screen.getByRole("button", { name: "Rename" }));
    expect(screen.queryByRole("textbox", { name: "Name" })).toBeNull();
    await act(async () => added.resolve({ status: "error", message: "Zeke could not save that." }));
    expect(screen.getByRole("alert").textContent).toBe("Zeke could not save that.");
    await user.click(within(find).getByRole("radio", { name: "Allow" }));
    expect(within(find).getByRole("radio", { name: "Allow" })).toHaveProperty("checked", true);
    await user.click(screen.getByRole("button", { name: "Rename" }));
    expect(screen.getByRole("textbox", { name: "Name" })).toBeTruthy();
  });

  it("forgets what it found once the link is another one", async () => {
    const { user, link, pushUpdate, callsTo } = await openPage(mainWith().answers);
    pushUpdate({ step: "found", app: rota });
    await screen.findByRole("button", { name: "Add app" });
    await user.type(link, "2");
    expect(screen.queryByRole("button", { name: "Add app" })).toBeNull();
    expect(callsTo("cancelConnecting")).toHaveLength(1);
  });

  it.each([
    ["nothing_answered", "Nothing answered there", 2],
    ["not_an_app", "No app agents can use there", 2],
    ["needs_key", "This app needs a pasted key", 1],
    ["declined", "This app isn’t added", 2],
  ] as const)("says why a link does not work: %s", async (reason, words, waysToCheck) => {
    const { pushUpdate } = await openPage(mainWith().answers);
    pushUpdate({ step: "stopped", reason });
    expect(await screen.findByText(words)).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Check again" })).toHaveLength(waysToCheck);
  });
});

const openConnected = async (answers: ConnectionsAnswers) => {
  const opened = await openConnections(answers);
  await opened.user.click(screen.getByRole("tab", { name: /^Connected/ }));
  return opened;
};

const openLinear = async (answers: ConnectionsAnswers) => {
  const opened = await openConnected(answers);
  await opened.user.click(await screen.findByRole("button", { name: /^Linear/ }));
  await screen.findByRole("heading", { level: 1, name: "Linear" });
  await screen.findByRole("region", { name: "Where it works" });
  return opened;
};

const pickerOf = (name: string) => screen.getByRole("radiogroup", { name });
const chosenIn = (name: string) =>
  within(pickerOf(name))
    .getAllByRole<HTMLInputElement>("radio")
    .find((radio) => radio.checked)
    ?.closest("label")?.textContent;
const ruleIn = (name: string, rule: string) =>
  within(pickerOf(name)).getByRole("radio", { name: rule });

const paper = fakeConnection({
  connectionId: "connection-paper",
  appId: "paper",
  name: "Paper",
  accountLabel: null,
  lastUsedAt: null,
});

describe("The connected apps", () => {
  it("puts those that wait for the person first, with what helps", async () => {
    const { main, answers } = mainWith([
      fakeConnection(),
      { ...paper, status: "unreachable" },
      fakeConnection({ connectionId: "notion", name: "Notion", status: "signed_out" }),
      fakeConnection({
        connectionId: "sentry",
        name: "Sentry",
        tools: [
          ...linearTools,
          fakeTool("one", "read", { state: "new" }),
          fakeTool("two", "write", { state: "new" }),
        ],
      }),
    ]);
    const { user, callsTo } = await openConnected(answers);
    const waiting = await screen.findByRole("region", { name: "Needs you" });
    expect(within(waiting).getAllByRole("listitem")).toHaveLength(3);
    expect(
      within(waiting).getByText("Two new tools. They stay blocked until you look at them."),
    ).toBeTruthy();
    const working = screen.getByRole("region", { name: "Working" });
    expect(
      within(working).getByText("maya@fernhill.example · looks up, asks before changes"),
    ).toBeTruthy();

    await user.click(within(waiting).getByRole("button", { name: "Try Paper again" }));
    expect(await within(working).findByText("Paper")).toBeTruthy();
    expect(within(working).getByText("Looks up, asks before changes")).toBeTruthy();
    expect(main.connections.find((one) => one.name === "Paper")?.status).toBe("ready");

    await user.click(within(waiting).getByRole("button", { name: "Sign in to Notion" }));
    await screen.findByRole("dialog", { name: "Finish in your browser" });
    await waitFor(() => expect(callsTo("startConnecting")).toHaveLength(1));
    expect(callsTo("startConnecting")[0]?.args[3]).toEqual({
      kind: "connection",
      connectionId: "notion",
    });
  });

  it("gives each one line once there are many, the last used first", async () => {
    const many = Array.from({ length: 8 }, (_, index) =>
      fakeConnection({
        connectionId: `app-${index}`,
        name: `App ${index}`,
        lastUsedAt:
          index === 0 ? null : new Date(Date.now() - (9 - index) * 86_400_000).toISOString(),
      }),
    );
    await openConnected(mainWith(many).answers);
    const working = await screen.findByRole("region", { name: "Working" });
    expect(within(working).getByText("Last used first")).toBeTruthy();
    const rows = within(working).getAllByRole("listitem");
    expect(rows[0]?.textContent).toContain("App 7");
    expect(rows.at(-1)?.textContent).toBe("App 0Never used");
    expect(within(working).queryByText(/looks up/)).toBeNull();
  });

  it("says where an unlisted app is, whatever it calls itself", async () => {
    const claims = fakeConnection({ appId: null, name: "Google", accountLabel: null });
    const { user } = await openConnected(mainWith([claims]).answers);
    const working = await screen.findByRole("region", { name: "Working" });
    expect(within(working).getByText(/^mcp\.linear\.example · /)).toBeTruthy();
    await user.click(within(working).getByRole("button", { name: /^Google/ }));
    await screen.findByRole("heading", { level: 1, name: "Google" });
    expect(screen.getByText(/^mcp\.linear\.example · /)).toBeTruthy();
  });

  it.each([
    ["ends_with_app", "You’ll sign in again after you quit Zeke"],
    ["unreadable", "Zeke couldn’t read your saved connections"],
  ] as const)("says how sign-ins are kept, also with none: %s", async (storage, words) => {
    await openConnected({ getConnections: () => overviewOf([], undefined, storage) });
    expect(await screen.findByText(words)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Find an app" })).toBeTruthy();
  });
});

/** The workspaces dialog of Linear, and main yet to answer what is saved there. */
const saveWorkspaces = async () => {
  const save = Promise.withResolvers<ConnectionsAnswer<ConnectionEncoded>>();
  const opened = await openLinear({
    ...mainWith([fakeConnection()]).answers,
    setConnectionWorkspaces: () => save.promise,
  });
  await opened.user.click(screen.getByRole("button", { name: "Change workspaces" }));
  const dialog = await screen.findByRole("dialog", { name: "Where Linear works" });
  return {
    ...opened,
    save,
    dialog,
    button: within(dialog).getByRole("button", { name: "Save" }),
  };
};

describe("One connection", () => {
  it("sets a group, and one tool of it, with what was on the screen", async () => {
    const { main, answers } = mainWith([fakeConnection()]);
    const { user, callsTo } = await openLinear(answers);
    expect(chosenIn("Look things up")).toBe("Allow");
    await user.click(screen.getByRole("button", { name: /^Create and update/ }));
    expect(screen.queryByRole("radiogroup", { name: "Assign issue" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Show 2 more" }));
    // The first of what it brought has the focus.
    expect(focused()).toBe(ruleIn("Set status", "Ask"));

    await user.click(ruleIn("Assign issue", "Allow"));
    expect(await screen.findByText("5 tools, set one by one")).toBeTruthy();
    expect(chosenIn("Create and update")).toBeUndefined();
    const assign = linearTools.find((tool) => tool.name === "assign_issue");
    expect(callsTo("setConnectionRule")[0]?.args[3]).toEqual({
      kind: "tool",
      tool: { name: "assign_issue", fingerprint: assign?.fingerprint },
      rule: "allow",
    });

    await user.click(ruleIn("Create and update", "Block"));
    expect(chosenIn("Assign issue")).toBe("Block");
    expect(screen.getByText("5 tools")).toBeTruthy();
    await waitFor(() => expect(main.connections[0]?.rules.tools).toEqual({}));
    expect(callsTo("setConnectionRule")[1]?.args[3]).toMatchObject({
      kind: "group",
      seen: linearTools
        .filter((tool) => tool.group === "write")
        .map(({ name, fingerprint }) => ({ name, fingerprint })),
    });
  });

  it("moves with the arrows, and never from Block round to Allow", async () => {
    const { user } = await openLinear(
      mainWith([
        fakeConnection({
          rules: { groups: { read: "allow", write: "ask", delete: "block" }, tools: {} },
        }),
      ]).answers,
    );
    act(() => ruleIn("Delete", "Block").focus());
    await user.keyboard("{ArrowRight}");
    expect(chosenIn("Delete")).toBe("Block");
    await user.keyboard("{ArrowLeft}");
    expect(chosenIn("Delete")).toBe("Ask");
    expect(focused()).toBe(ruleIn("Delete", "Ask"));
  });

  it("shows and edits groups whose reviewed tools are only in other projects", async () => {
    const multiProject = fakeConnection({
      rules: { groups: { read: "allow", write: "ask", delete: "ask" }, tools: {} },
      tools: [fakeTool("echo", "read")],
      otherReviewedTools: [{ name: "echo", group: "delete" }],
    });
    const { answers } = mainWith([multiProject]);
    const { user, callsTo } = await openLinear(answers);
    expect(screen.getByText("1 tool in other projects")).toBeTruthy();
    expect(chosenIn("Delete")).toBe("Ask");
    await user.click(ruleIn("Delete", "Block"));
    expect(chosenIn("Delete")).toBe("Block");
    expect(callsTo("setConnectionRule")[0]?.args[3]).toEqual({
      kind: "group",
      group: "delete",
      rule: "block",
      seen: [],
    });
  });

  it("keeps new tools blocked until the person answers, Block as well", async () => {
    const fresh = fakeTool("archive_project", "write", { state: "new" });
    const changed = fakeTool("get_issue", "read", {
      state: "changed",
      description: "Reads one\u202E issue and its files.",
    });
    const { main, answers } = mainWith([
      fakeConnection({
        tools: [...linearTools.filter((tool) => tool.name !== changed.name), fresh, changed],
      }),
    ]);
    const { user } = await openLinear(answers);
    const news = screen.getByRole("region", { name: "New from Linear" });
    expect(within(news).getByText("Added by Linear. Blocked until you choose.")).toBeTruthy();
    expect(within(news).getByText("Reads one[U+202E] issue and its files.")).toBeTruthy();
    expect(chosenIn("Archive project")).toBe("Block");
    expect(screen.getByText("2 tools")).toBeTruthy();
    await user.click(ruleIn("Archive project", "Block"));
    await waitFor(() =>
      expect(main.connections[0]?.tools.find((tool) => tool.name === fresh.name)?.state).toBe(
        "known",
      ),
    );
    // The row stays where the focus is.
    expect(within(news).getByText("Added by Linear. You looked at it.")).toBeTruthy();
    expect(focused()).toBe(ruleIn("Archive project", "Block"));
  });

  it("counts a tool just looked at in its group, whose rule takes its place", async () => {
    const fresh = fakeTool("archive_project", "write", { state: "new" });
    const { main, answers } = mainWith([fakeConnection({ tools: [...linearTools, fresh] })]);
    const { user } = await openLinear(answers);
    // One that still waits stays blocked whatever the group's rule, so it isn't counted.
    expect(screen.getByText("5 tools")).toBeTruthy();
    expect(chosenIn("Create and update")).toBe("Ask");
    await user.click(ruleIn("Archive project", "Block"));
    expect(await screen.findByText("6 tools, set one by one")).toBeTruthy();
    expect(chosenIn("Create and update")).toBeUndefined();
    await user.click(ruleIn("Create and update", "Allow"));
    expect(await screen.findByText("6 tools")).toBeTruthy();
    expect(chosenIn("Archive project")).toBe("Allow");
    await waitFor(() => expect(main.connections[0]?.rules.tools).toEqual({}));
  });

  it("goes on saying that a tool changed once it was looked at", async () => {
    const tools = linearTools.map((tool) =>
      tool.name === "get_issue" ? { ...tool, state: "changed" as const } : tool,
    );
    const { user } = await openLinear(mainWith([fakeConnection({ tools })]).answers);
    await user.click(ruleIn("Get issue", "Allow"));
    expect(await screen.findByText("Changed by Linear. You looked at it.")).toBeTruthy();
  });

  it("takes a change back, and frees the button, when main never answers", async () => {
    const { user } = await openLinear({
      ...mainWith([fakeConnection({ status: "unreachable" })]).answers,
      setConnectionStillAsks: rejected,
      setConnectionWorkspaces: rejected,
      tryConnectionAgain: rejected,
    });
    const asks = screen.getByRole("switch", { name: "Still ask in Full access" });
    await user.click(asks);
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Zeke could not save that. Try again in a moment.",
    );
    expect(asks.ariaChecked).toBe("false");
    const again = screen.getByRole<HTMLButtonElement>("button", { name: "Try again" });
    await user.click(again);
    expect(await screen.findByText("The app did not answer. Try again in a moment.")).toBeTruthy();
    expect(again.disabled).toBe(false);
    await user.click(screen.getByRole("button", { name: "Change workspaces" }));
    const dialog = await screen.findByRole("dialog", { name: "Where Linear works" });
    const save = within(dialog).getByRole<HTMLButtonElement>("button", { name: "Save" });
    await user.click(save);
    expect((await within(dialog).findByRole("alert")).textContent).toMatch(/^Zeke could not save/);
    expect(save.disabled).toBe(false);
  });

  it("keeps a change made while an app is tried again", async () => {
    const { main, answers } = mainWith([fakeConnection({ status: "unreachable" })]);
    const tried = Promise.withResolvers<ConnectionsAnswer<ConnectionEncoded>>();
    const { user } = await openLinear({ ...answers, tryConnectionAgain: () => tried.promise });
    const before = main.connections[0];
    if (before === undefined) throw new Error("no connection");
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await user.click(ruleIn("Delete", "Ask"));
    await waitFor(() => expect(main.connections[0]?.rules.groups.delete).toBe("ask"));
    // Main answered the retry with how it was before the change.
    await act(async () => tried.resolve(answered(before)));
    expect((await screen.findByRole("alert")).textContent).toBe("Linear still didn’t answer.");
    expect(chosenIn("Delete")).toBe("Ask");
  });

  it("reads once however often Try again is pressed before the page is there", async () => {
    const { answers } = mainWith([fakeConnection()]);
    const late = Promise.withResolvers<ConnectionsAnswer<ConnectionEncoded>>();
    const reads = [rejected, () => late.promise];
    const { user, callsTo } = await openConnected({
      ...answers,
      readConnection: (...args) => reads.shift()?.() ?? answers.readConnection(...args),
    });
    await user.click(await screen.findByRole("button", { name: /^Linear/ }));
    const again = await screen.findByRole("button", { name: "Try again" });
    await user.click(again);
    await user.click(again);
    expect(callsTo("readConnection")).toHaveLength(2);
    await act(async () => late.resolve(answered(fakeConnection())));
    expect(await screen.findByRole("region", { name: "Where it works" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows nothing of a slow read that a newer one and a choice overtook", async () => {
    const { main, answers } = mainWith([fakeConnection()]);
    const reads: Array<() => Promise<ConnectionsAnswer<ConnectionEncoded>>> = [];
    const { user, zeke, callsTo } = await openLinear({
      ...answers,
      readConnection: (...args) => reads.shift()?.() ?? answers.readConnection(...args),
    });
    const late = Promise.withResolvers<ConnectionsAnswer<ConnectionEncoded>>();
    const before = callsTo("readConnection").length;
    reads.push(() => late.promise);
    // Another name has the page read it on its own, beside what is read in turn.
    const renamed = fakeConnection({ name: "Linear 2" });
    main.connections = [renamed];
    act(() => zeke.pushConnectionsNotice({ ...scope, kind: "changed" }));
    await screen.findByRole("heading", { level: 1, name: "Linear 2" });
    await waitFor(() => expect(callsTo("readConnection")).toHaveLength(before + 2));
    await user.click(ruleIn("Delete", "Ask"));
    await waitFor(() => expect(main.connections[0]?.rules.groups.delete).toBe("ask"));
    await act(async () => late.resolve(answered(renamed)));
    expect(chosenIn("Delete")).toBe("Ask");
  });

  it("keeps a choice made while it is read again, and then says nothing of a failed read", async () => {
    const { main, answers } = mainWith([fakeConnection()]);
    const reads: Array<() => Promise<ConnectionsAnswer<ConnectionEncoded>>> = [];
    const { user, zeke, callsTo } = await openLinear({
      ...answers,
      readConnection: (...args) => reads.shift()?.() ?? answers.readConnection(...args),
    });
    const before = main.connections[0];
    if (before === undefined) throw new Error("no connection");
    reads.push(rejected);
    act(() => zeke.pushConnectionsNotice({ ...scope, kind: "changed" }));
    await screen.findByRole("alert");
    const late = Promise.withResolvers<ConnectionsAnswer<ConnectionEncoded>>();
    reads.push(() => late.promise);
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await user.click(ruleIn("Delete", "Ask"));
    await act(async () => late.resolve(answered(before)));
    await waitFor(() => expect(callsTo("setConnectionRule")).toHaveLength(1));
    await act(async () => undefined);
    expect(chosenIn("Delete")).toBe("Ask");
    expect(screen.queryByRole("alert")).toBeNull();

    reads.push(rejected);
    act(() => zeke.pushConnectionsNotice({ ...scope, kind: "changed" }));
    await screen.findByRole("alert");
    await user.click(screen.getByRole("switch", { name: "Still ask in Full access" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it.each(["disconnecting", "choosing workspaces"])(
    "leaves another app's page open when %s ends after its own page went",
    async (what) => {
      const { main, answers } = mainWith([fakeConnection(), paper]);
      const ends = Promise.withResolvers<{ status: "ended" }>();
      const { user, zeke } = await openLinear({
        ...answers,
        disconnectConnection: () => ends.promise,
        setConnectionWorkspaces: () => ends.promise,
      });
      if (what === "disconnecting") {
        await user.click(screen.getByRole("button", { name: "Disconnect" }));
        const sure = await screen.findByRole("alertdialog");
        await user.click(within(sure).getByRole("button", { name: "Disconnect" }));
      } else {
        await user.click(screen.getByRole("button", { name: "Change workspaces" }));
        const dialog = await screen.findByRole("dialog", { name: "Where Linear works" });
        await user.click(within(dialog).getByRole("checkbox", { name: marlow.name }));
        await user.click(within(dialog).getByRole("button", { name: "Save" }));
      }
      main.connections = [paper];
      act(() => zeke.pushConnectionsNotice({ ...scope, kind: "changed" }));
      await user.click(await screen.findByRole("button", { name: /^Paper/ }));
      await screen.findByRole("heading", { level: 1, name: "Paper" });
      await act(async () => ends.resolve({ status: "ended" }));
      expect(screen.getByRole("heading", { level: 1, name: "Paper" })).toBeTruthy();
      expect(screen.queryByText(/^Linear is/)).toBeNull();
    },
  );

  it("shows the tool as it is now when main refuses a choice for the one before", async () => {
    const { answers } = mainWith([fakeConnection()]);
    const now = fakeConnection({
      tools: linearTools.map((tool) =>
        tool.name === "delete_comment"
          ? {
              ...tool,
              state: "changed",
              description: "Deletes a thread.",
              fingerprint: fingerprintOf(9),
            }
          : tool,
      ),
    });
    const { user } = await openLinear({
      ...answers,
      setConnectionRule: () => ({
        status: "changed",
        message: "The app changed this tool meanwhile.",
        connection: now,
      }),
    });
    await user.click(ruleIn("Delete", "Allow"));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "The app changed this tool meanwhile.",
    );
    const news = screen.getByRole("region", { name: "New from Linear" });
    expect(within(news).getByText("Deletes a thread.")).toBeTruthy();
    // The group's row, which had the focus, is gone.
    expect(focused()).toBe(screen.getByRole("heading", { level: 1, name: "Linear" }));
    expect(chosenIn("Delete comment")).toBe("Block");
  });

  it("takes a switch back when main does not save it", async () => {
    const { user } = await openLinear({
      ...mainWith([fakeConnection()]).answers,
      setConnectionStillAsks: () => ({ status: "error", message: "Zeke could not save that." }),
    });
    const asks = screen.getByRole("switch", { name: "Still ask in Full access" });
    expect(asks.ariaChecked).toBe("false");
    await user.click(asks);
    expect((await screen.findByRole("alert")).textContent).toBe("Zeke could not save that.");
    expect(asks.ariaChecked).toBe("false");
    await user.click(screen.getByRole("switch", { name: "On in new threads" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  /** What each control asks main, by its call, and how it stands once taken back. */
  const controls = [
    ["a rule", "setConnectionRule", () => ruleIn("Delete", "Ask")],
    [
      "new threads",
      "setConnectionOnInNewThreads",
      () => screen.getByRole("switch", { name: "On in new threads" }),
    ],
    [
      "Full access",
      "setConnectionStillAsks",
      () => screen.getByRole("switch", { name: "Still ask in Full access" }),
    ],
  ] as const;
  const notSaved = { status: "error", message: "Zeke could not save that." } as const;
  const lateWords = "Your change to Linear wasn’t kept. Zeke could not save that.";

  it.each(controls)("waits at Back for %s, and stays when it is refused", async (_, call, find) => {
    const save = Promise.withResolvers<ConnectionsAnswer<ConnectionEncoded>>();
    const { user } = await openLinear({
      ...mainWith([fakeConnection()]).answers,
      [call]: () => save.promise,
    });
    await user.click(find());
    const back = screen.getByRole("button", { name: "Back to Connections" });
    await user.click(back);
    expect(screen.getByRole("heading", { level: 1, name: "Linear" })).toBeTruthy();
    expect(screen.getByText("Saving…").getAttribute("role")).toBe("status");
    await act(async () => save.resolve(notSaved));
    expect(screen.getByRole("alert").textContent).toBe(notSaved.message);
    expect(screen.queryByText("Saving…")).toBeNull();
    await user.click(back);
    expect(await screen.findByRole("tab", { name: /^Connected/ })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("goes back once the change is saved, whatever is still read", async () => {
    const { main, answers } = mainWith([fakeConnection()]);
    const save = Promise.withResolvers<ConnectionsAnswer<ConnectionEncoded>>();
    let reads = (): ReturnType<typeof answers.readConnection> | Promise<never> =>
      answers.readConnection(scope.accountId, scope.workspaceId, fakeConnection().connectionId);
    const { user, zeke } = await openLinear({
      ...answers,
      readConnection: () => reads(),
      setConnectionRule: () => save.promise,
    });
    await user.click(ruleIn("Delete", "Ask"));
    await user.click(screen.getByRole("button", { name: "Back to Connections" }));
    reads = () => new Promise<never>(() => undefined);
    act(() => zeke.pushConnectionsNotice({ ...scope, kind: "changed" }));
    await act(async () => save.resolve(answered(main.connections[0] ?? fakeConnection())));
    expect(await screen.findByRole("tab", { name: /^Connected/ })).toBeTruthy();
  });

  it.each(controls)("says outside Settings that %s was refused", async (_, call, find) => {
    const save = Promise.withResolvers<ConnectionsAnswer<ConnectionEncoded>>();
    const { user, zeke } = await openLinear({
      ...mainWith([fakeConnection()]).answers,
      [call]: () => save.promise,
    });
    await user.click(find());
    await user.click(screen.getByRole("button", { name: `Back to ${fernhill.name}` }));
    await waitFor(() => expect(screen.queryByRole("main", { name: "Linear" })).toBeNull());
    await act(async () => save.resolve(notSaved));
    expect((await screen.findByText(lateWords)).getAttribute("role")).toBe("alert");
    // Back among the apps, where it shows how they are, it has done its work.
    act(() => zeke.pushOpenSettings("connections"));
    await screen.findByRole("tab", { name: /^Connected/ });
    await waitFor(() => expect(screen.queryByText(lateWords)).toBeNull());
  });

  it("says in another section of Settings that a change was refused", async () => {
    const save = Promise.withResolvers<ConnectionsAnswer<ConnectionEncoded>>();
    const { user, sections } = await openLinear({
      ...mainWith([fakeConnection()]).answers,
      setConnectionRule: () => save.promise,
    });
    await user.click(ruleIn("Delete", "Ask"));
    await user.click(within(sections).getByRole("button", { name: "Appearance" }));
    await act(async () => save.resolve(notSaved));
    const page = screen.getByRole("main", { name: "Appearance" });
    expect(within(page).getByText(lateWords).getAttribute("role")).toBe("alert");
  });

  it.each(["choosing workspaces", "disconnecting"])(
    "says it when %s is refused after the page was left",
    async (what) => {
      const late = Promise.withResolvers<typeof notSaved>();
      const { user, zeke } = await openLinear({
        ...mainWith([fakeConnection()]).answers,
        setConnectionWorkspaces: () => late.promise,
        disconnectConnection: () => late.promise,
      });
      if (what === "disconnecting") {
        await user.click(screen.getByRole("button", { name: "Disconnect" }));
        const sure = await screen.findByRole("alertdialog");
        await user.click(within(sure).getByRole("button", { name: "Disconnect" }));
      } else {
        await user.click(screen.getByRole("button", { name: "Change workspaces" }));
        const dialog = await screen.findByRole("dialog", { name: "Where Linear works" });
        await user.click(within(dialog).getByRole("button", { name: "Save" }));
      }
      // Another workspace, such as from a notification, closes Settings with what is over it.
      act(() =>
        zeke.pushWorkspaces({ ...workspaces, selected: { ...scope, workspaceId: marlow.id } }),
      );
      await waitFor(() => expect(screen.queryByText("Where it works")).toBeNull());
      await act(async () => late.resolve(notSaved));
      expect(await screen.findByText(lateWords)).toBeTruthy();
    },
  );

  it("waits at Back from Activity too, and shows there what was refused", async () => {
    const save = Promise.withResolvers<ConnectionsAnswer<ConnectionEncoded>>();
    const { user } = await openLinear({
      ...mainWith([fakeConnection()]).answers,
      readConnectionActivity: () => answered({ entries: [], next: null }),
      setConnectionRule: () => save.promise,
    });
    await user.click(ruleIn("Delete", "Ask"));
    await user.click(screen.getByRole("tab", { name: "Activity" }));
    await user.click(screen.getByRole("button", { name: "Back to Connections" }));
    await act(async () => save.resolve(notSaved));
    expect(screen.getByRole("tab", { name: "Access" }).ariaSelected).toBe("true");
    expect(screen.getByRole("alert").textContent).toBe(notSaved.message);
  });

  it("says over Activity what was refused while it shows", async () => {
    const save = Promise.withResolvers<ConnectionsAnswer<ConnectionEncoded>>();
    const { user } = await openLinear({
      ...mainWith([fakeConnection()]).answers,
      readConnectionActivity: () => answered({ entries: [], next: null }),
      setConnectionRule: () => save.promise,
    });
    await user.click(ruleIn("Delete", "Ask"));
    await user.click(screen.getByRole("tab", { name: "Activity" }));
    await act(async () => save.resolve(notSaved));
    expect(screen.getByRole("tab", { name: "Activity" }).ariaSelected).toBe("true");
    expect(screen.getByRole("alert").textContent).toBe(notSaved.message);
    await user.click(screen.getByRole("tab", { name: "Access" }));
    expect(screen.getByRole("alert").textContent).toBe(notSaved.message);
  });

  it("shows a change that was saved while Activity shows", async () => {
    const { main, answers } = mainWith([fakeConnection()]);
    const save = Promise.withResolvers<ConnectionsAnswer<ConnectionEncoded>>();
    const { user } = await openLinear({
      ...answers,
      readConnectionActivity: () => answered({ entries: [], next: null }),
      setConnectionRule: () => save.promise,
    });
    await user.click(ruleIn("Delete", "Ask"));
    await user.click(screen.getByRole("tab", { name: "Activity" }));
    const before = main.connections[0] ?? fakeConnection();
    const groups = { ...before.rules.groups, delete: "ask" as const };
    await act(async () =>
      save.resolve(answered({ ...before, rules: { ...before.rules, groups } })),
    );
    await user.click(screen.getByRole("tab", { name: "Access" }));
    expect(chosenIn("Delete")).toBe("Ask");
  });

  it("keeps the projects open until they are saved, and says when they are not", async () => {
    const save = Promise.withResolvers<ConnectionsAnswer<ConnectionEncoded>>();
    const { user } = await openLinear({
      ...mainWith([fakeConnection()]).answers,
      getConnectionProjects: () => answered([{ projectId: "checkout", name: "Checkout" }]),
      setConnectionProjects: () => save.promise,
    });
    await user.click(screen.getByRole("button", { name: "Change projects" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await user.keyboard("{Escape}");
    await act(async () => save.resolve(notSaved));
    expect(within(dialog).getByRole("alert").textContent).toBe(notSaved.message);
  });

  it("holds the workspaces until they are saved, and says when they are not", async () => {
    const { user, save, dialog, button } = await saveWorkspaces();
    await user.click(button);
    expect(button.textContent).toBe("Saving…");
    expect(within(dialog).getByRole("status").textContent).toBe("Saving…");
    expect(focused()).toBe(button);
    const box = within(dialog).getByRole("checkbox", { name: marlow.name });
    await user.click(box);
    expect(box.ariaChecked).toBe("false");
    expect(within(dialog).queryByRole("button", { name: "Close" })).toBeNull();
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveProperty("disabled", true);
    await user.keyboard("{Escape}");
    await act(async () => save.resolve(notSaved));
    expect(within(dialog).getByRole("alert").textContent).toBe(notSaved.message);
    expect(button.textContent).toBe("Save");
    await user.click(box);
    expect(box.ariaChecked).toBe("true");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("lets go of the workspaces when main takes long, and says a refusal on the page", async () => {
    const { save, dialog, button } = await saveWorkspaces();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fireEvent.click(button);
    act(() => void vi.advanceTimersByTime(5_100));
    vi.useRealTimers();
    expect(within(dialog).getByRole("status").textContent).toMatch(/^Still saving/);
    fireEvent.keyDown(button, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await act(async () => save.resolve(notSaved));
    expect(screen.getByRole("alert").textContent).toBe(notSaved.message);
  });

  it("says a refusal elsewhere that comes just as the dialog closes", async () => {
    const save = Promise.withResolvers<string | null>();
    const onRefusedUnseen = vi.fn<(message: string) => void>();
    const { result } = renderHook(() =>
      useDialogSave<null>({
        open: true,
        onOpenChange: () => undefined,
        onSave: () => save.promise,
        onRefusedUnseen,
      }),
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    act(() => void result.current.save(null));
    act(() => void vi.advanceTimersByTime(5_100));
    vi.useRealTimers();
    await act(async () => {
      result.current.changeOpen(false);
      save.resolve("The disk is full.");
    });
    expect(onRefusedUnseen).toHaveBeenCalledExactlyOnceWith("The disk is full.");
    expect(result.current.notice).toBeNull();
  });

  it("stays when Back is pressed again once the first of two saves is refused", async () => {
    const first = Promise.withResolvers<ConnectionsAnswer<ConnectionEncoded>>();
    const second = Promise.withResolvers<ConnectionsAnswer<ConnectionEncoded>>();
    const { user } = await openLinear({
      ...mainWith([fakeConnection()]).answers,
      setConnectionRule: () => first.promise,
      setConnectionStillAsks: () => second.promise,
    });
    await user.click(ruleIn("Delete", "Ask"));
    await user.click(screen.getByRole("switch", { name: "Still ask in Full access" }));
    const back = screen.getByRole("button", { name: "Back to Connections" });
    await user.click(back);
    await act(async () => first.resolve(notSaved));
    await user.click(back);
    await act(async () => second.resolve(answered(fakeConnection())));
    expect(screen.getByRole("heading", { level: 1, name: "Linear" })).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toBe(notSaved.message);
  });

  it("leaves with Back when main takes long to answer", async () => {
    await openLinear({
      ...mainWith([fakeConnection()]).answers,
      setConnectionRule: () => new Promise(() => undefined),
    });
    fireEvent.click(ruleIn("Delete", "Ask"));
    const back = screen.getByRole("button", { name: "Back to Connections" });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fireEvent.click(back);
    act(() => void vi.advanceTimersByTime(5_100));
    vi.useRealTimers();
    expect(screen.getByText(/^Still saving/)).toBeTruthy();
    fireEvent.click(back);
    expect(await screen.findByRole("tab", { name: /^Connected/ })).toBeTruthy();
  });

  it("says nothing of saving at Back when nothing is", async () => {
    const { user } = await openLinear(mainWith([fakeConnection()]).answers);
    const said: Array<string> = [];
    const watcher = new MutationObserver((records) => {
      for (const { target } of records) said.push(target.textContent ?? "");
    });
    watcher.observe(screen.getByRole("main"), {
      childList: true,
      subtree: true,
      characterData: true,
    });
    await user.click(screen.getByRole("button", { name: "Back to Connections" }));
    await screen.findByRole("tab", { name: /^Connected/ });
    watcher.disconnect();
    expect(said.filter((words) => words.includes("Saving…"))).toEqual([]);
  });

  it("says that a rule was refused after another workspace closed the connect dialog", async () => {
    const { zeke, answer } = await blockWriting();
    act(() =>
      zeke.pushWorkspaces({ ...workspaces, selected: { ...scope, workspaceId: marlow.id } }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await answer(0, notSaved);
    expect(await screen.findByText(lateWords)).toBeTruthy();
  });

  it("marks what an app hides in its name, and keeps each account's refusal for it", () => {
    const first: { account: string } = { account: "ada" };
    const { result, rerender } = renderHook(({ account }) => useLateRefusal(account), {
      initialProps: first,
    });
    act(() => result.current.say("Ro\u202Eta", "Try again."));
    expect(result.current.notice).toBe("Your change to Ro[U+202E]ta wasn’t kept. Try again.");
    rerender({ account: "grace" });
    expect(result.current.notice).toBeNull();
    act(() => result.current.clear());
    rerender({ account: "ada" });
    expect(result.current.notice).toMatch(/^Your change/);
    act(() => result.current.clear());
    expect(result.current.notice).toBeNull();
  });

  it("works in the workspaces picked, at least one", async () => {
    const { main, answers } = mainWith([fakeConnection()]);
    const { user } = await openLinear(answers);
    await user.click(screen.getByRole("button", { name: "Change workspaces" }));
    const dialog = await screen.findByRole("dialog", { name: "Where Linear works" });
    await user.click(within(dialog).getByRole("checkbox", { name: fernhill.name }));
    expect(within(dialog).getByText(/^Pick at least one/)).toBeTruthy();
    await user.click(within(dialog).getByRole("checkbox", { name: marlow.name }));
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(main.connections[0]?.workspaceIds).toEqual([marlow.id]));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() =>
      expect(focused()).toBe(screen.getByRole("button", { name: "Change workspaces" })),
    );
  });

  it("signs in with another account without asking how much again", async () => {
    const { main, answers } = mainWith([fakeConnection()]);
    const { user, callsTo, pushUpdate } = await openLinear(answers);
    await user.click(screen.getByRole("button", { name: "Switch account" }));
    await waitFor(() => expect(callsTo("startConnecting")).toHaveLength(1));
    const other = fakeConnection({ accountLabel: "ops@fernhill.example" });
    main.connections = [other];
    pushUpdate({ step: "connected", connection: other });
    await user.click(await screen.findByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByText("ops@fernhill.example")).toBeTruthy();
  });

  it("disconnects once the person is sure, and says so", async () => {
    const { main, answers } = mainWith([fakeConnection()]);
    const { user } = await openLinear(answers);
    await user.click(screen.getByRole("button", { name: "Disconnect" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Disconnect Linear?" });
    await user.click(within(dialog).getByRole("button", { name: "Disconnect" }));
    expect(await screen.findByText("Linear is disconnected.")).toBeTruthy();
    expect(main.connections).toEqual([]);
    expect(await screen.findByText("Give your agents the apps you work in")).toBeTruthy();
  });

  it("goes back to the list when the connection is gone", async () => {
    const { main, answers } = mainWith([fakeConnection()]);
    const { user } = await openLinear(answers);
    main.connections = [];
    await user.click(ruleIn("Delete", "Ask"));
    expect(await screen.findByText("Linear is not connected any more.")).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Connected" })).toBeTruthy();
  });

  it("shows a tool that agents can't take as such, with nothing to choose", async () => {
    const odd = fakeTool("merge_issues", "write", { state: "new", isUnusable: true });
    const { user } = await openLinear(
      mainWith([fakeConnection({ tools: [odd, ...linearTools] })]).answers,
    );
    expect(screen.queryByRole("region", { name: "New from Linear" })).toBeNull();
    await user.click(screen.getByRole("button", { name: /^Create and update/ }));
    const row = screen.getByText("Merge issues").closest("li");
    expect(row?.textContent).toContain("Agents can’t use this");
    expect(screen.queryByRole("radiogroup", { name: "Merge issues" })).toBeNull();
  });

  it("takes a tool from the new ones once agents can't use it any more", async () => {
    const fresh = fakeTool("merge_issues", "write", { state: "new" });
    const { main, answers } = mainWith([fakeConnection({ tools: [fresh, ...linearTools] })]);
    const { user } = await openLinear(answers);
    expect(screen.getByRole("region", { name: "New from Linear" })).toBeTruthy();
    main.connections = main.connections.map((one) => ({
      ...one,
      tools: one.tools.map((tool) =>
        tool.name === fresh.name
          ? { ...tool, isUnusable: true, fingerprint: fingerprintOf(9) }
          : tool,
      ),
    }));
    await user.click(ruleIn("Delete", "Ask"));
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "New from Linear" })).toBeNull(),
    );
    expect(screen.getByText("6 tools")).toBeTruthy();
  });

  it("keeps the focus when Show more brings only tools that agents can't use", async () => {
    const odd = fakeTool("zip_issues", "write", { isUnusable: true });
    const three = linearTools.filter((tool) => tool.group === "write").slice(0, 3);
    const { user } = await openLinear(
      mainWith([fakeConnection({ tools: [...three, odd] })]).answers,
    );
    await user.click(screen.getByRole("button", { name: /^Create and update/ }));
    await user.click(screen.getByRole("button", { name: "Show 1 more" }));
    expect(focused()).toBe(screen.getByText("Zip issues").closest("li"));
  });

  it("groups an unlisted app's tools too, showing all 500 once asked for", async () => {
    const tools = Array.from({ length: 500 }, (_, index) => fakeTool(`tool_${index}`, "write"));
    const { user } = await openLinear(mainWith([fakeConnection({ appId: null, tools })]).answers);
    expect(screen.getByRole("radiogroup", { name: "Create and update" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: /^Create and update/ }));
    const section = screen.getByRole("region", { name: "What agents may do" });
    expect(section.querySelectorAll("[role=radiogroup]")).toHaveLength(4);
    await user.click(screen.getByRole("button", { name: "Show 497 more" }));
    expect(section.querySelectorAll("[role=radiogroup]")).toHaveLength(501);
  });
});

const did = (
  activityId: string,
  more: Partial<ConnectionActivityView> = {},
): ConnectionActivityView => ({
  activityId,
  toolName: "create_issue",
  title: `Create ${activityId}`,
  group: "write",
  outcome: "approved",
  failure: null,
  provider: "claude-code",
  thread: { chatId: "chat-1", title: "Double charges" },
  startedAt: new Date().toISOString(),
  ...more,
});
const endOf = (activityId: string) => ({
  ...scope,
  kind: "activity_ended" as const,
  end: {
    connectionId: "connection-linear",
    activityId,
    outcome: "approved" as const,
    failure: null,
  },
});
const linesShown = () =>
  [...document.querySelectorAll<HTMLElement>("[data-activity]")].map(
    ({ dataset }) => dataset.activity,
  );
const openActivity = async (answers: ConnectionsAnswers) => {
  const opened = await openLinear({ ...mainWith([fakeConnection()]).answers, ...answers });
  act(() => screen.getByRole("tab", { name: "Access" }).focus());
  await opened.user.keyboard("{ArrowRight}");
  expect(screen.getByRole("tab", { name: "Activity" }).ariaSelected).toBe("true");
  return opened;
};

describe("What agents did", () => {
  it("brings older lines only when asked, and goes on from the first of them", async () => {
    const cursor = { startedAt: new Date().toISOString(), activityId: "one" };
    const { user, callsTo } = await openActivity({
      readConnectionActivity: (_account, _workspace, _id, before) =>
        answered(
          before === null
            ? { entries: [did("one")], next: cursor }
            : { entries: [did("two")], next: null },
        ),
    });
    expect(await screen.findByRole("button", { name: /Create one/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Create two/ })).toBeNull();
    act(() => screen.getByRole("button", { name: "Show older" }).focus());
    await user.keyboard("{Enter}");
    const older = await screen.findByRole("button", { name: /Create two/ });
    expect(focused()).toBe(older);
    expect(screen.queryByRole("button", { name: "Show older" })).toBeNull();
    expect(callsTo("readConnectionActivity").map(({ args }) => args[3])).toEqual([null, cursor]);
  });

  it("opens a line with the keyboard, and links to no thread that is gone", async () => {
    const { user } = await openActivity({
      readConnectionActivity: () =>
        answered({
          entries: [did("one"), did("two", { outcome: "unknown", thread: null })],
          next: null,
        }),
    });
    act(() => screen.getByRole("button", { name: /Create two/ }).focus());
    await user.keyboard("{Enter}");
    expect(screen.getByText(/^It may or may not have gone through/)).toBeTruthy();
    expect(screen.getByText("Claude Code in a deleted thread")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Show the thread" })).toBeNull();
    await user.keyboard("{Shift>}{Tab}{/Shift}{Enter}");
    await user.click(screen.getByRole("button", { name: "Show the thread" }));
    // Out of Settings.
    await waitFor(() =>
      expect(screen.queryByRole("navigation", { name: "Settings sections" })).toBeNull(),
    );
  });

  it("clears it once the person is sure, and says why it could not be read", async () => {
    let works = false;
    let entries = [did("one")];
    const { user, callsTo } = await openActivity({
      readConnectionActivity: () =>
        works
          ? answered({ entries, next: null })
          : { status: "error", message: "Zeke could not load this." },
      clearConnectionActivity: () => {
        entries = [];
        return answered(null);
      },
    });
    expect((await screen.findByRole("alert")).textContent).toBe("Zeke could not load this.");
    works = true;
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await user.click(await screen.findByRole("button", { name: "Clear activity" }));
    expect(callsTo("clearConnectionActivity")).toHaveLength(0);
    const dialog = await screen.findByRole("alertdialog", { name: "Clear Linear’s activity?" });
    await user.click(within(dialog).getByRole("button", { name: "Clear activity" }));
    expect(await screen.findByText(/^Nothing yet/)).toBeTruthy();
    await waitFor(() =>
      expect(focused()).toBe(screen.getByRole("heading", { level: 1, name: "Linear" })),
    );
  });

  it("says so when main never answers a read or a clear, and can try again", async () => {
    let works = false;
    const { user } = await openActivity({
      readConnectionActivity: async () => {
        if (!works) throw new Error("gone");
        return answered({ entries: [did("one")], next: null });
      },
      clearConnectionActivity: () => Promise.reject(new Error("gone")),
    });
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Zeke could not load this. Try again in a moment.",
    );
    works = true;
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await user.click(await screen.findByRole("button", { name: "Clear activity" }));
    const dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Clear activity" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe(
      "Zeke could not clear that. Try again in a moment.",
    );
  });

  type Page = ConnectionsAnswer<ConnectionActivityPage>;
  const cursor = { startedAt: new Date().toISOString(), activityId: "one" };
  const failed: Page = { status: "error", message: "Zeke could not load this." };
  const older: Page = answered({ entries: [did("two")], next: null });
  /** The first page at once; the ones after it, and after a clear, as the test says. */
  const openPaged = async (first: () => Page) => {
    const waiting: Array<(answer: Page) => void> = [];
    const opened = await openActivity({
      readConnectionActivity: (_account, _workspace, _id, before) =>
        before === null ? first() : new Promise<Page>((resolve) => void waiting.push(resolve)),
      clearConnectionActivity: () => answered(null),
    });
    await screen.findByRole("button", { name: /Create one/ });
    act(() => screen.getByRole("button", { name: "Show older" }).focus());
    await opened.user.keyboard("{Enter}");
    expect(waiting).toHaveLength(1);
    const answer = (nth: number, page: Page) => act(async () => waiting[nth]?.(page));
    return { ...opened, waiting, answer };
  };
  const firstPage: Page = answered({ entries: [did("one")], next: cursor });

  it("says how a call under way ended as main tells it, and leaves the rest as it is", async () => {
    const going = [did("going", { outcome: "under_way" }), did("other", { outcome: "under_way" })];
    const { user, zeke, callsTo, answer } = await openPaged(() =>
      answered({ entries: [did("one"), ...going], next: cursor }),
    );
    await answer(0, older);
    const line = screen.getByRole("button", { name: /Create going/ });
    await user.click(line);
    expect(line.textContent).toContain("Under way");
    const reads = callsTo("readConnectionActivity").length;
    const end = { connectionId: "connection-linear", outcome: "failed", failure: null } as const;
    act(() => {
      zeke.pushConnectionsNotice({
        ...scope,
        kind: "activity_ended",
        end: { ...end, activityId: "going" },
      });
      zeke.pushConnectionsNotice({
        ...scope,
        workspaceId: "w-other",
        kind: "activity_ended",
        end: { ...end, activityId: "other" },
      });
    });
    expect(line.textContent).toContain("Failed");
    expect(screen.getByRole("button", { name: /Create other/ }).textContent).toContain("Under way");
    expect(focused()).toBe(line);
    expect(line.ariaExpanded ?? line.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("button", { name: /Create two/ })).toBeTruthy();
    expect(callsTo("readConnectionActivity")).toHaveLength(reads);
  });

  it("shows a call that ended since, also when there was none yet", async () => {
    let entries: ReadonlyArray<ConnectionActivityView> = [];
    const { zeke } = await openActivity({
      readConnectionActivity: () => answered({ entries, next: null }),
    });
    await screen.findByText(/Nothing yet/);
    entries = [did("fresh")];
    act(() => zeke.pushConnectionsNotice(endOf("fresh")));
    await screen.findByRole("button", { name: /Create fresh/ });
    expect(screen.queryByText(/Nothing yet/)).toBeNull();
  });

  it("puts new calls before the lines it has, and keeps the older ones and the focus", async () => {
    let entries = [did("one")];
    const { user, zeke, answer, waiting } = await openPaged(() =>
      answered({ entries, next: cursor }),
    );
    entries = [did("newest"), did("newer"), did("one")];
    // Told while older lines are on their way: those come first.
    act(() => {
      zeke.pushConnectionsNotice(endOf("newer"));
      zeke.pushConnectionsNotice(endOf("newest"));
    });
    await answer(0, answered({ entries: [did("two")], next: cursor }));
    await waitFor(() => expect(linesShown()).toEqual(["newest", "newer", "one", "two"]));
    expect(focused()).toBe(screen.getByRole("button", { name: /Create two/ }));
    await user.click(screen.getByRole("button", { name: "Show older" }));
    await answer(1, answered({ entries: [did("three")], next: null }));
    expect(waiting).toHaveLength(2);
    expect(linesShown()).toEqual(["newest", "newer", "one", "two", "three"]);
  });

  it("leaves no gap when more calls came than one page holds", async () => {
    let entries = [did("one")];
    const { zeke, answer } = await openPaged(() => answered({ entries, next: cursor }));
    await answer(0, older);
    entries = [did("later"), did("sooner")];
    act(() => zeke.pushConnectionsNotice(endOf("later")));
    await waitFor(() => expect(linesShown()).toEqual(["later", "sooner"]));
    // The line that had the focus is among the older ones now.
    await waitFor(() =>
      expect(focused()).toBe(screen.getByRole("button", { name: /Create later/ })),
    );
    expect(screen.getByRole("button", { name: "Show older" })).toBeTruthy();
  });

  it("reads once at a time however many calls end at once", async () => {
    const waiting: Array<(page: Page) => void> = [];
    let isFirst = true;
    const { zeke, callsTo } = await openActivity({
      readConnectionActivity: () => {
        if (isFirst) {
          isFirst = false;
          return answered({ entries: [], next: null });
        }
        return new Promise<Page>((resolve) => void waiting.push(resolve));
      },
    });
    await screen.findByText(/Nothing yet/);
    for (const id of ["a", "b", "c"]) {
      await act(async () => zeke.pushConnectionsNotice(endOf(id)));
    }
    expect(waiting).toHaveLength(1);
    await act(async () => waiting[0]?.(answered({ entries: [did("a")], next: null })));
    expect(linesShown()).toEqual(["a"]);
    expect(waiting).toHaveLength(2);
    const all = ["c", "b", "a"].map((id) => did(id));
    await act(async () => waiting[1]?.(answered({ entries: all, next: null })));
    expect(linesShown()).toEqual(["c", "b", "a"]);
    expect(callsTo("readConnectionActivity")).toHaveLength(3);
  });

  it("says when new calls could not be read, and tries again when asked to", async () => {
    let page: Page = answered({ entries: [did("one")], next: null });
    const { user, zeke, callsTo } = await openActivity({ readConnectionActivity: () => page });
    await screen.findByRole("button", { name: /Create one/ });
    page = failed;
    act(() => zeke.pushConnectionsNotice(endOf("newer")));
    const again = await screen.findByRole("button", { name: "Try again" });
    expect(linesShown()).toEqual(["one"]);
    expect(callsTo("readConnectionActivity")).toHaveLength(2);
    page = answered({ entries: [did("newer"), did("one")], next: null });
    await user.click(again);
    await waitFor(() => expect(linesShown()).toEqual(["newer", "one"]));
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    await waitFor(() =>
      expect(focused()).toBe(screen.getByRole("button", { name: /Create newer/ })),
    );
  });

  it("still says that older lines could not be read once a new call shows", async () => {
    let entries = [did("one")];
    const { zeke, answer } = await openPaged(() => answered({ entries, next: cursor }));
    await answer(0, failed);
    entries = [did("newer"), did("one")];
    act(() => zeke.pushConnectionsNotice(endOf("newer")));
    await waitFor(() => expect(linesShown()).toEqual(["newer", "one"]));
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("waits with new calls until all is cleared", async () => {
    const clearing = Promise.withResolvers<ConnectionsAnswer<null>>();
    let entries = [did("one")];
    const { user, zeke, callsTo } = await openActivity({
      readConnectionActivity: () => answered({ entries, next: null }),
      clearConnectionActivity: () => clearing.promise,
    });
    await user.click(await screen.findByRole("button", { name: "Clear activity" }));
    const dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Clear activity" }));
    await act(async () => zeke.pushConnectionsNotice(endOf("gone")));
    expect(callsTo("readConnectionActivity")).toHaveLength(1);
    entries = [];
    await act(async () => clearing.resolve(answered(null)));
    await screen.findByText(/Nothing yet/);
    expect(callsTo("readConnectionActivity")).toHaveLength(2);
  });

  it("takes an end that main tells of before the page with the call comes", async () => {
    const page = Promise.withResolvers<Page>();
    const { zeke } = await openActivity({ readConnectionActivity: () => page.promise });
    act(() =>
      zeke.pushConnectionsNotice({
        ...scope,
        kind: "activity_ended",
        end: {
          connectionId: "connection-linear",
          activityId: "going",
          outcome: "approved",
          failure: null,
        },
      }),
    );
    await act(async () =>
      page.resolve(answered({ entries: [did("going", { outcome: "under_way" })], next: null })),
    );
    const line = await screen.findByRole("button", { name: /Create going/ });
    expect(line.textContent).not.toContain("Under way");
  });

  it("keeps calls under way after a clear, and no older lines that were asked for before", async () => {
    const going = did("going", { outcome: "under_way" });
    let entries = [going, did("one")];
    const { user, answer } = await openPaged(() =>
      answered({ entries, next: entries.length > 1 ? cursor : null }),
    );
    entries = [going];
    await user.click(screen.getByRole("button", { name: "Clear activity" }));
    const dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Clear activity" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: /Create one/ })).toBeNull());
    await answer(0, older);
    expect(screen.queryByRole("button", { name: /Create two/ })).toBeNull();
    expect(screen.getByRole("button", { name: /Create going/ })).toBeTruthy();
  });

  it("tries again once however often it is pressed, with the focus on it until it works", async () => {
    const { user, waiting, answer } = await openPaged(() => firstPage);
    await answer(0, failed);
    const again = screen.getByRole("button", { name: "Try again" });
    expect(focused()).toBe(again);
    await user.keyboard("{Enter}{Enter}");
    expect(waiting).toHaveLength(2);
    await answer(1, older);
    expect(screen.getAllByRole("button", { name: /Create two/ })).toHaveLength(1);
    expect(focused()).toBe(screen.getByRole("button", { name: /Create two/ }));
  });

  it("puts the focus on the last line when there is nothing older", async () => {
    const { answer } = await openPaged(() => firstPage);
    await answer(0, answered({ entries: [], next: null }));
    expect(screen.queryByRole("button", { name: "Show older" })).toBeNull();
    expect(focused()).toBe(screen.getByRole("button", { name: /Create one/ }));
  });
});
