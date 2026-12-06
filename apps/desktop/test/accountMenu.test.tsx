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
  openAccountsSettings,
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
  return screen.findByRole("menu", { name: "Account menu" });
}

/** A submenu, which its trigger names ("Switch account 2", "Appearance System"). */
const submenu = (trigger: "Switch account" | "Appearance") =>
  screen.findByRole("menu", { name: new RegExp(`^${trigger}`) });

/** How many presses walk any of the menus here, so a missed item fails rather than hangs. */
const maxPresses = 12;

/** Opens Switch account's flyout with a click and resolves to it. */
async function openSwitcher(user: ReturnType<typeof userEvent.setup>, menu: HTMLElement) {
  await user.click(within(menu).getByRole("menuitem", { name: /^Switch account/ }));
  await waitFor(() => expect(screen.getAllByRole("menu")).toHaveLength(2));
  return submenu("Switch account");
}

describe("The account menu", () => {
  it("shows the active account with its workspace and role, and never lists the accounts inline", async () => {
    stubZeke({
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
    // Only the account on screen; every other one waits behind Switch account.
    expect(menu.textContent).not.toContain(adaAccount.email);
    expect(menu.textContent).not.toContain("Ada Lovelace");
    expect(within(menu).getByRole("menuitem", { name: /^Switch account/ }).textContent).toBe(
      "Switch account2",
    );
  });

  it("switches account from the Switch account flyout, the active one checked", async () => {
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount, grace] },
      workspaces: workspacesOf(grace.id),
    });
    const user = userEvent.setup();
    render(<App />);

    const switcher = await openSwitcher(user, await openMenu(user));
    const graceOption = within(switcher).getByRole("menuitem", { name: new RegExp(grace.email) });
    const adaOption = within(switcher).getByRole("menuitem", {
      name: new RegExp(adaAccount.email),
    });
    expect(graceOption.getAttribute("aria-current")).toBe("true");
    expect(adaOption.getAttribute("aria-current")).toBeNull();
    expect(
      within(switcher).getByRole("menuitem", { name: "Add another Google account" }),
    ).toBeTruthy();

    await user.click(adaOption);
    await waitFor(() =>
      expect(zeke.workspaceCalls).toEqual([{ name: "selectAccount", arguments: [adaAccount.id] }]),
    );
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("opens the flyout when the pointer rests on Switch account", async () => {
    stubZeke({
      view: { ...emptyView, accounts: [adaAccount, grace] },
      workspaces: workspacesOf(grace.id),
    });
    const user = userEvent.setup();
    render(<App />);

    const menu = await openMenu(user);
    await user.hover(within(menu).getByRole("menuitem", { name: /^Switch account/ }));
    await waitFor(() => expect(screen.getAllByRole("menu")).toHaveLength(2));
    expect((await submenu("Switch account")).textContent).toContain(adaAccount.email);
  });

  it("reaches the flyout from the keyboard: ArrowRight opens it, Escape closes it alone", async () => {
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount, grace] },
      workspaces: workspacesOf(grace.id),
    });
    const user = userEvent.setup();
    render(<App />);

    const button = await screen.findByRole("button", { name: "Account menu" });
    button.focus();
    await user.keyboard("{Enter}");
    const menu = await screen.findByRole("menu", { name: "Account menu" });
    const trigger = within(menu).getByRole("menuitem", { name: /^Switch account/ });
    trigger.focus();
    await user.keyboard("{ArrowRight}");
    await waitFor(() => expect(screen.getAllByRole("menu")).toHaveLength(2));
    const switcher = await submenu("Switch account");
    await waitFor(() => expect(switcher.contains(document.activeElement)).toBe(true));

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.getAllByRole("menu")).toHaveLength(1));
    expect(document.activeElement).toBe(trigger);

    await user.keyboard("{ArrowRight}");
    await waitFor(() => expect(screen.getAllByRole("menu")).toHaveLength(2));
    const again = await submenu("Switch account");
    await waitFor(() => expect(again.contains(document.activeElement)).toBe(true));
    // Down to Ada, then Enter.
    for (
      let presses = 0;
      !document.activeElement?.textContent?.includes(adaAccount.email);
      presses += 1
    ) {
      expect(presses).toBeLessThan(maxPresses);
      await user.keyboard("{ArrowDown}");
    }
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(zeke.workspaceCalls).toEqual([{ name: "selectAccount", arguments: [adaAccount.id] }]),
    );
  });

  it("offers Notifications, Appearance, Settings with its shortcut, Check for updates…, Switch account and Sign out", async () => {
    stubZeke({ view: { ...emptyView, accounts: [adaAccount] }, workspaces: adaInEngine });
    const user = userEvent.setup();
    render(<App />);

    const menu = await openMenu(user);
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual([
      "Notifications",
      "AppearanceSystem",
      "SettingsCtrl+,",
      "Check for updates…",
      "Switch account1",
      "Sign out",
    ]);
    // The hint is for the eye; screen readers hear the shortcut from aria-keyshortcuts.
    const settings = within(menu).getByRole("menuitem", { name: "Settings" });
    expect(settings.getAttribute("aria-keyshortcuts")).toBe("Control+,");
  });

  it("changes the theme from Appearance", async () => {
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces: adaInEngine,
    });
    const user = userEvent.setup();
    render(<App />);

    const menu = await openMenu(user);
    await user.click(within(menu).getByRole("menuitem", { name: /^Appearance/ }));
    const appearance = await submenu("Appearance");
    const system = within(appearance).getByRole("menuitemradio", { name: "System" });
    expect(system.getAttribute("aria-checked")).toBe("true");
    await user.click(within(appearance).getByRole("menuitemradio", { name: "Dark" }));
    expect(zeke.appearanceCalls).toEqual([{ name: "setTheme", theme: "dark" }]);
  });

  it("opens Settings at Accounts and starts sign-in from Add another Google account", async () => {
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces: adaInEngine,
    });
    const user = userEvent.setup();
    render(<App />);

    const switcher = await openSwitcher(user, await openMenu(user));
    await user.click(
      within(switcher).getByRole("menuitem", { name: "Add another Google account" }),
    );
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

    const page = await openAccountsSettings(user);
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
    const settings = within(menu).getByRole("menuitem", { name: "Settings" });
    expect(settings.textContent).toBe("Settings⌘,");
    expect(settings.getAttribute("aria-keyshortcuts")).toBe("Meta+,");
  });

  it("opens Settings once the menu has closed, and Escape gives the focus back to the button", async () => {
    stubZeke({ view: { ...emptyView, accounts: [adaAccount] }, workspaces: adaInEngine });
    const user = userEvent.setup();
    render(<App />);

    const menu = await openMenu(user);
    await user.click(within(menu).getByRole("menuitem", { name: "Settings" }));
    const page = await screen.findByRole("main", { name: "General" });
    expect(screen.queryByRole("menu", { name: "Account menu" })).toBeNull();
    expect(document.activeElement).toBe(within(page).getByRole("heading", { level: 1 }));

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("main", { name: "General" })).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Account menu" }));
  });

  it("opens Settings at Accounts from Manage accounts", async () => {
    stubZeke({ view: { ...emptyView, accounts: [adaAccount] }, workspaces: adaInEngine });
    const user = userEvent.setup();
    render(<App />);

    const page = await openAccountsSettings(user);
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
    await user.click(within(menu).getByRole("menuitem", { name: "Sign out" }));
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
    await user.click(within(menu).getByRole("menuitem", { name: "Sign out" }));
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
    await user.click(within(menu).getByRole("menuitem", { name: "Sign out" }));
    let confirm = await screen.findByRole("alertdialog", {
      name: `Sign out of ${adaAccount.email}?`,
    });
    expect(confirm.textContent).toContain(
      "2 messages have not been sent. Signing out deletes them.",
    );
    await user.click(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(zeke.calls).toEqual([]);

    menu = await openMenu(user);
    await user.click(within(menu).getByRole("menuitem", { name: "Sign out" }));
    confirm = await screen.findByRole("alertdialog");
    await user.click(within(confirm).getByRole("button", { name: "Sign out anyway" }));
    expect(zeke.calls).toEqual([{ name: "signOut", argument: adaAccount.id }]);
  });

  it("reads Remove for a signed-out account", async () => {
    stubZeke({ view: { ...emptyView, accounts: [{ ...adaAccount, status: "signed-out" }] } });
    const user = userEvent.setup();
    render(<App />);

    const menu = await openMenu(user);
    expect(within(menu).getByRole("menuitem", { name: "Remove" })).toBeTruthy();
    expect(within(menu).queryByRole("menuitem", { name: "Sign out" })).toBeNull();
  });

  it("offers Settings and Accounts with nobody signed in", async () => {
    stubZeke({ view: emptyView, workspaces: emptyWorkspaces });
    const user = userEvent.setup();
    render(<App />);

    const menu = await openMenu(user);
    expect(within(menu).getByRole("menuitem", { name: "Settings" })).toBeTruthy();
    expect(within(menu).getByRole("menuitem", { name: "Accounts" })).toBeTruthy();
    expect(within(menu).queryByRole("menuitem", { name: "Sign out" })).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: "Remove" })).toBeNull();
  });
});
