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
  ConnectionEncoded,
  ConnectionsAnswer,
  FoundApp,
} from "../src/connectionsIpc.ts";
import { App } from "../src/renderer/App.tsx";
import { withRuleChange } from "../src/renderer/lib/useConnectionChanges.ts";
import { type ConnectionsScope, useConnections } from "../src/renderer/lib/useConnections.ts";
import {
  answered,
  type ConnectionsAnswers,
  fakeConnection,
  fakeTool,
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

/** Main, whose saved connections the calls change as it would. */
const mainWith = (first: ReadonlyArray<ConnectionEncoded> = []) => {
  const main = { connections: [...first] };
  const answers = {
    getConnections: () => overviewOf(main.connections),
    startConnecting: () => answered(null),
    openConnectingPage: () => answered(null),
    cancelConnecting: () => answered(null),
    setConnectionRule: (_account, _workspace, connectionId, change) => {
      const at = main.connections.findIndex((one) => one.connectionId === connectionId);
      const before = main.connections[at];
      if (before === undefined) return { status: "ended" };
      const after = withRuleChange(before, change);
      main.connections[at] = after;
      return answered(after);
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

const focused = () => document.activeElement;

describe("Settings while connections are off", () => {
  it("shows no section, in Settings or by its name", async () => {
    const { zeke, sections } = await openSettings();
    await waitFor(() => expect(zeke.connectionCalls.length).toBeGreaterThan(0));
    expect(within(sections).queryByRole("button", { name: "Connections" })).toBeNull();
    act(() => zeke.pushOpenSettings("connections"));
    expect(await screen.findByRole("main", { name: "General" })).toBeTruthy();
    expect(screen.queryByRole("tab", { name: /^Discover/ })).toBeNull();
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
    const search = screen.getByRole("searchbox", { name: "Search apps" });
    await user.type(search, "pap");
    expect(within(planning).getAllByRole("listitem")).toHaveLength(1);
    await user.clear(search);
    await user.type(search, "rota");
    expect(screen.getByText("No app matches “rota”")).toBeTruthy();
  });

  it("shows what agents could do with one, and gives the focus back", async () => {
    const { user } = await openConnections(mainWith().answers);
    await user.click(await screen.findByRole("button", { name: /^Linear/ }));
    const title = await screen.findByRole("heading", { level: 1, name: "Linear" });
    await waitFor(() => expect(focused()).toBe(title));
    // What it may create shows at once; the rest opens.
    expect(screen.getByText("Create issue")).toBeTruthy();
    expect(screen.queryByText("List issues")).toBeNull();
    const reading = screen.getByRole("button", { name: /^Look things up/ });
    expect(reading.getAttribute("aria-expanded")).toBe("false");
    await user.click(reading);
    expect(screen.getByText("List issues")).toBeTruthy();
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
    ["needs_key", "This app needs a pasted key", 1],
    ["declined", "This app isn’t added", 2],
  ] as const)("says why a link does not work: %s", async (reason, words, waysToCheck) => {
    const { pushUpdate } = await openPage(mainWith().answers);
    pushUpdate({ step: "stopped", reason });
    expect(await screen.findByText(words)).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Check again" })).toHaveLength(waysToCheck);
  });
});
