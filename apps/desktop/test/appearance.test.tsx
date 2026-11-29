// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { WorkspacesViewEncoded } from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import {
  adaAccount,
  emptyMessages,
  emptyView,
  emptyWorkspaces,
  graceAccount,
  installDialogShims,
  stubZeke,
  systemAppearance,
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

/** Ada's Analytical Engine and Grace's Compilers; `selectedAccountId`'s is on screen. */
const workspacesOf = (selectedAccountId: string): WorkspacesViewEncoded => ({
  _tag: "WorkspacesView",
  accounts: [
    { accountId: adaAccount.id, status: "loaded", workspaces: [engine] },
    { accountId: grace.id, status: "loaded", workspaces: [compilers] },
  ],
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
  it("shows the account of the workspace on screen, with its workspace and role", async () => {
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
    expect(menu.textContent).not.toContain("Ada Lovelace");
  });

  it("names the theme group and checks the chosen theme", async () => {
    stubZeke({ view: { ...emptyView, accounts: [adaAccount] } });
    const user = userEvent.setup();
    render(<App />);

    const menu = await openMenu(user);
    const group = within(menu).getByRole("radiogroup", { name: "Theme" });
    const radios = within(group).getAllByRole("radio");
    expect(radios.map((radio) => radio.textContent)).toEqual(["System", "Light", "Dark"]);
    await waitFor(() =>
      expect(
        within(group).getByRole("radio", { name: "System" }).getAttribute("aria-checked"),
      ).toBe("true"),
    );
  });

  it("chooses a theme with a click and with the arrow keys", async () => {
    const zeke = stubZeke({ view: { ...emptyView, accounts: [adaAccount] } });
    const user = userEvent.setup();
    render(<App />);

    const menu = await openMenu(user);
    const group = within(menu).getByRole("radiogroup", { name: "Theme" });
    await user.click(within(group).getByRole("radio", { name: "Dark" }));
    expect(zeke.appearanceCalls).toEqual([{ name: "setTheme", theme: "dark" }]);
    const dark = within(group).getByRole("radio", { name: "Dark" });
    await waitFor(() => expect(dark.getAttribute("aria-checked")).toBe("true"));

    // Arrow keys wrap, as in any radio group: from Dark to System.
    dark.focus();
    await user.keyboard("{ArrowRight}");
    expect(zeke.appearanceCalls).toEqual([
      { name: "setTheme", theme: "dark" },
      { name: "setTheme", theme: "system" },
    ]);
  });

  it("moves the chosen theme when the menu bar chooses one", async () => {
    const zeke = stubZeke({ view: { ...emptyView, accounts: [adaAccount] } });
    const user = userEvent.setup();
    render(<App />);

    const menu = await openMenu(user);
    act(() => zeke.pushAppearance({ ...systemAppearance, theme: "light" }));
    const group = within(menu).getByRole("radiogroup", { name: "Theme" });
    expect(within(group).getByRole("radio", { name: "Light" }).getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(zeke.appearanceCalls).toEqual([]);
  });

  it("opens the Accounts dialog once the menu has closed, and focus returns to the button", async () => {
    stubZeke({ view: { ...emptyView, accounts: [adaAccount] } });
    const user = userEvent.setup();
    render(<App />);

    const menu = await openMenu(user);
    await user.click(within(menu).getByRole("button", { name: "Accounts" }));
    const dialog = await screen.findByRole("dialog", { name: "Accounts" });
    expect(screen.queryByRole("dialog", { name: "Account menu" })).toBeNull();
    expect(within(dialog).getByText(adaAccount.email)).toBeTruthy();

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Accounts" })).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Account menu" }));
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
  });

  it("opens the Accounts dialog with the notice when a sign-out from the menu has a problem", async () => {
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
    const dialog = await screen.findByRole("dialog", { name: "Accounts" });
    expect(dialog.textContent).toContain("That could not be saved.");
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

  it("offers the theme and Accounts with nobody signed in", async () => {
    stubZeke({ view: emptyView, workspaces: emptyWorkspaces });
    const user = userEvent.setup();
    render(<App />);

    const menu = await openMenu(user);
    expect(within(menu).getByRole("radiogroup", { name: "Theme" })).toBeTruthy();
    expect(within(menu).getByRole("button", { name: "Accounts" })).toBeTruthy();
    expect(within(menu).queryByRole("button", { name: "Sign out" })).toBeNull();
    expect(within(menu).queryByRole("button", { name: "Remove" })).toBeNull();
  });
});
