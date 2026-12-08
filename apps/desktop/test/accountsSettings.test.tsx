// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { MessagesViewEncoded, WorkspacesViewEncoded } from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import {
  adaAccount,
  emptyMessages,
  emptyView,
  graceAccount,
  installDialogShims,
  openAccountsSettings,
  stubZeke,
} from "./fakeZeke.tsx";

/*
 * Settings › Accounts: a hairline card per Google account, its workspaces
 * as chips with "+N more", a recovery card for a signed-out account, and
 * the note on how accounts stay apart on this computer.
 */

installDialogShims();

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const grace = { ...graceAccount, status: "signed-in" } as const;
const lin = {
  id: "lin-id",
  name: "Lin Personal",
  email: "lin@test.invalid",
  status: "signed-out",
} as const;

const adaWorkspaces = [
  { id: "w-1", name: "Analytical Engine", role: "owner" },
  { id: "w-2", name: "Difference Engine", role: "admin" },
  { id: "w-3", name: "Royal Society", role: "member" },
  { id: "w-4", name: "Babbage Club", role: "guest" },
  { id: "w-5", name: "Loom Works", role: "member" },
] as const;

/** Strict account-scoped mode: the main process lists only Ada's workspaces. */
const adaActive = (
  workspaces: ReadonlyArray<(typeof adaWorkspaces)[number]> = adaWorkspaces,
): WorkspacesViewEncoded => ({
  _tag: "WorkspacesView",
  activeAccountId: adaAccount.id,
  accounts: [{ accountId: adaAccount.id, status: "loaded", workspaces: [...workspaces] }],
  selected: { accountId: adaAccount.id, workspaceId: "w-1" },
  notice: null,
});

const unsentFor = (accountId: string, waiting: number): MessagesViewEncoded => ({
  ...emptyMessages,
  unsentCounts: [
    { accountId, workspaceId: "w-1", channelId: "c-general", waiting, notSent: 0, gone: 0 },
  ],
});

const cardOf = (page: HTMLElement, name: string) => {
  const list = within(page).getByRole("list", { name: "Accounts" });
  const card = within(list)
    .getAllByRole("listitem")
    .find((item) => item.textContent?.includes(name));
  if (card === undefined) {
    throw new Error(`No card for ${name}`);
  }
  return card;
};

describe("Settings › Accounts cards", () => {
  it("shows the active account with Active, its status, count and first three workspaces", async () => {
    stubZeke({
      view: { ...emptyView, accounts: [adaAccount, grace] },
      workspaces: adaActive(),
    });
    const user = userEvent.setup();
    render(<App />);

    const page = await openAccountsSettings(user);
    const ada = cardOf(page, "Ada Lovelace");
    expect(within(ada).getByText("Active")).toBeTruthy();
    expect(within(ada).getByText("Signed in")).toBeTruthy();
    expect(ada.textContent).toContain("ada@test.invalid · 5 workspaces");
    expect(ada.textContent).toContain("Analytical Engine · Owner");
    expect(ada.textContent).toContain("Difference Engine · Admin");
    expect(ada.textContent).toContain("Royal Society · Member");
    expect(ada.textContent).not.toContain("Babbage Club");
    expect(within(ada).queryByRole("button", { name: /^Switch to/ })).toBeNull();
    expect(within(ada).getByRole("button", { name: "Sign out ada@test.invalid" })).toBeTruthy();

    // Grace's workspaces were not sent: no count and no chips, never a made-up number.
    const graceCard = cardOf(page, "Grace Hopper");
    expect(within(graceCard).queryByText("Active")).toBeNull();
    expect(graceCard.textContent).not.toMatch(/workspaces?/);
    expect(
      within(graceCard).getByRole("button", { name: "Switch to grace@test.invalid" }),
    ).toBeTruthy();
  });

  it("shows the rest of the workspaces behind +N more", async () => {
    stubZeke({ view: { ...emptyView, accounts: [adaAccount] }, workspaces: adaActive() });
    const user = userEvent.setup();
    render(<App />);

    const page = await openAccountsSettings(user);
    const ada = cardOf(page, "Ada Lovelace");
    await user.click(within(ada).getByRole("button", { name: "2 more workspaces" }));
    const more = await screen.findByRole("dialog", { name: "More workspaces" });
    expect(more.textContent).toContain("Babbage Club");
    expect(more.textContent).toContain("Guest");
    expect(more.textContent).toContain("Loom Works");
    expect(more.textContent).not.toContain("Analytical Engine");

    // Escape closes only the popover; Settings stays open with focus back on the trigger.
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "More workspaces" })).toBeNull(),
    );
    expect(screen.getByRole("main", { name: "Accounts" })).toBeTruthy();
    expect(document.activeElement).toBe(
      within(ada).getByRole("button", { name: "2 more workspaces" }),
    );
  });

  it("offers no +N more for three workspaces or fewer", async () => {
    stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces: adaActive(adaWorkspaces.slice(0, 3)),
    });
    const user = userEvent.setup();
    render(<App />);

    const page = await openAccountsSettings(user);
    const ada = cardOf(page, "Ada Lovelace");
    expect(ada.textContent).toContain("ada@test.invalid · 3 workspaces");
    expect(within(ada).queryByRole("button", { name: /more workspace/ })).toBeNull();
  });

  it("says a server that cannot be reached in red, and still signs out", async () => {
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount, graceAccount] },
      workspaces: adaActive(),
    });
    const user = userEvent.setup();
    render(<App />);

    const page = await openAccountsSettings(user);
    const graceCard = cardOf(page, "Grace Hopper");
    const pill = within(graceCard).getByText("Server not reachable");
    expect(pill.getAttribute("data-variant")).toBe("danger");
    await user.click(
      within(graceCard).getByRole("button", { name: "Sign out grace@test.invalid" }),
    );
    expect(zeke.calls).toEqual([{ name: "signOut", argument: "grace-id" }]);
  });
});

describe("Settings › Accounts recovery card", () => {
  it("says a signed-out account keeps only unsent messages, and offers Sign in again and Remove", async () => {
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount, lin] },
      workspaces: adaActive(),
      answer: { signOut: { ...emptyView, accounts: [adaAccount] } },
    });
    const user = userEvent.setup();
    render(<App />);

    const page = await openAccountsSettings(user);
    const card = cardOf(page, "Lin Personal");
    expect(within(card).getByText("Signed out").getAttribute("data-variant")).toBe("danger");
    expect(card.textContent).toContain(
      "This session has ended. Any messages not sent yet stay on this computer until you remove this account; sign in again to catch up.",
    );
    expect(within(card).queryByRole("button", { name: /^Switch to/ })).toBeNull();
    expect(within(card).queryByRole("button", { name: /^Sign out/ })).toBeNull();

    await user.click(
      within(card).getByRole("button", { name: "Sign in again as lin@test.invalid" }),
    );
    expect(zeke.calls).toEqual([{ name: "startSignIn" }]);

    await user.click(within(card).getByRole("button", { name: "Remove lin@test.invalid" }));
    expect(zeke.calls).toEqual([{ name: "startSignIn" }, { name: "signOut", argument: "lin-id" }]);
  });

  it("cannot sign in again while another sign-in waits, or with no server", async () => {
    stubZeke({
      view: { ...emptyView, server: "none", accounts: [adaAccount, lin] },
      workspaces: adaActive(),
    });
    const user = userEvent.setup();
    render(<App />);

    const page = await openAccountsSettings(user);
    const signIn = within(cardOf(page, "Lin Personal")).getByRole("button", {
      name: "Sign in again as lin@test.invalid",
    });
    expect(signIn.hasAttribute("disabled") || signIn.hasAttribute("data-disabled")).toBe(true);
  });

  it("says how many messages wait, and asks before Remove deletes them", async () => {
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount, lin] },
      workspaces: adaActive(),
      messages: unsentFor(lin.id, 2),
    });
    const user = userEvent.setup();
    render(<App />);

    const page = await openAccountsSettings(user);
    const card = cardOf(page, "Lin Personal");
    expect(card.textContent).toContain(
      "2 messages not sent yet. They send after you sign in again.",
    );

    await user.click(within(card).getByRole("button", { name: "Remove lin@test.invalid" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Remove lin@test.invalid?" });
    expect(confirm.textContent).toContain("Removing this account deletes them.");
    await user.click(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(zeke.calls).toEqual([]);

    await user.click(within(card).getByRole("button", { name: "Remove lin@test.invalid" }));
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Remove anyway",
      }),
    );
    expect(zeke.calls).toEqual([{ name: "signOut", argument: "lin-id" }]);
  });

  it("asks before signing out when the unsent messages could not be read", async () => {
    stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces: adaActive(),
      messages: { ...emptyMessages, uncheckedAccounts: [adaAccount.id] },
    });
    const user = userEvent.setup();
    render(<App />);

    const page = await openAccountsSettings(user);
    await user.click(within(page).getByRole("button", { name: "Sign out ada@test.invalid" }));
    expect(
      await screen.findByRole("alertdialog", { name: "Sign out of ada@test.invalid?" }),
    ).toBeTruthy();
  });
});

describe("Settings › Accounts note", () => {
  it("says each account keeps its own sign-in and messages, and shows no agents", async () => {
    stubZeke({ view: { ...emptyView, accounts: [adaAccount] }, workspaces: adaActive() });
    const user = userEvent.setup();
    render(<App />);

    const page = await openAccountsSettings(user);
    const note = within(page).getByRole("region", { name: "Each account stays separate" });
    expect(note.textContent).toContain("its own encrypted sign-in");
    expect(note.textContent).toContain("deletes only that account's saved messages and files");
    expect(page.textContent).not.toMatch(/agent/i);
  });
});
