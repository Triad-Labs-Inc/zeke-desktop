// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { SlackViewEncoded, WorkspaceRole, WorkspacesViewEncoded } from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import {
  adaAccount,
  emptyView,
  emptyWorkspaces,
  installDialogShims,
  stubZeke,
} from "./fakeZeke.tsx";

/**
 * Settings › Slack in the window: the workspace's group in Settings'
 * sidebar, the card before Slack is connected (for owners and admins, and
 * what others see), waiting for the browser with the code to paste, the
 * connected rows with the ⋯ menu and its confirmation, and the failures.
 * Checked through what a screen reader gets.
 */

installDialogShims();

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const oneAccount = { ...emptyView, accounts: [adaAccount] };
const engineId = "00000000-0000-4000-8000-000000000001";

const workspacesAs = (role: WorkspaceRole): WorkspacesViewEncoded => ({
  ...emptyWorkspaces,
  accounts: [
    {
      accountId: adaAccount.id,
      status: "loaded",
      workspaces: [{ id: engineId, name: "Analytical Engine", role }],
    },
  ],
  selected: { accountId: adaAccount.id, workspaceId: engineId },
});

type SlackWorkspace = NonNullable<SlackViewEncoded["workspace"]>;

const slackView = (
  workspace: Partial<SlackWorkspace> = {},
  notice: string | null = null,
): SlackViewEncoded => ({
  _tag: "SlackView",
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    connection: { available: true, workspace: null, account: null },
    connecting: "idle",
    canRetryFinish: false,
    disconnecting: false,
    ...workspace,
  },
  notice,
});

const connected = (account: "connected" | "revoked" | null = "connected") =>
  slackView({
    connection: {
      available: true,
      workspace: {
        teamName: "Example Team",
        status: "connected",
        connectedByName: "Grace",
        connectedAt: `${new Date().getFullYear()}-12-02T10:00:00.000Z`,
        disconnectedBy: null,
      },
      account:
        account === null
          ? null
          : {
              status: account,
              revokedReason: account === "revoked" ? "slack" : null,
              connectedAt: "2026-12-02T10:00:00.000Z",
            },
    },
  });

/** Opens Settings from the account menu, then its Slack section; resolves to the page. */
async function openSlack(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: "Account menu" }));
  await user.click(await screen.findByRole("button", { name: /^Settings/ }));
  const sections = await screen.findByRole("navigation", { name: "Settings sections" });
  const group = within(sections).getByRole("list", { name: "Analytical Engine" });
  await user.click(within(group).getByRole("button", { name: "Slack" }));
  return screen.findByRole("main", { name: "Slack" });
}

describe("Settings › Slack", () => {
  it("lists Slack under the workspace's name, and connects from the card for an owner", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      slack: slackView(),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    const sections = screen.getByRole("navigation", { name: "Settings sections" });
    expect(within(sections).getByRole("heading", { name: "Analytical Engine" })).toBeDefined();
    expect(
      within(sections).getByRole("button", { name: "Slack" }).getAttribute("aria-current"),
    ).toBe("page");
    expect(page.textContent).toContain(
      "Choose which Slack channels appear in Zeke. Messages go both ways.",
    );
    const card = within(page).getByRole("region", { name: "Bring your Slack channels into Zeke" });
    expect(card.textContent).toContain(
      "You choose which channels. Nothing is copied until you link one.",
    );
    await user.click(within(card).getByRole("button", { name: "Connect Slack" }));
    expect(zeke.slackCalls).toContainEqual({
      name: "connectSlack",
      arguments: [adaAccount.id, engineId],
    });
  });

  it("tells a member to ask an admin, with no button", async () => {
    stubZeke({ view: oneAccount, workspaces: workspacesAs("member"), slack: slackView() });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    expect(page.textContent).toContain("Ask an admin to connect Slack.");
    expect(within(page).queryByRole("button", { name: "Connect Slack" })).toBeNull();
  });

  it("says when Slack is not set up on the server", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      slack: slackView({ connection: { available: false, workspace: null, account: null } }),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    expect(page.textContent).toContain("Slack is not set up on this server.");
    expect(within(page).queryByRole("button", { name: "Connect Slack" })).toBeNull();
  });

  it("waits for the browser, takes a pasted code, and cancels; Try again only when it can finish", async () => {
    const notACode =
      "That is not a code from Slack's page. Copy the whole code and paste it again.";
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      slack: slackView({ connecting: "waiting" }, notACode),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    expect(within(page).getByRole("status").textContent).toContain(
      "Your browser is open at Slack.",
    );
    expect(within(page).getByRole("alert").textContent).toContain(notACode);
    // No code is held: Try again would do nothing, so there is none.
    expect(within(page).queryByRole("button", { name: "Try again" })).toBeNull();
    await user.type(within(page).getByRole("textbox", { name: "Paste code" }), "a-code-from-slack");
    await user.click(within(page).getByRole("button", { name: "Continue" }));
    expect(zeke.slackCalls).toContainEqual({
      name: "pasteSlackCode",
      arguments: ["a-code-from-slack"],
    });

    // A finish that could not reach the server keeps its code: Try again.
    act(() =>
      zeke.pushSlack(
        slackView(
          { connecting: "waiting", canRetryFinish: true },
          "Zeke could not reach the server. Check your connection, then try again.",
        ),
      ),
    );
    await user.click(await within(page).findByRole("button", { name: "Try again" }));
    expect(zeke.slackCalls).toContainEqual({ name: "retrySlackConnect", arguments: [] });
    await user.click(within(page).getByRole("button", { name: "Cancel" }));
    expect(zeke.slackCalls).toContainEqual({ name: "cancelSlackConnect", arguments: [] });
  });

  it("takes a code from Slack's page on the card, with no connection started here", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      slack: slackView(),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    const card = within(page).getByRole("region", { name: "Bring your Slack channels into Zeke" });
    const field = within(card).getByRole("textbox", { name: "Have a code from Slack's page?" });
    expect(field.getAttribute("aria-describedby")).toBeTruthy();
    expect(
      within(card).getByRole("button", { name: "Continue" }).hasAttribute("data-disabled"),
    ).toBe(true);
    await user.type(field, "a-code-from-slack");
    await user.click(within(card).getByRole("button", { name: "Continue" }));
    expect(zeke.slackCalls).toContainEqual({
      name: "pasteSlackCode",
      arguments: ["a-code-from-slack"],
    });
  });

  it("shows the connected workspace and the person's account, and disconnects after asking", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      slack: connected(),
      answerSlack: { disconnectSlack: slackView() },
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    expect(within(page).getByRole("heading", { name: "Example Team on Slack" })).toBeDefined();
    expect(page.textContent).toContain("Connected on 2 December by Grace.");
    expect(page.textContent).toContain(
      "Connected. What you write in a linked channel is posted to Slack as you.",
    );
    expect(
      within(page).queryByRole("region", { name: "Bring your Slack channels into Zeke" }),
    ).toBeNull();

    await user.click(within(page).getByRole("button", { name: "More Slack actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Disconnect Slack…" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Disconnect Slack?" });
    expect(dialog.textContent).toContain(
      "Every linked channel stops syncing. Nothing already in Zeke is removed. You can connect again later and turn channels back on.",
    );
    await user.click(within(dialog).getByRole("button", { name: "Disconnect" }));
    await waitFor(() =>
      expect(zeke.slackCalls).toContainEqual({
        name: "disconnectSlack",
        arguments: [adaAccount.id, engineId],
      }),
    );
    // The rows went with the menu's button: the focus is on the card's Connect.
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(page).getByRole("button", { name: "Connect Slack" }),
      ),
    );
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("a failed Disconnect leaves the focus alone when a card comes later", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      slack: connected(),
      answerSlack: { disconnectSlack: { ...connected(), notice: "Slack could not be reached." } },
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    await user.click(within(page).getByRole("button", { name: "More Slack actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Disconnect Slack…" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Disconnect Slack?" });
    await user.click(within(dialog).getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(page.textContent).toContain("Slack could not be reached."));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    within(page).getByRole("button", { name: "More Slack actions" }).focus();

    // Slack ends the connection later: the card comes, the focus stays put.
    act(() => zeke.pushSlack(slackView()));
    await within(page).findByRole("button", { name: "Connect Slack" });
    expect(document.activeElement).not.toBe(
      within(page).getByRole("button", { name: "Connect Slack" }),
    );
  });

  it("gives the focus back to the ⋯ button when Disconnect is cancelled", async () => {
    stubZeke({ view: oneAccount, workspaces: workspacesAs("owner"), slack: connected() });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    await user.click(within(page).getByRole("button", { name: "More Slack actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Disconnect Slack…" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Disconnect Slack?" });
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(page).getByRole("button", { name: "More Slack actions" }),
      ),
    );
  });

  it("gives a member no ⋯ menu, and says so when Slack ended the person's own account", async () => {
    stubZeke({ view: oneAccount, workspaces: workspacesAs("member"), slack: connected("revoked") });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    expect(within(page).queryByRole("button", { name: "More Slack actions" })).toBeNull();
    expect(page.textContent).toContain("Slack disconnected your account.");
  });

  it("offers Try again when the server could not be reached, saying so once", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      slack: slackView({ status: "unreachable", connection: null }),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    expect(within(page).getByRole("alert").textContent).toBe("Zeke could not reach the server.");
    await user.click(within(page).getByRole("button", { name: "Try again" }));
    expect(zeke.slackCalls).toContainEqual({ name: "refreshSlack", arguments: [] });

    // With a notice, the notice says it, alone.
    const notice = "Zeke could not reach the server. Check your connection, then try again.";
    act(() => zeke.pushSlack(slackView({ status: "unreachable", connection: null }, notice)));
    await waitFor(() =>
      expect(
        within(page)
          .getAllByRole("alert")
          .map((alert) => alert.textContent),
      ).toEqual([notice]),
    );
  });

  it("asks for the connection again on focus only while Settings › Slack is shown", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      slack: slackView(),
    });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("button", { name: "Account menu" });
    act(() => void window.dispatchEvent(new Event("focus")));
    expect(zeke.slackCalls.filter((call) => call.name === "reloadSlack")).toEqual([]);
    await openSlack(user);
    act(() => void window.dispatchEvent(new Event("focus")));
    await waitFor(() =>
      expect(zeke.slackCalls.filter((call) => call.name === "reloadSlack").length).toBe(1),
    );
  });
});
