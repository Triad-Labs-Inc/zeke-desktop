// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { WorkspacesViewEncoded } from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import {
  adaAccount,
  adaInEngine,
  emptyMessages,
  emptyView,
  emptyWorkspaces,
  graceAccount,
  installDialogShims,
  stubZeke,
} from "./fakeZeke.tsx";

installDialogShims();

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const grace = { ...graceAccount, status: "signed-in" } as const;
const engine = { id: "w-engine", name: "Analytical Engine", role: "owner" } as const;
const compilers = { id: "w-compilers", name: "Compilers", role: "member" } as const;

/** Active account's workspace view, matching main's active-account-only contract. */
const workspacesOf = (selectedAccountId: string): WorkspacesViewEncoded => ({
  _tag: "WorkspacesView",
  activeAccountId: selectedAccountId,
  accounts:
    selectedAccountId === adaAccount.id
      ? [{ accountId: adaAccount.id, status: "loaded", workspaces: [engine] }]
      : [{ accountId: grace.id, status: "loaded", workspaces: [compilers] }],
  selected:
    selectedAccountId === adaAccount.id
      ? { accountId: adaAccount.id, workspaceId: engine.id }
      : { accountId: grace.id, workspaceId: compilers.id },
  notice: null,
});

/** Opens the account menu and resolves to it. */
async function openMenu(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: "Account menu" }));
  return screen.findByRole("dialog", { name: "Account menu" });
}

describe("The account menu", () => {
  it("shows the active account with its workspace and role, plus a 1-click switcher when multiple are signed in", async () => {
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount, grace] },
      workspaces: workspacesOf(grace.id),
    });
    const user = userEvent.setup();
    render(<App />);

    const button = await screen.findByRole("button", { name: "Account menu" });
    await waitFor(() => expect(button.textContent).toBe("G"));
    const menu = await openMenu(user);
    expect(menu.textContent).toContain("Grace Hopper");
    expect(menu.textContent).toContain("Compilers · Member");

    const switcher = within(menu).getByRole("group", { name: "Switch account" });
    const graceOption = within(switcher).getByRole("button", { name: /Grace Hopper/ });
    const adaOption = within(switcher).getByRole("button", { name: /Ada Lovelace/ });
    expect(graceOption.getAttribute("aria-current")).toBe("true");
    expect(adaOption.getAttribute("aria-current")).toBeNull();

    await user.click(adaOption);
    expect(zeke.workspaceCalls).toEqual([{ name: "selectAccount", arguments: [adaAccount.id] }]);
  });

  it("offers Settings with its shortcut, Notifications, Accounts, Add account, Check for updates… and Sign out, and no theme", async () => {
    stubZeke({ view: { ...emptyView, accounts: [adaAccount] }, workspaces: adaInEngine });
    const user = userEvent.setup();
    render(<App />);

    const menu = await openMenu(user);
    expect(
      within(menu)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual([
      "SettingsCtrl+,",
      "Notifications",
      "Accounts",
      "Add account",
      "Check for updates…",
      "Sign out",
    ]);
    // The hint is for the eye; screen readers hear the shortcut from aria-keyshortcuts.
    const settings = within(menu).getByRole("button", { name: "Settings" });
    expect(settings.getAttribute("aria-keyshortcuts")).toBe("Control+,");
    expect(within(menu).queryByRole("radiogroup")).toBeNull();
    expect(menu.textContent).not.toContain("Theme");
  });

  it("opens Settings at Accounts and starts sign-in from Add account", async () => {
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces: adaInEngine,
    });
    const user = userEvent.setup();
    render(<App />);

    const menu = await openMenu(user);
    await user.click(within(menu).getByRole("button", { name: "Add account" }));
    await screen.findByRole("main", { name: "Accounts" });
    expect(zeke.calls).toEqual([{ name: "startSignIn" }]);
  });

  it("shows Active and Switch in Settings › Accounts and switches cleanly", async () => {
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount, grace] },
      workspaces: workspacesOf(grace.id),
    });
    const user = userEvent.setup();
    render(<App />);

    const menu = await openMenu(user);
    await user.click(within(menu).getByRole("button", { name: "Accounts" }));
    const page = await screen.findByRole("main", { name: "Accounts" });
    expect(within(page).getByText("Active")).toBeTruthy();
    const switchToAda = within(page).getByRole("button", {
      name: `Switch to ${adaAccount.email}`,
    });
    expect(within(page).queryByRole("button", { name: `Switch to ${grace.email}` })).toBeNull();
    await user.click(switchToAda);
    expect(zeke.workspaceCalls).toEqual([{ name: "selectAccount", arguments: [adaAccount.id] }]);
  });

  it("shows ⌘, on macOS", async () => {
    stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces: adaInEngine,
      titleBar: "inset",
    });
    const user = userEvent.setup();
    render(<App />);

    const menu = await openMenu(user);
    const settings = within(menu).getByRole("button", { name: "Settings" });
    expect(settings.textContent).toBe("Settings⌘,");
    expect(settings.getAttribute("aria-keyshortcuts")).toBe("Meta+,");
  });

  it("opens Settings once the menu has closed, and Escape gives the focus back to the button", async () => {
    stubZeke({ view: { ...emptyView, accounts: [adaAccount] }, workspaces: adaInEngine });
    const user = userEvent.setup();
    render(<App />);

    const menu = await openMenu(user);
    await user.click(within(menu).getByRole("button", { name: "Settings" }));
    const page = await screen.findByRole("main", { name: "General" });
    expect(screen.queryByRole("dialog", { name: "Account menu" })).toBeNull();
    expect(document.activeElement).toBe(within(page).getByRole("heading", { level: 1 }));

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("main", { name: "General" })).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Account menu" }));
  });

  it("opens Settings at Accounts from its Accounts row", async () => {
    stubZeke({ view: { ...emptyView, accounts: [adaAccount] }, workspaces: adaInEngine });
    const user = userEvent.setup();
    render(<App />);

    const menu = await openMenu(user);
    await user.click(within(menu).getByRole("button", { name: "Accounts" }));
    const page = await screen.findByRole("main", { name: "Accounts" });
    expect(within(page).getByText(adaAccount.email)).toBeTruthy();
  });

  it("signs out the account it shows at once when nothing waits", async () => {
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount, grace] },
      workspaces: workspacesOf(grace.id),
    });
    const user = userEvent.setup();
    render(<App />);

    const menu = await openMenu(user);
    await user.click(within(menu).getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(zeke.calls).toEqual([{ name: "signOut", argument: grace.id }]));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.queryByRole("main", { name: "Accounts" })).toBeNull();
  });

  it("opens Settings at Accounts with the notice when a sign-out from the menu has a problem", async () => {
    const accounts = [adaAccount, grace];
    stubZeke({
      view: { ...emptyView, accounts },
      workspaces: workspacesOf(grace.id),
      answer: { signOut: { ...emptyView, accounts, notice: "That could not be saved." } },
    });
    const user = userEvent.setup();
    render(<App />);

    const menu = await openMenu(user);
    await user.click(within(menu).getByRole("button", { name: "Sign out" }));
    const page = await screen.findByRole("main", { name: "Accounts" });
    expect(page.textContent).toContain("That could not be saved.");
  });

  it("asks before signing out when messages wait, and Cancel keeps everything", async () => {
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces: workspacesOf(adaAccount.id),
      messages: {
        ...emptyMessages,
        unsentCounts: [
          {
            accountId: adaAccount.id,
            workspaceId: engine.id,
            channelId: "c-general",
            waiting: 2,
            notSent: 0,
            gone: 0,
          },
        ],
      },
    });
    const user = userEvent.setup();
    render(<App />);

    let menu = await openMenu(user);
    await user.click(within(menu).getByRole("button", { name: "Sign out" }));
    let confirm = await screen.findByRole("alertdialog", {
      name: `Sign out of ${adaAccount.email}?`,
    });
    expect(confirm.textContent).toContain(
      "2 messages have not been sent. Signing out deletes them.",
    );
    await user.click(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(zeke.calls).toEqual([]);

    menu = await openMenu(user);
    await user.click(within(menu).getByRole("button", { name: "Sign out" }));
    confirm = await screen.findByRole("alertdialog");
    await user.click(within(confirm).getByRole("button", { name: "Sign out anyway" }));
    expect(zeke.calls).toEqual([{ name: "signOut", argument: adaAccount.id }]);
  });

  it("reads Remove for a signed-out account", async () => {
    stubZeke({ view: { ...emptyView, accounts: [{ ...adaAccount, status: "signed-out" }] } });
    const user = userEvent.setup();
    render(<App />);

    const menu = await openMenu(user);
    expect(within(menu).getByRole("button", { name: "Remove" })).toBeTruthy();
    expect(within(menu).queryByRole("button", { name: "Sign out" })).toBeNull();
  });

  it("offers Settings and Accounts with nobody signed in", async () => {
    stubZeke({ view: emptyView, workspaces: emptyWorkspaces });
    const user = userEvent.setup();
    render(<App />);

    const menu = await openMenu(user);
    expect(within(menu).getByRole("button", { name: "Settings" })).toBeTruthy();
    expect(within(menu).getByRole("button", { name: "Accounts" })).toBeTruthy();
    expect(within(menu).queryByRole("button", { name: "Sign out" })).toBeNull();
    expect(within(menu).queryByRole("button", { name: "Remove" })).toBeNull();
  });
});
