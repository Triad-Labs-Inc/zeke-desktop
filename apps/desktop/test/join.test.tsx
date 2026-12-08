// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { JoinViewEncoded, WorkspacesViewEncoded } from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import {
  adaAccount,
  emptyJoin,
  emptyView,
  emptyWorkspaces,
  graceAccount,
  installDialogShims,
  chooseFromRailPlus,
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
const compilers = { id: "w-compilers", name: "Compilers", role: "member" } as const;

const engineSelected = {
  ...emptyWorkspaces,
  accounts: [{ accountId: adaAccount.id, status: "loaded", workspaces: [engine] }],
  selected: { accountId: adaAccount.id, workspaceId: engine.id },
} satisfies WorkspacesViewEncoded;

const noWorkspaces = {
  ...emptyWorkspaces,
  accounts: [{ accountId: adaAccount.id, status: "loaded", workspaces: [] }],
} satisfies WorkspacesViewEncoded;

type Status = NonNullable<JoinViewEncoded["invite"]>["status"];

const inviteIn = (status: Status, extra: Partial<NonNullable<JoinViewEncoded["invite"]>> = {}) =>
  ({
    ...emptyJoin,
    invite: {
      status,
      workspaceName: status === "checking" ? null : "Compilers",
      role: status === "checking" ? null : "member",
      alreadyMember: false,
      ...extra,
    },
  }) satisfies JoinViewEncoded;

describe("The join dialog", () => {
  it("opens by itself when an invite arrives, and says it is checking", async () => {
    const zeke = stubZeke({ view: oneAccount, workspaces: engineSelected });
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Analytical Engine" });
    expect(screen.queryByRole("dialog")).toBeNull();
    act(() => zeke.pushJoin(inviteIn("checking")));
    const dialog = await screen.findByRole("dialog", { name: "Join a workspace" });
    expect(within(dialog).getByRole("status").textContent).toBe("Checking the invite…");
  });

  it("names the workspace, the role and the one account, and joins with it", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: engineSelected,
      join: inviteIn("ready"),
    });
    const user = userEvent.setup();
    render(<App />);
    const dialog = await screen.findByRole("dialog", { name: "Join Compilers as a member" });
    expect(within(dialog).queryByRole("radiogroup")).toBeNull();
    expect(dialog.textContent).toContain("You will join as Ada Lovelace (ada@test.invalid).");
    await user.click(within(dialog).getByRole("button", { name: "Join workspace" }));
    expect(zeke.joinCalls).toEqual([{ name: "joinWorkspace", arguments: [adaAccount.id] }]);
  });

  it("offers a choice of account when several are signed in, starting with the one on screen", async () => {
    const zeke = stubZeke({
      view: twoAccounts,
      workspaces: {
        ...emptyWorkspaces,
        accounts: [
          { accountId: adaAccount.id, status: "loaded", workspaces: [engine] },
          { accountId: grace.id, status: "loaded", workspaces: [compilers] },
        ],
        selected: { accountId: grace.id, workspaceId: compilers.id },
      },
      join: inviteIn("ready", { workspaceName: "Babbage", role: "guest" }),
    });
    const user = userEvent.setup();
    render(<App />);
    const dialog = await screen.findByRole("dialog", { name: "Join Babbage as a guest" });
    // An invite names no picture: the workspace's initial, as the rail draws one without.
    const avatar = dialog.querySelector('[data-slot="workspace-avatar"]');
    expect(avatar?.textContent).toBe("B");
    expect(avatar?.querySelector("img")).toBeNull();
    const group = within(dialog).getByRole("radiogroup", { name: "Join with" });
    expect(
      within(group)
        .getAllByRole("radio")
        .map((radio) => radio.getAttribute("aria-checked")),
    ).toEqual(["false", "true"]);
    await user.click(within(group).getByText("Ada Lovelace"));
    await user.click(within(dialog).getByRole("button", { name: "Join workspace" }));
    expect(zeke.joinCalls).toEqual([{ name: "joinWorkspace", arguments: [adaAccount.id] }]);
  });

  it("says it is joining, with Join unavailable meanwhile, and shows a problem", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: engineSelected,
      join: inviteIn("joining"),
    });
    render(<App />);
    const dialog = await screen.findByRole("dialog", { name: "Join Compilers as a member" });
    expect(within(dialog).getByRole("status").textContent).toBe("Joining…");
    const join = within(dialog).getByRole("button", { name: "Join workspace" });
    expect(join.hasAttribute("disabled") || join.hasAttribute("data-disabled")).toBe(true);
    const problem = "Zeke could not reach the server. Check your connection, then try again.";
    act(() => zeke.pushJoin({ ...inviteIn("ready"), notice: problem }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe(problem);
  });

  it.each([
    { alreadyMember: false, title: "You joined Compilers" },
    { alreadyMember: true, title: "You are already in Compilers" },
  ])("says $title, and Done closes it", async ({ alreadyMember, title }) => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: engineSelected,
      join: inviteIn("joined", { alreadyMember }),
      answerJoin: { dismissInvite: emptyJoin },
    });
    const user = userEvent.setup();
    render(<App />);
    const dialog = await screen.findByRole("dialog", { name: title });
    await user.click(within(dialog).getByRole("button", { name: "Done" }));
    expect(zeke.joinCalls).toEqual([{ name: "dismissInvite", arguments: [] }]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("says plainly that an invite does not work, with no detail", async () => {
    stubZeke({ view: oneAccount, workspaces: engineSelected, join: inviteIn("not-valid") });
    render(<App />);
    const dialog = await screen.findByRole("dialog", { name: "Join a workspace" });
    expect(within(dialog).getByRole("alert").textContent).toBe(
      "This invite does not work any more. Ask for a new one.",
    );
  });

  it("offers Try again when the server could not be asked", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: engineSelected,
      join: inviteIn("unreachable"),
      answerJoin: { retryInvite: inviteIn("ready") },
    });
    const user = userEvent.setup();
    render(<App />);
    const dialog = await screen.findByRole("dialog", { name: "Join a workspace" });
    expect(within(dialog).getByRole("alert").textContent).toBe(
      "Zeke could not reach the server to check this invite.",
    );
    await user.click(within(dialog).getByRole("button", { name: "Try again" }));
    expect(zeke.joinCalls).toEqual([{ name: "retryInvite", arguments: [] }]);
    expect(await screen.findByRole("dialog", { name: "Join Compilers as a member" })).toBeTruthy();
  });

  it("says why when the app talks to no server, and offers no retry", async () => {
    const problem = "This copy of Zeke has no server to sign in to.";
    stubZeke({
      view: oneAccount,
      workspaces: engineSelected,
      join: { ...inviteIn("no-server", { workspaceName: null, role: null }), notice: problem },
    });
    render(<App />);
    const dialog = await screen.findByRole("dialog", { name: "Join a workspace" });
    expect(within(dialog).getByRole("alert").textContent).toBe(problem);
    expect(within(dialog).queryByRole("button", { name: "Try again" })).toBeNull();
    // The dialog's own close button, and the footer's.
    expect(within(dialog).getAllByRole("button", { name: "Close" })).toHaveLength(2);
  });

  it.each([
    {
      how: "Not now",
      close: (user: ReturnType<typeof userEvent.setup>) =>
        user.click(screen.getByRole("button", { name: "Not now" })),
    },
    {
      how: "Escape",
      close: (user: ReturnType<typeof userEvent.setup>) => user.keyboard("{Escape}"),
    },
  ])("forgets the invite when closed with $how", async ({ close }) => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: engineSelected,
      join: inviteIn("ready"),
      answerJoin: { dismissInvite: emptyJoin },
    });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("dialog", { name: "Join Compilers as a member" });
    await close(user);
    expect(zeke.joinCalls).toEqual([{ name: "dismissInvite", arguments: [] }]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});

describe("An invite before signing in", () => {
  it("shows the invite as the canvas's card, with no rail, and keeps it through the sign-in", async () => {
    const zeke = stubZeke({ view: emptyView, join: inviteIn("sign-in-first") });
    const user = userEvent.setup();
    render(<App />);
    const card = await screen.findByRole("region", { name: "Join Compilers" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("complementary", { name: "Zeke" })).toBeNull();
    expect(card.textContent).toContain(
      "You are invited to join as a member. Zeke keeps this invite while you sign in, so you will not need the link again.",
    );
    await user.click(within(card).getByRole("button", { name: "Continue with Google to join" }));
    expect(zeke.calls).toEqual([{ name: "startSignIn" }]);

    // The browser is open: the card is the wait, still naming the workspace.
    act(() => zeke.push({ ...emptyView, signIn: "waiting" }));
    expect(await screen.findByRole("textbox", { name: "Paste code" })).toBeTruthy();
    expect(screen.getByText("Joining Compilers as a member")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Re-open browser" })).toBeTruthy();
    expect(zeke.joinCalls).toEqual([]);

    // Signed in, with no workspace yet: the main process sends the same invite, now ready.
    act(() => {
      zeke.push(oneAccount);
      zeke.pushWorkspaces(noWorkspaces);
      zeke.pushJoin(inviteIn("ready"));
    });
    const ready = await screen.findByRole("region", { name: "Join Compilers as a member" });
    await user.click(within(ready).getByRole("button", { name: "Join workspace" }));
    expect(zeke.joinCalls).toEqual([{ name: "joinWorkspace", arguments: [adaAccount.id] }]);
  });

  it("forgets the invite with Not now, back to sign-in", async () => {
    const zeke = stubZeke({
      view: emptyView,
      join: inviteIn("sign-in-first"),
      answerJoin: { dismissInvite: emptyJoin },
    });
    const user = userEvent.setup();
    render(<App />);
    const card = await screen.findByRole("region", { name: "Join Compilers" });
    await user.click(within(card).getByRole("button", { name: "Not now" }));
    expect(zeke.joinCalls).toEqual([{ name: "dismissInvite", arguments: [] }]);
    expect(await screen.findByRole("heading", { name: "Sign in to Zeke" })).toBeTruthy();
  });

  it("never traps a sign-in through an invite on Choose where to start", async () => {
    const zeke = stubZeke({ view: emptyView, join: inviteIn("sign-in-first") });
    render(<App />);
    await screen.findByRole("region", { name: "Join Compilers" });
    act(() => zeke.push({ ...emptyView, signIn: "waiting" }));
    act(() => {
      zeke.push(oneAccount);
      zeke.pushWorkspaces({
        ...emptyWorkspaces,
        accounts: [{ accountId: adaAccount.id, status: "loaded", workspaces: [engine, compilers] }],
        selected: { accountId: adaAccount.id, workspaceId: engine.id },
      });
      zeke.pushJoin(inviteIn("ready"));
    });
    // The workspace shows, with the join dialog over it.
    const dialog = await screen.findByRole("dialog", { name: "Join Compilers as a member" });
    expect(within(dialog).getByRole("button", { name: "Join workspace" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Choose where to start" })).toBeNull();
    expect(await screen.findByRole("complementary", { name: "Zeke" })).toBeTruthy();
  });

  it("asks to check again, not to sign in, while an account is not confirmed", async () => {
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [{ ...adaAccount, status: "unreachable" }] },
      join: inviteIn("sign-in-first"),
    });
    const user = userEvent.setup();
    render(<App />);
    const card = await screen.findByRole("region", { name: "Join Compilers" });
    expect(within(card).queryByRole("button", { name: "Continue with Google to join" })).toBeNull();
    await user.click(within(card).getByRole("button", { name: "Check again" }));
    expect(zeke.calls).toEqual([{ name: "checkAccounts" }]);
  });
});

describe("An invite with no workspace on screen", () => {
  it("offers a choice of account on the canvas's card when several are signed in", async () => {
    const zeke = stubZeke({
      view: twoAccounts,
      workspaces: noWorkspaces,
      join: inviteIn("ready"),
      answerJoin: { dismissInvite: emptyJoin },
    });
    const user = userEvent.setup();
    render(<App />);
    const card = await screen.findByRole("region", { name: "Join Compilers as a member" });
    expect(screen.queryByRole("dialog")).toBeNull();
    const group = within(card).getByRole("radiogroup", { name: "Join with" });
    expect(within(group).getAllByRole("radio")).toHaveLength(2);
    await user.click(within(group).getByText("Grace Hopper"));
    await user.click(within(card).getByRole("button", { name: "Join workspace" }));
    expect(zeke.joinCalls).toEqual([{ name: "joinWorkspace", arguments: [grace.id] }]);
  });

  it.each([
    {
      status: "not-valid",
      role: "alert",
      text: "This invite does not work any more. Ask for a new one.",
    },
    { status: "checking", role: "status", text: "Checking the invite…" },
    {
      status: "unreachable",
      role: "alert",
      text: "Zeke could not reach the server to check this invite.",
    },
  ] as const)("says $status calmly on the card, never the create screen", async (each) => {
    stubZeke({ view: oneAccount, workspaces: noWorkspaces, join: inviteIn(each.status) });
    render(<App />);
    const card = await screen.findByRole("region", { name: "Join a workspace" });
    expect(within(card).getByRole(each.role).textContent).toBe(each.text);
    expect(screen.queryByRole("heading", { name: "Create a workspace" })).toBeNull();
  });
});

describe("Join with a code", () => {
  it("is offered beside Name your workspace, and a working code turns into the invite", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: noWorkspaces,
      answerJoin: { pasteInviteCode: inviteIn("checking") },
    });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { name: "Name your workspace" });
    await user.click(
      within(screen.getByRole("main")).getByRole("button", { name: "Join with a code" }),
    );
    // No workspace on screen: the canvas's card, not a dialog.
    const card = await screen.findByRole("region", { name: "Join with a code" });
    expect(screen.queryByRole("dialog")).toBeNull();
    const field = within(card).getByRole("textbox", { name: "Invite link or code" });
    expect(field.getAttribute("maxlength")).toBe("2048");
    await user.type(field, "http://localhost:1337/invite#abc{Enter}");
    expect(zeke.joinCalls).toEqual([
      { name: "pasteInviteCode", arguments: ["http://localhost:1337/invite#abc"] },
    ]);
    expect(await screen.findByRole("region", { name: "Join a workspace" })).toBeTruthy();
  });

  it("is offered in the rail, shows a problem beside the field, and Cancel sends nothing more", async () => {
    const problem = "That is not a Zeke invite link or code. Copy the whole link again.";
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: engineSelected,
      join: { ...emptyJoin, notice: "An old problem." },
      answerJoin: { pasteInviteCode: { ...emptyJoin, notice: problem } },
    });
    const user = userEvent.setup();
    render(<App />);
    const rail = await screen.findByRole("complementary", { name: "Zeke" });
    const open = await within(rail).findByRole("button", { name: "Create or join" });
    await chooseFromRailPlus(user, "Join with a code");
    const dialog = await screen.findByRole("dialog", { name: "Join with a code" });
    // A notice from before this opening is not shown.
    expect(within(dialog).queryByRole("alert")).toBeNull();
    const continueButton = within(dialog).getByRole("button", { name: "Continue" });
    expect(
      continueButton.hasAttribute("disabled") || continueButton.hasAttribute("data-disabled"),
    ).toBe(true);
    await user.type(within(dialog).getByRole("textbox", { name: "Invite link or code" }), "hello");
    await user.click(continueButton);
    expect((await within(dialog).findByRole("alert")).textContent).toBe(problem);

    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(zeke.joinCalls).toEqual([{ name: "pasteInviteCode", arguments: ["hello"] }]);
    await waitFor(() => expect(document.activeElement).toBe(open));
  });

  it("is not in the rail while nobody is signed in", async () => {
    stubZeke({ view: emptyView });
    render(<App />);
    await screen.findByRole("button", { name: "Continue with Google" });
    expect(screen.queryByRole("button", { name: "Join with a code" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Create or join" })).toBeNull();
  });
});
