// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { WorkspacesViewEncoded } from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import {
  adaAccount,
  emptyView,
  emptyWorkspaces,
  graceAccount,
  chooseFromRailPlus,
  installDialogShims,
  openWorkspaceMenu,
  openWorkspaceSwitcher,
  stubZeke,
} from "./fakeZeke.tsx";

installDialogShims();

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const grace = { ...graceAccount, status: "signed-in" } as const;
const oneAccount = { ...emptyView, accounts: [adaAccount] };
const twoAccounts = { ...emptyView, accounts: [adaAccount, grace] };

const engine = { id: "w-engine", name: "Analytical Engine", role: "owner" } as const;
const notes = { id: "w-notes", name: "notes", role: "member" } as const;
const compilers = { id: "w-compilers", name: "Compilers", role: "member" } as const;

const adaLists = {
  accountId: adaAccount.id,
  status: "loaded",
  workspaces: [engine, notes],
} as const;

/** Ada active with two workspaces (even when Grace is also signed in); Ada's Analytical Engine is on screen. */
const twoAccountsWorkspaces: WorkspacesViewEncoded = {
  _tag: "WorkspacesView",
  activeAccountId: adaAccount.id,
  accounts: [adaLists],
  selected: { accountId: adaAccount.id, workspaceId: engine.id },
  notice: null,
};

const graceWorkspaces: WorkspacesViewEncoded = {
  _tag: "WorkspacesView",
  activeAccountId: grace.id,
  accounts: [{ accountId: grace.id, status: "loaded", workspaces: [compilers] }],
  selected: { accountId: grace.id, workspaceId: compilers.id },
  notice: null,
};

/** Each account's list with `status` and no workspaces. */
const listsOf = (
  statuses: ReadonlyArray<WorkspacesViewEncoded["accounts"][number]["status"]>,
): WorkspacesViewEncoded => ({
  ...emptyWorkspaces,
  accounts: statuses.map((status, index) => ({
    accountId: [adaAccount.id, grace.id][index] ?? "",
    status,
    workspaces: [],
  })),
});

const isDisabled = (element: HTMLElement) =>
  element.hasAttribute("disabled") || element.hasAttribute("data-disabled");

type User = ReturnType<typeof userEvent.setup>;

/** The switcher's workspaces, opened from the rail's workspace menu the way a person does. */
const switcherItems = async (user: User) =>
  within(await openWorkspaceSwitcher(user)).getAllByRole("menuitem");

describe("The rail's workspace menu and switcher", () => {
  it("lists only the active account's workspaces, and marks the selected one", async () => {
    stubZeke({ view: twoAccounts, workspaces: twoAccountsWorkspaces });
    const user = userEvent.setup();
    render(<App />);
    const items = await switcherItems(user);
    expect(items.map((item) => item.getAttribute("aria-label"))).toEqual([
      "Analytical Engine",
      "notes",
    ]);
    expect(items.map((item) => item.getAttribute("aria-current"))).toEqual(["true", null]);
  });

  it("with two signed-in accounts sharing Triad Labs and Alloy Partners, lists 2 workspaces and swaps cleanly on account switch", async () => {
    const triad = { id: "w-triad", name: "Triad Labs", role: "owner" } as const;
    const alloy = { id: "w-alloy", name: "Alloy Partners", role: "member" } as const;
    const adaShared: WorkspacesViewEncoded = {
      _tag: "WorkspacesView",
      activeAccountId: adaAccount.id,
      accounts: [{ accountId: adaAccount.id, status: "loaded", workspaces: [triad, alloy] }],
      selected: { accountId: adaAccount.id, workspaceId: triad.id },
      notice: null,
    };
    const graceShared: WorkspacesViewEncoded = {
      _tag: "WorkspacesView",
      activeAccountId: grace.id,
      accounts: [{ accountId: grace.id, status: "loaded", workspaces: [triad, alloy] }],
      selected: { accountId: grace.id, workspaceId: alloy.id },
      notice: null,
    };
    const zeke = stubZeke({ view: twoAccounts, workspaces: adaShared });
    const user = userEvent.setup();
    render(<App />);

    // Only 2 workspaces in the switcher (never 4 duplicates).
    const before = await switcherItems(user);
    expect(before.map((item) => item.getAttribute("aria-label"))).toEqual([
      "Triad Labs",
      "Alloy Partners",
    ]);
    expect(before.map((item) => item.getAttribute("aria-current"))).toEqual(["true", null]);

    // Picking Alloy Partners selects it under Ada.
    await user.click(before[1]!);
    expect(zeke.workspaceCalls).toEqual([
      { name: "selectWorkspace", arguments: [adaAccount.id, alloy.id] },
    ]);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    // Switching active account swaps cleanly to Grace's 2 workspaces.
    act(() => zeke.pushWorkspaces(graceShared));
    const after = await switcherItems(user);
    expect(after.map((item) => item.getAttribute("aria-label"))).toEqual([
      "Triad Labs",
      "Alloy Partners",
    ]);
    expect(after.map((item) => item.getAttribute("aria-current"))).toEqual([null, "true"]);
    await user.click(after[0]!);
    expect(zeke.workspaceCalls).toEqual([
      { name: "selectWorkspace", arguments: [adaAccount.id, alloy.id] },
      { name: "selectWorkspace", arguments: [grace.id, triad.id] },
    ]);
  });

  it("puts the name's first letter on each workspace, upper-cased and whole", async () => {
    const names = ["Analytical Engine", "notes", "😀 Party", "élan"];
    stubZeke({
      view: oneAccount,
      workspaces: {
        ...emptyWorkspaces,
        accounts: [
          {
            accountId: adaAccount.id,
            status: "loaded",
            workspaces: names.map((name, index) => ({ id: `w-${index}`, name, role: "member" })),
          },
        ],
        selected: { accountId: adaAccount.id, workspaceId: "w-0" },
      },
    });
    const user = userEvent.setup();
    render(<App />);
    expect((await screen.findByRole("button", { name: "Workspace menu" })).textContent).toBe("A");
    const items = await switcherItems(user);
    expect(items.map((item) => item.firstElementChild?.textContent)).toEqual(["A", "N", "😀", "É"]);
  });

  it("names the workspace and the account it is reached through at the menu's top", async () => {
    stubZeke({ view: twoAccounts, workspaces: graceWorkspaces });
    const user = userEvent.setup();
    render(<App />);
    const menu = await openWorkspaceMenu(user);
    expect(menu.textContent).toContain("Compilers");
    expect(menu.textContent).toContain(grace.email);
    expect(menu.textContent).not.toContain(adaAccount.email);
  });

  it("opens Settings at the workspace's first section from Workspace settings", async () => {
    stubZeke({ view: oneAccount, workspaces: twoAccountsWorkspaces });
    const user = userEvent.setup();
    render(<App />);
    const menu = await openWorkspaceMenu(user);
    await user.click(within(menu).getByRole("menuitem", { name: "Workspace settings" }));
    expect(await screen.findByRole("main", { name: "Workspace" })).toBeTruthy();
  });

  it("shows the Invite page from Invite teammates, for who may invite", async () => {
    stubZeke({ view: oneAccount, workspaces: twoAccountsWorkspaces });
    const user = userEvent.setup();
    render(<App />);
    const menu = await openWorkspaceMenu(user);
    await user.click(within(menu).getByRole("menuitem", { name: "Invite teammates" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Invite people" })).toBeTruthy();
    const places = screen.getByRole("navigation", { name: "Places" });
    expect(
      within(places).getByRole("button", { name: "Invite" }).getAttribute("aria-current"),
    ).toBe("page");
  });

  it("gives a guest Members, not Invite, in the menu and the rail", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: {
        ...twoAccountsWorkspaces,
        accounts: [{ ...adaLists, workspaces: [{ ...engine, role: "guest" }] }],
      },
    });
    const user = userEvent.setup();
    render(<App />);
    const places = await screen.findByRole("navigation", { name: "Places" });
    expect(within(places).queryByRole("button", { name: "Invite" })).toBeNull();
    expect(within(places).getByRole("button", { name: "Members" })).toBeTruthy();
    const menu = await openWorkspaceMenu(user);
    expect(within(menu).queryByRole("menuitem", { name: "Invite teammates" })).toBeNull();
  });

  it("opens Join with a code from the menu once it has closed", async () => {
    stubZeke({ view: oneAccount, workspaces: twoAccountsWorkspaces });
    const user = userEvent.setup();
    render(<App />);
    const menu = await openWorkspaceMenu(user);
    await user.click(within(menu).getByRole("menuitem", { name: "Join with a code" }));
    expect(await screen.findByRole("dialog", { name: "Join with a code" })).toBeTruthy();
  });

  it("offers Create a workspace while an account is being checked, not when none is signed in", async () => {
    stubZeke({
      view: { ...emptyView, accounts: [{ ...adaAccount, status: "checking" }] },
      workspaces: {
        ...emptyWorkspaces,
        accounts: [{ accountId: adaAccount.id, status: "unconfirmed", workspaces: [engine] }],
        selected: { accountId: adaAccount.id, workspaceId: engine.id },
      },
    });
    const user = userEvent.setup();
    render(<App />);
    const menu = await openWorkspaceMenu(user);
    expect(within(menu).getByRole("menuitem", { name: "Create a workspace" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Create or join" })).toBeTruthy();
    cleanup();

    stubZeke({ view: { ...emptyView, accounts: [{ ...adaAccount, status: "signed-out" }] } });
    render(<App />);
    expect(await screen.findByRole("button", { name: "Continue with Google" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Create or join" })).toBeNull();
  });
});

describe("The main area", () => {
  it("offers sign-in when no account can be used", async () => {
    stubZeke({ view: { ...emptyView, accounts: [{ ...adaAccount, status: "signed-out" }] } });
    render(<App />);
    expect(await screen.findByRole("button", { name: "Continue with Google" })).toBeTruthy();
  });

  it("shows the selected workspace's name while its channels load", async () => {
    stubZeke({ view: twoAccounts, workspaces: twoAccountsWorkspaces });
    render(<App />);
    expect(
      await screen.findByRole("heading", { level: 1, name: "Analytical Engine" }),
    ).toBeTruthy();
    expect(screen.getByText("Loading the channels…")).toBeTruthy();
  });

  it("asks to name a first workspace when every list loaded empty", async () => {
    stubZeke({ view: twoAccounts, workspaces: listsOf(["loaded", "loaded"]) });
    render(<App />);
    expect(await screen.findByRole("heading", { name: "Name your workspace" })).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Workspace name" })).toBeTruthy();
  });

  it("says it is loading while the active account's list has not loaded yet", async () => {
    stubZeke({
      view: twoAccounts,
      workspaces: {
        ...emptyWorkspaces,
        activeAccountId: grace.id,
        accounts: [{ accountId: grace.id, status: "loading", workspaces: [] }],
      },
    });
    render(<App />);
    expect((await screen.findByRole("status")).textContent).toBe("Loading your workspaces…");
    expect(screen.queryByRole("heading", { name: "Name your workspace" })).toBeNull();
  });

  it("offers Try again, never the create screen, when the active account's list could not load", async () => {
    const zeke = stubZeke({
      view: twoAccounts,
      workspaces: {
        ...emptyWorkspaces,
        activeAccountId: grace.id,
        accounts: [{ accountId: grace.id, status: "unreachable", workspaces: [] }],
      },
    });
    const user = userEvent.setup();
    render(<App />);
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Zeke could not load your workspaces.",
    );
    expect(screen.queryByRole("heading", { name: "Name your workspace" })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "Workspace name" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(zeke.workspaceCalls).toEqual([{ name: "refreshWorkspaces", arguments: [] }]);
  });

  it("says why, never the create screen, when an empty list's account is not confirmed", async () => {
    // Ada's list loaded empty earlier; then her account could not be checked.
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [{ ...adaAccount, status: "unreachable" }] },
      workspaces: listsOf(["unconfirmed"]),
      answerWorkspaces: { refreshWorkspaces: listsOf(["loaded"]) },
    });
    const user = userEvent.setup();
    render(<App />);
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Zeke could not confirm your account with the server, so it cannot show or create workspaces yet.",
    );
    expect(screen.queryByRole("heading", { name: "Name your workspace" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Create workspace" })).toBeNull();
    // The main process decides to check the account again; the window only asks.
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(zeke.calls).toEqual([]);
    expect(zeke.workspaceCalls).toEqual([{ name: "refreshWorkspaces", arguments: [] }]);
    act(() => zeke.push(oneAccount));
    expect(await screen.findByRole("heading", { name: "Name your workspace" })).toBeTruthy();
  });

  it("offers Try again when the main process did not answer the first ask", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const zeke = stubZeke({
      view: oneAccount,
      getWorkspaces: () => Promise.reject(new Error("No handler")),
      answerWorkspaces: { refreshWorkspaces: listsOf(["loaded"]) },
    });
    const user = userEvent.setup();
    render(<App />);
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Zeke could not load your workspaces.",
    );
    expect(screen.queryByText("Loading your workspaces…")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(zeke.workspaceCalls).toEqual([{ name: "refreshWorkspaces", arguments: [] }]);
    expect(await screen.findByRole("heading", { name: "Name your workspace" })).toBeTruthy();
  });

  it("does not paint a slow first answer over a newer pushed view", async () => {
    const firstAnswer = Promise.withResolvers<WorkspacesViewEncoded>();
    const zeke = stubZeke({ view: twoAccounts, getWorkspaces: () => firstAnswer.promise });
    render(<App />);
    act(() => zeke.pushWorkspaces(twoAccountsWorkspaces));
    expect(
      await screen.findByRole("heading", { level: 1, name: "Analytical Engine" }),
    ).toBeTruthy();
    await act(async () => firstAnswer.resolve(listsOf(["loading", "loading"])));
    expect(screen.getByRole("heading", { level: 1, name: "Analytical Engine" })).toBeTruthy();
    expect(screen.queryByText("Loading your workspaces…")).toBeNull();
  });
});

describe("Creating a workspace", () => {
  it("from the screen, with one account: no account choice, and Enter submits", async () => {
    const zeke = stubZeke({ view: oneAccount, workspaces: listsOf(["loaded"]) });
    const user = userEvent.setup();
    render(<App />);
    const field = await screen.findByRole("textbox", { name: "Workspace name" });
    expect(field.getAttribute("maxlength")).toBe("80");
    expect(screen.queryByRole("radiogroup")).toBeNull();
    const create = screen.getByRole("button", { name: "Create workspace" });
    expect(isDisabled(create)).toBe(true);
    await user.type(field, "   ");
    expect(isDisabled(create)).toBe(true);
    await user.clear(field);
    await user.type(field, "Babbage{Enter}");
    expect(zeke.workspaceCalls).toEqual([
      { name: "createWorkspace", arguments: [adaAccount.id, "Babbage"] },
    ]);
  });

  it("from the screen, with two accounts: creates in the active account without an account picker", async () => {
    const zeke = stubZeke({
      view: twoAccounts,
      workspaces: {
        ...emptyWorkspaces,
        activeAccountId: grace.id,
        accounts: [{ accountId: grace.id, status: "loaded", workspaces: [] }],
      },
    });
    const user = userEvent.setup();
    render(<App />);
    const field = await screen.findByRole("textbox", { name: "Workspace name" });
    expect(screen.queryByRole("radiogroup")).toBeNull();
    await user.type(field, "Compilers");
    await user.click(screen.getByRole("button", { name: "Create workspace" }));
    expect(zeke.workspaceCalls).toEqual([
      { name: "createWorkspace", arguments: [grace.id, "Compilers"] },
    ]);
  });

  it("from the rail, creates in the active account and closes on success", async () => {
    const created = {
      ...graceWorkspaces,
      accounts: [
        {
          accountId: grace.id,
          status: "loaded",
          workspaces: [compilers, { id: "w-new", name: "Babbage", role: "owner" }],
        },
      ],
      selected: { accountId: grace.id, workspaceId: "w-new" },
    } satisfies WorkspacesViewEncoded;
    const zeke = stubZeke({
      view: twoAccounts,
      workspaces: graceWorkspaces,
      answerWorkspaces: { createWorkspace: created },
    });
    const user = userEvent.setup();
    render(<App />);
    await chooseFromRailPlus(user, "Create a workspace");
    const dialog = await screen.findByRole("dialog", { name: "Create a workspace" });
    expect(within(dialog).queryByRole("radiogroup")).toBeNull();
    await user.type(within(dialog).getByRole("textbox", { name: "Workspace name" }), "Babbage");
    await user.keyboard("{Enter}");
    expect(zeke.workspaceCalls).toEqual([
      { name: "createWorkspace", arguments: [grace.id, "Babbage"] },
    ]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByRole("heading", { level: 1, name: "Babbage" })).toBeTruthy();
    // Focus went back to "+" before the dialog took it, and returns there.
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Create or join" }));
    const items = await switcherItems(user);
    expect(
      items
        .find((item) => item.getAttribute("aria-label") === "Babbage")
        ?.getAttribute("aria-current"),
    ).toBe("true");
  });

  it("from the rail, stays open and shows the problem when it fails", async () => {
    const problem = "Zeke could not reach the server. Check your connection, then try again.";
    stubZeke({
      view: oneAccount,
      workspaces: {
        ...emptyWorkspaces,
        accounts: [{ accountId: adaAccount.id, status: "loaded", workspaces: [engine] }],
        selected: { accountId: adaAccount.id, workspaceId: engine.id },
      },
      answerWorkspaces: {
        createWorkspace: {
          ...emptyWorkspaces,
          accounts: [{ accountId: adaAccount.id, status: "loaded", workspaces: [engine] }],
          selected: { accountId: adaAccount.id, workspaceId: engine.id },
          notice: problem,
        },
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await chooseFromRailPlus(user, "Create a workspace");
    const dialog = await screen.findByRole("dialog", { name: "Create a workspace" });
    expect(within(dialog).queryByRole("radiogroup")).toBeNull();
    await user.type(within(dialog).getByRole("textbox", { name: "Workspace name" }), "Babbage");
    await user.click(within(dialog).getByRole("button", { name: "Create" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe(problem);
    expect(screen.getByRole("dialog", { name: "Create a workspace" })).toBeTruthy();
  });
});

describe("The rail's create dialog after an earlier opening", () => {
  it("is not closed or blocked by a Create from that opening", async () => {
    const workspaces = {
      ...emptyWorkspaces,
      accounts: [{ accountId: adaAccount.id, status: "loaded", workspaces: [engine] }],
      selected: { accountId: adaAccount.id, workspaceId: engine.id },
    } satisfies WorkspacesViewEncoded;
    const firstAnswer = Promise.withResolvers<WorkspacesViewEncoded>();
    stubZeke({ view: oneAccount, workspaces });
    vi.spyOn(window.zeke, "createWorkspace").mockImplementationOnce(() => firstAnswer.promise);
    const user = userEvent.setup();
    render(<App />);
    await chooseFromRailPlus(user, "Create a workspace");
    const first = await screen.findByRole("dialog", { name: "Create a workspace" });
    await user.type(within(first).getByRole("textbox", { name: "Workspace name" }), "Babbage");
    await user.click(within(first).getByRole("button", { name: "Create" }));
    await user.click(within(first).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    await chooseFromRailPlus(user, "Create a workspace");
    const second = await screen.findByRole("dialog", { name: "Create a workspace" });
    const field = within(second).getByRole("textbox", { name: "Workspace name" });
    expect(field instanceof HTMLInputElement && field.value).toBe("");
    await user.type(field, "Lovelace");
    expect(isDisabled(within(second).getByRole("button", { name: "Create" }))).toBe(false);
    await act(async () => firstAnswer.resolve(workspaces));
    expect(screen.getByRole("dialog", { name: "Create a workspace" })).toBeTruthy();
    expect(isDisabled(within(second).getByRole("button", { name: "Create" }))).toBe(false);
  });
});

describe("The rail's create dialog while the account is checked again", () => {
  it("stays open with the typed name, and says why it cannot create meanwhile", async () => {
    const workspaces = {
      ...emptyWorkspaces,
      accounts: [{ accountId: adaAccount.id, status: "loaded", workspaces: [engine] }],
      selected: { accountId: adaAccount.id, workspaceId: engine.id },
    } satisfies WorkspacesViewEncoded;
    const zeke = stubZeke({ view: oneAccount, workspaces });
    const user = userEvent.setup();
    render(<App />);
    await chooseFromRailPlus(user, "Create a workspace");
    const dialog = await screen.findByRole("dialog", { name: "Create a workspace" });
    await user.type(within(dialog).getByRole("textbox", { name: "Workspace name" }), "Babbage");

    // A background check: the account is not confirmed for a moment.
    act(() => {
      zeke.push({ ...emptyView, accounts: [{ ...adaAccount, status: "checking" }] });
      zeke.pushWorkspaces({
        ...workspaces,
        accounts: [{ accountId: adaAccount.id, status: "unconfirmed", workspaces: [engine] }],
      });
    });
    const checking = screen.getByRole("dialog", { name: "Create a workspace" });
    const field = within(checking).getByRole("textbox", { name: "Workspace name" });
    expect(field instanceof HTMLInputElement && field.value).toBe("Babbage");
    expect(
      within(checking).getByText(
        "Zeke could not confirm your account with the server, so it cannot create a workspace yet.",
      ),
    ).toBeTruthy();
    expect(isDisabled(within(checking).getByRole("button", { name: "Create" }))).toBe(true);

    // Confirmed again: the same dialog, the same name, and Create works.
    act(() => {
      zeke.push(oneAccount);
      zeke.pushWorkspaces(workspaces);
    });
    const back = screen.getByRole("dialog", { name: "Create a workspace" });
    const backField = within(back).getByRole("textbox", { name: "Workspace name" });
    expect(backField instanceof HTMLInputElement && backField.value).toBe("Babbage");
    expect(within(back).queryByText(/could not confirm/)).toBeNull();
    await user.click(within(back).getByRole("button", { name: "Create" }));
    expect(zeke.workspaceCalls).toEqual([
      { name: "createWorkspace", arguments: [adaAccount.id, "Babbage"] },
    ]);
  });
});

describe("Renaming a workspace", () => {
  const engineDescription =
    "Rename \u201cAnalytical Engine\u201d. Everyone in the workspace sees the new name.";
  const owned = {
    ...emptyWorkspaces,
    accounts: [{ accountId: adaAccount.id, status: "loaded", workspaces: [engine] }],
    selected: { accountId: adaAccount.id, workspaceId: engine.id },
  } satisfies WorkspacesViewEncoded;

  it("is offered to the owner, prefilled, and saves the new name", async () => {
    const renamed = {
      ...owned,
      accounts: [
        {
          accountId: adaAccount.id,
          status: "loaded",
          workspaces: [{ ...engine, name: "Difference Engine" }],
        },
      ],
    } satisfies WorkspacesViewEncoded;
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: owned,
      answerWorkspaces: { renameWorkspace: renamed },
    });
    const user = userEvent.setup();
    render(<App />);
    const sidebar = await screen.findByRole("complementary", { name: "Workspace" });
    const title = await within(sidebar).findByRole("heading", { name: "Analytical Engine" });
    expect(title.getAttribute("title")).toBe("Analytical Engine");

    await user.click(within(sidebar).getByRole("button", { name: "Rename workspace" }));
    const dialog = await screen.findByRole("dialog", { name: "Rename workspace" });
    const field = within(dialog).getByRole("textbox", { name: "Workspace name" });
    expect(field instanceof HTMLInputElement && field.value).toBe("Analytical Engine");
    await user.clear(field);
    await user.type(field, "Difference Engine");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(zeke.workspaceCalls).toEqual([
      { name: "renameWorkspace", arguments: [adaAccount.id, engine.id, "Difference Engine"] },
    ]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(within(sidebar).getByRole("heading", { name: "Difference Engine" })).toBeTruthy();
  });

  it("stays open and shows the problem when it fails", async () => {
    const problem = "Only the owner of this workspace can rename it.";
    stubZeke({
      view: oneAccount,
      workspaces: owned,
      answerWorkspaces: { renameWorkspace: { ...owned, notice: problem } },
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Rename workspace" }));
    const dialog = await screen.findByRole("dialog", { name: "Rename workspace" });
    await user.type(within(dialog).getByRole("textbox", { name: "Workspace name" }), " 2");
    await user.keyboard("{Enter}");
    expect((await within(dialog).findByRole("alert")).textContent).toBe(problem);
    expect(screen.getByRole("dialog", { name: "Rename workspace" })).toBeTruthy();
  });

  it("keeps renaming the workspace it was opened for when the selection moves", async () => {
    const gone = "That workspace no longer exists, or you are no longer in it.";
    const babbage = { id: "w-babbage", name: "Babbage", role: "owner" } as const;
    const both = {
      ...emptyWorkspaces,
      accounts: [{ accountId: adaAccount.id, status: "loaded", workspaces: [engine, babbage] }],
      selected: { accountId: adaAccount.id, workspaceId: engine.id },
    } satisfies WorkspacesViewEncoded;
    // The Save is answered "no longer exists", and the list reloaded
    // without the Analytical Engine, so Babbage, also Ada's, is selected.
    const withoutEngine = {
      ...emptyWorkspaces,
      accounts: [{ accountId: adaAccount.id, status: "loaded", workspaces: [babbage] }],
      selected: { accountId: adaAccount.id, workspaceId: babbage.id },
    } satisfies WorkspacesViewEncoded;
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: both,
      answerWorkspaces: { renameWorkspace: { ...withoutEngine, notice: gone } },
    });
    const user = userEvent.setup();
    render(<App />);
    const sidebar = await screen.findByRole("complementary", { name: "Workspace" });
    await within(sidebar).findByRole("heading", { name: "Analytical Engine" });
    await user.click(within(sidebar).getByRole("button", { name: "Rename workspace" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Rename workspace",
      description: engineDescription,
    });
    const field = within(dialog).getByRole("textbox", { name: "Workspace name" });
    await user.clear(field);
    await user.type(field, "Difference Engine");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    act(() => zeke.pushWorkspaces({ ...withoutEngine, notice: gone }));

    expect((await within(dialog).findByRole("alert")).textContent).toBe(gone);
    expect(within(sidebar).getByRole("heading", { name: "Babbage" })).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "Rename workspace" })).toBeTruthy();
    // The dialog still names the workspace it renames, not the one on screen.
    expect(
      screen.getByRole("dialog", { name: "Rename workspace", description: engineDescription }),
    ).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(zeke.workspaceCalls).toEqual([
      { name: "renameWorkspace", arguments: [adaAccount.id, engine.id, "Difference Engine"] },
      { name: "renameWorkspace", arguments: [adaAccount.id, engine.id, "Difference Engine"] },
    ]);
  });

  it.each([
    {
      moved: "a workspace the person does not own",
      sidebarText: "notes",
      reloaded: {
        ...emptyWorkspaces,
        accounts: [{ accountId: adaAccount.id, status: "loaded", workspaces: [notes] }],
        selected: { accountId: adaAccount.id, workspaceId: notes.id },
      },
    },
  ] satisfies ReadonlyArray<{
    moved: string;
    sidebarText: string;
    reloaded: WorkspacesViewEncoded;
  }>)(
    "stays open with its problem when the selection moves to $moved",
    async ({ sidebarText, reloaded }) => {
      const gone = "That workspace no longer exists, or you are no longer in it.";
      const zeke = stubZeke({
        view: oneAccount,
        workspaces: owned,
        answerWorkspaces: { renameWorkspace: { ...reloaded, notice: gone } },
      });
      const user = userEvent.setup();
      render(<App />);
      const sidebar = await screen.findByRole("complementary", { name: "Workspace" });
      await user.click(await within(sidebar).findByRole("button", { name: "Rename workspace" }));
      const dialog = await screen.findByRole("dialog", { name: "Rename workspace" });
      await user.type(within(dialog).getByRole("textbox", { name: "Workspace name" }), " 2");
      await user.click(within(dialog).getByRole("button", { name: "Save" }));
      act(() => zeke.pushWorkspaces({ ...reloaded, notice: gone }));

      expect((await within(dialog).findByRole("alert")).textContent).toBe(gone);
      expect(within(sidebar).getByText(sidebarText)).toBeTruthy();
      const stillOpen = screen.getByRole("dialog", { name: "Rename workspace" });
      expect(within(stillOpen).getByText(engineDescription)).toBeTruthy();
      const field = within(stillOpen).getByRole("textbox", { name: "Workspace name" });
      expect(field instanceof HTMLInputElement && field.value).toBe("Analytical Engine 2");
      // The person is not offered Rename for the new selection.
      expect(within(sidebar).queryByRole("button", { name: "Rename workspace" })).toBeNull();

      // Once closed, the dialog is gone, and focus is on the sidebar, since
      // the Rename button it came from is gone too.
      await user.click(within(stillOpen).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(sidebar));
    },
  );

  it("gives way to the create screen when the selection moves to no workspace at all", async () => {
    const gone = "That workspace no longer exists, or you are no longer in it.";
    const reloaded: WorkspacesViewEncoded = {
      ...emptyWorkspaces,
      accounts: [{ accountId: adaAccount.id, status: "loaded", workspaces: [] }],
      selected: null,
      notice: gone,
    };
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: owned,
      answerWorkspaces: { renameWorkspace: reloaded },
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Rename workspace" }));
    const dialog = await screen.findByRole("dialog", { name: "Rename workspace" });
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    act(() => zeke.pushWorkspaces(reloaded));
    // No workspace is left to show: onboarding's create screen, without the rail.
    expect(await screen.findByRole("heading", { name: "Name your workspace" })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("complementary", { name: "Zeke" })).toBeNull();
  });

  it("puts focus back on the Rename button when it closes", async () => {
    stubZeke({ view: oneAccount, workspaces: owned });
    const user = userEvent.setup();
    render(<App />);
    const rename = await screen.findByRole("button", { name: "Rename workspace" });
    await user.click(rename);
    await screen.findByRole("dialog", { name: "Rename workspace" });
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(rename));
  });

  it("is not closed or blocked by a Save from an earlier opening", async () => {
    const firstAnswer = Promise.withResolvers<WorkspacesViewEncoded>();
    stubZeke({ view: oneAccount, workspaces: owned });
    vi.spyOn(window.zeke, "renameWorkspace").mockImplementationOnce(() => firstAnswer.promise);
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Rename workspace" }));
    const first = await screen.findByRole("dialog", { name: "Rename workspace" });
    await user.type(within(first).getByRole("textbox", { name: "Workspace name" }), " 2");
    await user.click(within(first).getByRole("button", { name: "Save" }));
    await user.click(within(first).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    await user.click(screen.getByRole("button", { name: "Rename workspace" }));
    const second = await screen.findByRole("dialog", { name: "Rename workspace" });
    expect(isDisabled(within(second).getByRole("button", { name: "Save" }))).toBe(false);
    await act(async () => firstAnswer.resolve(owned));
    expect(screen.getByRole("dialog", { name: "Rename workspace" })).toBeTruthy();
    expect(isDisabled(within(second).getByRole("button", { name: "Save" }))).toBe(false);
  });

  it("is not offered for another role", async () => {
    stubZeke({
      view: twoAccounts,
      workspaces: graceWorkspaces,
    });
    render(<App />);
    const sidebar = await screen.findByRole("complementary", { name: "Workspace" });
    expect(await within(sidebar).findByRole("heading", { name: "Compilers" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Rename workspace" })).toBeNull();
  });
});
