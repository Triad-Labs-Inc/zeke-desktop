// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { UnreadViewEncoded, WorkspacesViewEncoded } from "@zeke/shared";
import { workspaceIconPictureUrl } from "@zeke/shared/workspaceIcons";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { nextFreshSignIn, onboardingScreen } from "../src/renderer/lib/onboarding.ts";
import {
  adaAccount,
  emptyJoin,
  emptyMessages,
  emptyUnread,
  emptyView,
  emptyWorkspaces,
  graceAccount,
  installDialogShims,
  chooseFromRailPlus,
  openAccountsSettings,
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
const waiting = { ...emptyView, signIn: "waiting" } as const;

const engine = { id: "w-engine", name: "Analytical Engine", role: "owner" } as const;
const notes = { id: "w-notes", name: "notes", role: "member" } as const;

/** Ada's workspaces, loaded, with the first selected as the main process does. */
const adaIn = (
  ...workspaces: ReadonlyArray<typeof engine | typeof notes>
): WorkspacesViewEncoded => ({
  _tag: "WorkspacesView",
  activeAccountId: adaAccount.id,
  accounts: [{ accountId: adaAccount.id, status: "loaded", workspaces: [...workspaces] }],
  selected:
    workspaces[0] === undefined
      ? null
      : { accountId: adaAccount.id, workspaceId: workspaces[0].id },
  notice: null,
});

const notesUnread: UnreadViewEncoded = {
  ...emptyUnread,
  workspaces: [
    {
      accountId: adaAccount.id,
      workspaceId: notes.id,
      channels: [{ channelId: "c-1", unreadCount: 3, mentionCount: 0 }],
      notifySettings: [],
    },
  ],
};

/** Signs in as the main process does: the browser, then Ada with `workspaces`. */
const signIn = (zeke: ReturnType<typeof stubZeke>, workspaces: WorkspacesViewEncoded) => {
  act(() => zeke.push(waiting));
  act(() => {
    zeke.push(oneAccount);
    zeke.pushWorkspaces(workspaces);
  });
};

const launcher = () => screen.findByRole("region", { name: "Choose where to start" });

describe("Choose where to start", () => {
  it("shows after a fresh sign-in into two workspaces, and one click opens one", async () => {
    const zeke = stubZeke({ view: emptyView, unread: notesUnread });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { name: "Sign in to Zeke" });
    signIn(zeke, adaIn(engine, notes));

    const card = await launcher();
    expect(screen.queryByRole("complementary", { name: "Zeke" })).toBeNull();
    expect(card.textContent).toContain("ada@test.invalid");
    const rows = within(within(card).getByRole("list")).getAllByRole("button");
    expect(rows.map((row) => row.textContent)).toEqual([
      "AAnalytical EngineOwner",
      "NnotesMemberUnread",
    ]);
    // No checkboxes: each row is one click.
    expect(within(card).queryByRole("checkbox")).toBeNull();

    await user.click(rows[1]!);
    expect(zeke.workspaceCalls).toEqual([
      { name: "selectWorkspace", arguments: [adaAccount.id, notes.id] },
    ]);
    expect(await screen.findByRole("complementary", { name: "Zeke" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Choose where to start" })).toBeNull();
  });

  it("shows each workspace's picture, or its initial when it has none", async () => {
    const zeke = stubZeke({ view: emptyView });
    render(<App />);
    await screen.findByRole("heading", { name: "Sign in to Zeke" });
    const pictured = { ...engine, iconVersion: 2 };
    signIn(zeke, adaIn(pictured, notes));

    const card = await launcher();
    const [engineRow, notesRow] = within(within(card).getByRole("list")).getAllByRole("button");
    const picture = engineRow?.querySelector('[data-slot="workspace-avatar"] img');
    expect(picture?.getAttribute("src")).toBe(
      workspaceIconPictureUrl({ accountId: adaAccount.id, workspaceId: engine.id, version: 2 }),
    );
    expect(picture?.className).toContain("object-cover");
    expect(engineRow?.textContent).toBe("Analytical EngineOwner");
    expect(notesRow?.querySelector('[data-slot="workspace-avatar"]')?.textContent).toBe("N");
  });

  it("goes straight into the one workspace after a fresh sign-in", async () => {
    const zeke = stubZeke({ view: emptyView });
    render(<App />);
    await screen.findByRole("heading", { name: "Sign in to Zeke" });
    signIn(zeke, adaIn(engine));
    expect(
      await screen.findByRole("heading", { level: 1, name: "Analytical Engine" }),
    ).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Choose where to start" })).toBeNull();
  });

  it("is not shown when Zeke opens already signed in, which restores the last workspace", async () => {
    stubZeke({ view: oneAccount, workspaces: adaIn(engine, notes) });
    render(<App />);
    expect(
      await screen.findByRole("heading", { level: 1, name: "Analytical Engine" }),
    ).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Choose where to start" })).toBeNull();
  });

  it("waits for the new account's list before choosing, showing Loading meanwhile", async () => {
    const zeke = stubZeke({ view: emptyView });
    render(<App />);
    await screen.findByRole("heading", { name: "Sign in to Zeke" });
    act(() => zeke.push(waiting));
    act(() => {
      zeke.push(oneAccount);
      zeke.pushWorkspaces({
        ...adaIn(engine, notes),
        accounts: [{ accountId: adaAccount.id, status: "loading", workspaces: [] }],
        selected: null,
      });
    });
    expect((await screen.findByRole("status")).textContent).toBe("Loading your workspaces…");
    act(() => zeke.pushWorkspaces(adaIn(engine, notes)));
    expect(await launcher()).toBeTruthy();
  });

  it("creates a workspace from + Create a workspace, with Back to the list", async () => {
    const zeke = stubZeke({ view: emptyView });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { name: "Sign in to Zeke" });
    signIn(zeke, adaIn(engine, notes));

    await user.click(within(await launcher()).getByRole("button", { name: "Create a workspace" }));
    expect(screen.getByRole("heading", { name: "Name your workspace" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Join with a code" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Back" }));
    await user.click(within(await launcher()).getByRole("button", { name: "Create a workspace" }));
    await user.type(screen.getByRole("textbox", { name: "Workspace name" }), "Babbage{Enter}");
    expect(zeke.workspaceCalls).toEqual([
      { name: "createWorkspace", arguments: [adaAccount.id, "Babbage"] },
    ]);
    // Created: step 2 on the canvas, then Skip shows the workspace the
    // main process selected, not the launcher again.
    await user.click(await screen.findByRole("button", { name: "Skip for now — go to #general" }));
    expect(await screen.findByRole("complementary", { name: "Zeke" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Choose where to start" })).toBeNull();
  });

  it("opens Join with a code, without a ticket icon, and Back returns to the list", async () => {
    const zeke = stubZeke({ view: emptyView });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { name: "Sign in to Zeke" });
    signIn(zeke, adaIn(engine, notes));

    const join = within(await launcher()).getByRole("button", { name: "Join with a code" });
    expect(join.querySelector("svg")).toBeNull();
    await user.click(join);
    expect(await screen.findByRole("region", { name: "Join with a code" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(await launcher()).toBeTruthy();
  });

  it("returns to the list after Not now on an invite pasted from it, and leaves once joined", async () => {
    const zeke = stubZeke({
      view: emptyView,
      answerJoin: {
        pasteInviteCode: {
          ...emptyJoin,
          invite: {
            status: "ready",
            workspaceName: "Babbage",
            role: "member",
            alreadyMember: false,
          },
        },
        dismissInvite: emptyJoin,
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { name: "Sign in to Zeke" });
    signIn(zeke, adaIn(engine, notes));

    await user.click(within(await launcher()).getByRole("button", { name: "Join with a code" }));
    await user.type(screen.getByRole("textbox", { name: "Invite link or code" }), "abc{Enter}");
    const invite = await screen.findByRole("region", { name: "Join Babbage as a member" });
    await user.click(within(invite).getByRole("button", { name: "Not now" }));
    expect(await launcher()).toBeTruthy();

    act(() =>
      zeke.pushJoin({
        ...emptyJoin,
        invite: {
          status: "joined",
          workspaceName: "Babbage",
          role: "member",
          alreadyMember: false,
        },
      }),
    );
    // Joined: the workspace shows, and the dialog says so over it.
    expect(await screen.findByRole("dialog", { name: "You joined Babbage" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Choose where to start" })).toBeNull();
  });

  it("signs in another account from Switch account when only one is signed in", async () => {
    const zeke = stubZeke({
      view: emptyView,
      answer: { startSignIn: { ...oneAccount, signIn: "waiting" } },
    });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { name: "Sign in to Zeke" });
    signIn(zeke, adaIn(engine, notes));

    await user.click(within(await launcher()).getByRole("button", { name: "Switch account" }));
    expect(zeke.calls).toEqual([{ name: "startSignIn" }]);
    // The wait for the browser, with Cancel back to the list.
    expect(await screen.findByRole("textbox", { name: "Paste code" })).toBeTruthy();
    act(() => zeke.push(oneAccount));
    expect(await launcher()).toBeTruthy();
  });

  it("shows sign-in errors on the launcher when Switch account fails", async () => {
    const problem = "Zeke could not open your browser.";
    const zeke = stubZeke({
      view: emptyView,
      answer: { startSignIn: { ...oneAccount, notice: problem } },
    });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { name: "Sign in to Zeke" });
    signIn(zeke, adaIn(engine, notes));

    await user.click(within(await launcher()).getByRole("button", { name: "Switch account" }));
    expect((await screen.findByRole("alert")).textContent).toBe(problem);
  });

  it("offers the other accounts from Switch account, and picking one leaves the launcher", async () => {
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [{ ...grace, status: "signed-out" }] },
    });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { name: "Sign in to Zeke" });
    act(() => zeke.push(waiting));
    act(() => {
      zeke.push(twoAccounts);
      zeke.pushWorkspaces(adaIn(engine, notes));
    });

    await user.click(within(await launcher()).getByRole("button", { name: "Switch account" }));
    await user.click(await screen.findByRole("menuitem", { name: "grace@test.invalid" }));
    expect(zeke.workspaceCalls).toEqual([{ name: "selectAccount", arguments: [grace.id] }]);
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Choose where to start" })).toBeNull(),
    );
  });
});

describe("The onboarding canvas", () => {
  it("shows a list that could not load as a problem with Try again, never the create screen", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: {
        ...emptyWorkspaces,
        accounts: [{ accountId: adaAccount.id, status: "unreachable", workspaces: [] }],
      },
    });
    const user = userEvent.setup();
    render(<App />);
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Zeke could not load your workspaces.",
    );
    expect(screen.queryByRole("complementary", { name: "Zeke" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Create a workspace" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(zeke.workspaceCalls).toEqual([{ name: "refreshWorkspaces", arguments: [] }]);
  });

  it("shows the first workspace's create screen on the canvas, with Join with a code", async () => {
    stubZeke({ view: oneAccount, workspaces: adaIn() });
    render(<App />);
    expect(
      await screen.findByRole("heading", { level: 1, name: "Name your workspace" }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Join with a code" })).toBeTruthy();
    expect(screen.queryByRole("complementary", { name: "Zeke" })).toBeNull();
  });

  it("says sign-ins are not remembered on the create screen too", async () => {
    stubZeke({ view: { ...oneAccount, remembersAccounts: false }, workspaces: adaIn() });
    render(<App />);
    await screen.findByRole("heading", { name: "Name your workspace" });
    expect(screen.getByText(/cannot keep your sign-ins safely/)).toBeTruthy();
  });

  it("keeps outlived notices and See messages not sent visible after losing the last workspace", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: adaIn(),
      messages: {
        ...emptyMessages,
        notice: "You are no longer in Analytical Engine.",
        goneUnsent: [
          {
            accountId: adaAccount.id,
            workspaceId: engine.id,
            workspaceName: engine.name,
            channelId: "c-general",
            channelName: "general",
            clientMessageId: "m-unsent-1",
            text: "Draft that did not send",
            problem: null,
            canTryAgain: false,
            reply: null,
          },
        ],
      },
    });
    render(<App />);
    await screen.findByRole("heading", { name: "Name your workspace" });
    expect((await screen.findByRole("alert")).textContent).toBe(
      "You are no longer in Analytical Engine.",
    );
    expect(screen.getByRole("button", { name: "See messages not sent" })).toBeTruthy();
  });
});

describe("onboardingScreen", () => {
  const base = {
    accounts: oneAccount,
    workspaces: adaIn(engine),
    workspacesNotice: null,
    hasInvite: false,
    pasting: false,
    fresh: "idle",
    setup: null,
  } as const;
  const listed = (status: "unreachable" | "unconfirmed" | "loading" | "loaded") => ({
    ...base,
    workspaces: {
      ...adaIn(),
      accounts: [{ accountId: adaAccount.id, status, workspaces: [] }],
    },
  });

  it("is null with a workspace on screen, whatever an invite or paste", () => {
    expect(onboardingScreen(base)).toBeNull();
    expect(onboardingScreen({ ...base, hasInvite: true, pasting: true })).toBeNull();
  });

  it("never calls a failed or unconfirmed empty list no workspaces", () => {
    expect(onboardingScreen(listed("unreachable"))?.kind).toBe("problem");
    expect(onboardingScreen(listed("unconfirmed"))?.kind).toBe("problem");
    expect(onboardingScreen(listed("loading"))?.kind).toBe("loading");
    expect(onboardingScreen(listed("loaded"))?.kind).toBe("create");
  });

  it("puts an invite, then a paste, over every screen but starting", () => {
    expect(onboardingScreen({ ...base, accounts: emptyView, hasInvite: true })?.kind).toBe(
      "invite",
    );
    expect(onboardingScreen({ ...base, accounts: emptyView, pasting: true })?.kind).toBe(
      "paste-invite",
    );
    expect(onboardingScreen({ ...base, accounts: undefined, hasInvite: true })?.kind).toBe(
      "starting",
    );
  });

  it("shows the launcher only with two or more workspaces", () => {
    expect(onboardingScreen({ ...base, fresh: "launcher" })).toBeNull();
    expect(
      onboardingScreen({ ...base, workspaces: adaIn(engine, notes), fresh: "launcher" })?.kind,
    ).toBe("launcher");
  });
});

describe("nextFreshSignIn", () => {
  it("stays idle for a run that opens signed in", () => {
    expect(nextFreshSignIn("idle", oneAccount, adaIn(engine, notes), null)).toBe("idle");
  });

  it("follows a sign-out to the launcher once the new list loads", () => {
    const pending = nextFreshSignIn("idle", emptyView, emptyWorkspaces, null);
    expect(pending).toBe("pending");
    expect(
      nextFreshSignIn(pending, { ...oneAccount, signIn: "finishing" }, adaIn(engine, notes), null),
    ).toBe("pending");
    expect(nextFreshSignIn(pending, oneAccount, emptyWorkspaces, null)).toBe("pending");
    expect(nextFreshSignIn(pending, oneAccount, adaIn(engine, notes), null)).toBe("launcher");
    expect(nextFreshSignIn(pending, oneAccount, adaIn(engine), null)).toBe("idle");
  });

  it("never opens the launcher for a sign-in that came with an invite", () => {
    const invite = {
      status: "ready",
      workspaceName: "Babbage",
      role: "member",
      alreadyMember: false,
    } as const;
    expect(nextFreshSignIn("pending", oneAccount, adaIn(engine, notes), invite)).toBe("idle");
    expect(nextFreshSignIn("launcher", oneAccount, adaIn(engine, notes), invite)).toBe("launcher");
    expect(
      nextFreshSignIn("launcher", oneAccount, adaIn(engine, notes), {
        ...invite,
        status: "joined",
      }),
    ).toBe("idle");
  });

  it("keeps waiting when the initial post-sign-in load fails, so Try again still reaches the launcher", () => {
    const failed: WorkspacesViewEncoded = {
      ...adaIn(),
      accounts: [{ accountId: adaAccount.id, status: "unreachable", workspaces: [] }],
    };
    const afterFail = nextFreshSignIn("pending", oneAccount, failed, null);
    expect(afterFail).toBe("pending");
    expect(nextFreshSignIn(afterFail, oneAccount, adaIn(engine, notes), null)).toBe("launcher");

    // Switching account from the launcher also holds across a failed initial load.
    const afterSwitchFail = nextFreshSignIn("launcher", oneAccount, failed, null);
    expect(afterSwitchFail).toBe("launcher");
    expect(nextFreshSignIn(afterSwitchFail, oneAccount, adaIn(engine, notes), null)).toBe(
      "launcher",
    );
  });
});

describe("Settings transitions during onboarding", () => {
  it("does not pop a modal JoinDialog over Settings opened from an onboarding invite, and keeps the invite on Back", async () => {
    stubZeke({
      view: emptyView,
      join: {
        ...emptyJoin,
        invite: {
          status: "sign-in-first",
          workspaceName: "Babbage",
          role: "member",
          alreadyMember: false,
        },
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("region", { name: "Join Babbage" });

    // Open Settings via the corner account menu.
    await openAccountsSettings(user);
    expect(screen.queryByRole("dialog")).toBeNull();

    // Closing Settings returns to the preserved invite card.
    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByRole("region", { name: "Join Babbage" })).toBeTruthy();
  });

  it("picking a workspace from the Rail while Settings is open leaves the launcher instead of bouncing back", async () => {
    const zeke = stubZeke({ view: emptyView });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { name: "Sign in to Zeke" });
    signIn(zeke, adaIn(engine, notes));
    await launcher();

    // Open Settings from the corner menu, then pick a workspace in the Rail.
    await openAccountsSettings(user);
    const switcher = await openWorkspaceSwitcher(user);
    await user.click(within(switcher).getByRole("menuitem", { name: "notes" }));
    expect(await screen.findByRole("complementary", { name: "Zeke" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Choose where to start" })).toBeNull();
  });

  it("closes Settings and shows Join with a code when clicked in the Rail during onboarding", async () => {
    stubZeke({ view: oneAccount, workspaces: adaIn() });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { name: "Name your workspace" });

    await openAccountsSettings(user);
    await chooseFromRailPlus(user, "Join with a code");
    expect(await screen.findByRole("region", { name: "Join with a code" })).toBeTruthy();
  });

  it("opens JoinDialog when a new invite link arrives while Settings is open over onboarding", async () => {
    const zeke = stubZeke({ view: oneAccount, workspaces: adaIn() });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { name: "Name your workspace" });

    await openAccountsSettings(user);
    act(() =>
      zeke.pushJoin({
        ...emptyJoin,
        invite: {
          status: "ready",
          workspaceName: "Babbage",
          role: "member",
          alreadyMember: false,
        },
      }),
    );
    expect(await screen.findByRole("dialog", { name: "Join Babbage as a member" })).toBeTruthy();
  });

  it("leaves the launcher immediately when a new workspace selection push arrives from Rail creation", async () => {
    const zeke = stubZeke({ view: emptyView });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { name: "Sign in to Zeke" });
    signIn(zeke, adaIn(engine, notes));
    await launcher();

    // Open Settings on General (non-Accounts), then simulate the main process
    // pushing a newly created workspace selection before invoke resolves.
    await user.click(await screen.findByRole("button", { name: "Account menu" }));
    await user.click(await screen.findByRole("menuitem", { name: "Settings" }));
    await screen.findByRole("heading", { level: 1, name: "General" });

    const babbage = { id: "w-babbage", name: "Babbage", role: "owner" } as const;
    act(() =>
      zeke.pushWorkspaces({
        _tag: "WorkspacesView",
        activeAccountId: adaAccount.id,
        accounts: [
          { accountId: adaAccount.id, status: "loaded", workspaces: [engine, notes, babbage] },
        ],
        selected: { accountId: adaAccount.id, workspaceId: babbage.id },
        notice: null,
      }),
    );
    expect(await screen.findByRole("heading", { level: 1, name: "Babbage" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Choose where to start" })).toBeNull();
  });
});
