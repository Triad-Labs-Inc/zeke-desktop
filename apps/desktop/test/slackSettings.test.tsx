// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  MembersViewEncoded,
  SlackViewEncoded,
  WorkspaceRole,
  WorkspacesViewEncoded,
} from "@zeke/shared";
import { type SlackReadMarkState, slackReadMarkStates } from "@zeke/shared/slackReadMarks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { readMarkLines } from "../src/renderer/components/slack-own-account.tsx";
import { SlackSettings } from "../src/renderer/components/slack-settings.tsx";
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
    connectingPurpose: "workspace",
    disconnecting: false,
    disconnectingAccount: false,
    refreshing: false,
    refreshFailure: null,
    disconnectAccountFailure: null,
    disconnectAccountRemoveCopies: false,
    autoSync: null,
    switchingAutoSync: false,
    autoSyncSwitchFailure: null,
    switchingDmPolicy: false,
    dmPolicyFailure: null,
    switchingDmSync: false,
    dmSyncFailure: null,
    switchingSharedChannels: false,
    sharedChannelsFailure: null,
    people: null,
    channels: null,
    ...workspace,
  },
  notice,
});

const connected = (
  account: "connected" | "revoked" | null = "connected",
  revokedReason: "slack" | "unreadable" = "slack",
  readMarks?: SlackReadMarkState,
) =>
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
              revokedReason: account === "revoked" ? revokedReason : null,
              connectedAt: "2026-12-02T10:00:00.000Z",
              ...(readMarks === undefined ? {} : { readMarks }),
            },
    },
  });

/** Opens Settings from the account menu, then its Slack section; resolves to the page. */
async function openSlack(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: "Account menu" }));
  await user.click(await screen.findByRole("menuitem", { name: /^Settings/ }));
  const sections = await screen.findByRole("navigation", { name: "Settings sections" });
  const group = within(sections).getByRole("list", { name: "Workspace settings" });
  await user.click(within(group).getByRole("button", { name: "Slack" }));
  return screen.findByRole("main", { name: "Slack" });
}

/** What the page's polite regions say now. */
const saidIn = (page: HTMLElement) =>
  within(page)
    .getAllByRole("status")
    .map((region) => region.textContent);

const babbageId = "00000000-0000-4000-8000-000000000002";

/** Two workspaces Ada owns, with `workspaceId` selected. */
const twoWorkspacesWith = (workspaceId: string): WorkspacesViewEncoded => ({
  ...emptyWorkspaces,
  accounts: [
    {
      accountId: adaAccount.id,
      status: "loaded",
      workspaces: [
        { id: engineId, name: "Analytical Engine", role: "owner" },
        { id: babbageId, name: "Difference Engine", role: "owner" },
      ],
    },
  ],
  selected: { accountId: adaAccount.id, workspaceId },
});

/** `view`'s workspace, moved to another workspace id. */
const inWorkspace = (view: SlackViewEncoded, workspaceId: string): SlackViewEncoded => ({
  ...view,
  workspace: view.workspace === null ? null : { ...view.workspace, workspaceId },
});

/** A controller that only shows `view`, for the page drawn alone. */
const controller = <View,>(view: View) => ({
  view,
  notice: null,
  act: () => Promise.resolve(true),
  actView: () => Promise.resolve(view),
});

/** `view`'s workspace with `connecting` set, for the workspace unless said. */
const whileConnecting = (
  view: SlackViewEncoded,
  connecting: SlackWorkspace["connecting"],
  connectingPurpose: SlackWorkspace["connectingPurpose"] = "workspace",
): SlackViewEncoded => ({
  ...view,
  workspace: view.workspace === null ? null : { ...view.workspace, connecting, connectingPurpose },
});

/** A Settings › Slack table framed edge to edge in a hairline card, header on the sidebar tint. */
const expectFramedTable = (table: HTMLElement, card: string) => {
  const frame = table.closest<HTMLElement>(card);
  expect(frame).not.toBeNull();
  expect(frame!.className).toContain("rounded-lg");
  expect(frame!.className).toContain("border");
  expect(frame!.className).toContain("overflow-hidden");
  expect(frame!.className).not.toMatch(/border-l-/);
  expect(table.querySelector("thead")?.className).toContain("bg-card-fill/60");
};

describe("Settings › Slack", () => {
  it("lists Slack under Workspace settings, and connects from the card for an owner", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      slack: slackView(),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    const sections = screen.getByRole("navigation", { name: "Settings sections" });
    expect(within(sections).getByRole("heading", { name: "Workspace settings" })).toBeDefined();
    expect(
      within(sections).getByRole("button", { name: "Slack" }).getAttribute("aria-current"),
    ).toBe("page");
    // The line about the channels waits for a connection.
    expect(page.textContent).not.toContain("Choose which Slack channels appear in Zeke.");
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
    expect(
      within(page)
        .getByText(/^Your browser is open at Slack\./)
        .getAttribute("role"),
    ).toBe("status");
    expect(within(page).getByRole("alert").textContent).toContain(notACode);
    // No code is held: Try again would do nothing, so there is none.
    expect(within(page).queryByRole("button", { name: "Try again" })).toBeNull();
    await user.type(within(page).getByRole("textbox", { name: "Paste code" }), "a-code-from-slack");
    await user.click(within(page).getByRole("button", { name: "Continue" }));
    expect(zeke.slackCalls).toContainEqual({
      name: "pasteSlackCode",
      arguments: ["a-code-from-slack", "workspace"],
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
    // Folded away behind "Have a code?" until asked for.
    expect(within(card).queryByRole("textbox", { name: "Code from Slack's page" })).toBeNull();
    await user.click(within(card).getByRole("button", { name: "Have a code?" }));
    const field = within(card).getByRole("textbox", { name: "Code from Slack's page" });
    expect(field.getAttribute("aria-describedby")).toBeTruthy();
    expect(
      within(card).getByRole("button", { name: "Continue" }).hasAttribute("data-disabled"),
    ).toBe(true);
    await user.type(field, "a-code-from-slack");
    await user.click(within(card).getByRole("button", { name: "Continue" }));
    expect(zeke.slackCalls).toContainEqual({
      name: "pasteSlackCode",
      arguments: ["a-code-from-slack", "workspace"],
    });
  });

  it("shows the connected workspace, and disconnects after asking", async () => {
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
      "Choose which Slack channels appear in Zeke. Messages go both ways.",
    );
    expect(within(page).getByRole("heading", { name: "Your Slack account" })).toBeDefined();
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

  it("gives a member no ⋯ menu, and the workspace's row stays connected", async () => {
    stubZeke({ view: oneAccount, workspaces: workspacesAs("member"), slack: connected("revoked") });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    expect(within(page).queryByRole("button", { name: "More Slack actions" })).toBeNull();
    expect(page.textContent).toContain("Connected on 2 December by Grace.");
  });

  it("says why one's own account needs connecting again, with Connect again for it", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      slack: connected("revoked", "unreadable"),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    expect(page.textContent).toContain("Zeke can no longer read this connection. Connect again.");
    expect(page.textContent).toContain("Needs connecting again");
    // The workspace's row still works: only the person's own account is ended.
    expect(page.textContent).toContain("Connected on 2 December by Grace.");
    await user.click(within(page).getByRole("button", { name: "Connect again" }));
    expect(zeke.slackCalls).toContainEqual({
      name: "connectOwnSlack",
      arguments: [adaAccount.id, engineId],
    });
    act(() => zeke.pushSlack(connected("revoked", "slack")));
    await waitFor(() => expect(page.textContent).toContain("Slack disconnected your account."));
  });

  it("moves the focus to the connected row once a connection finishes, and says so once", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      slack: slackView({ connecting: "finishing" }),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    expect(page.textContent).toContain("Finishing connecting Slack…");
    act(() => zeke.pushSlack(connected()));
    const heading = await within(page).findByRole("heading", { name: "Example Team on Slack" });
    await waitFor(() => expect(document.activeElement).toBe(heading));
    await waitFor(() => expect(saidIn(page)).toContain("Slack is connected."));
    // A later view of the same connection moves nothing.
    within(page).getByRole("button", { name: "More Slack actions" }).focus();
    act(() => zeke.pushSlack(connected()));
    expect(document.activeElement).toBe(
      within(page).getByRole("button", { name: "More Slack actions" }),
    );
  });

  it("after Connect again, focuses one's own row and says so each time it comes back", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      slack: connected("revoked"),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    const heading = within(page).getByRole("heading", { name: "Your Slack account" });
    const changes: Array<string | null> = [];
    // The page's own polite region: the People tab has a status of its own.
    const regions = within(page)
      .getAllByRole("status")
      .filter((region) => region.classList.contains("sr-only"));
    const observer = new MutationObserver(() =>
      changes.push(regions.map((region) => region.textContent).join("")),
    );
    for (const region of regions) {
      observer.observe(region, { childList: true, characterData: true, subtree: true });
    }
    for (let round = 0; round < 2; round += 1) {
      within(page).getByRole("button", { name: "More Slack actions" }).focus();
      await user.click(within(page).getByRole("button", { name: "Connect again" }));
      act(() => zeke.pushSlack(whileConnecting(connected("revoked"), "waiting", "own")));
      // Still waiting: nothing moves and nothing is said.
      expect(document.activeElement).not.toBe(heading);
      act(() => zeke.pushSlack(connected()));
      await waitFor(() => expect(document.activeElement).toBe(heading));
      await waitFor(() => expect(saidIn(page)).toContain("Your Slack account is connected."));
      act(() => zeke.pushSlack(connected("revoked")));
    }
    observer.disconnect();
    // Said twice: the region was emptied in between, so the second is announced.
    expect(changes.filter((text) => text === "Your Slack account is connected.")).toHaveLength(2);
  });

  it("a view of another connected workspace after a Connect again moves and says nothing", async () => {
    // Settings closes when the selection moves, so the page is drawn
    // alone here, with views the main process could send.
    stubZeke({ view: oneAccount, workspaces: twoWorkspacesWith(engineId) });
    const page = (workspaceId: string, slack: SlackViewEncoded) => (
      <main aria-label="Slack">
        <SlackSettings
          slack={controller(slack)}
          workspaces={controller(twoWorkspacesWith(workspaceId))}
          accounts={{
            view: oneAccount,
            notice: null,
            act: () => Promise.resolve(oneAccount),
            refresh: () => Promise.resolve(),
          }}
          members={controller(membersOf())}
          channels={controller({ _tag: "ChannelsView" as const, workspace: null, notice: null })}
        />
      </main>
    );
    const outcomes: Array<{ focused: boolean; said: boolean }> = [];
    for (const comesBack of [false, true]) {
      const { rerender, unmount } = render(page(engineId, connected("revoked")));
      const main = screen.getByRole("main", { name: "Slack" });
      rerender(page(engineId, whileConnecting(connected("revoked"), "waiting", "own")));
      within(main).getByRole("button", { name: "More Slack actions" }).focus();
      rerender(
        comesBack
          ? page(engineId, connected())
          : page(babbageId, inWorkspace(connected(), babbageId)),
      );
      const heading = within(main).getByRole("heading", { name: "Your Slack account" });
      await new Promise((resolve) => setTimeout(resolve, 200));
      outcomes.push({
        focused: document.activeElement === heading,
        said: saidIn(main).includes("Your Slack account is connected."),
      });
      unmount();
    }
    // Another workspace: nothing. The control, the workspace whose
    // connection it was: the focus and the sentence.
    expect(outcomes).toEqual([
      { focused: false, said: false },
      { focused: true, said: true },
    ]);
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

type SlackPeople = NonNullable<SlackWorkspace["people"]>;
type SlackPersonRow = SlackPeople["people"][number];

const graceId = "user-grace";

const person = (
  id: string,
  name: string,
  fields: Partial<SlackPersonRow> = {},
): SlackPersonRow => ({
  id,
  name,
  kind: "person",
  company: null,
  external: false,
  pinned: false,
  match: null,
  ...fields,
});

/** The Members tab's people: the Slack workspace's own members, as the server lists them. */
const examplePeople: ReadonlyArray<SlackPersonRow> = [
  person("00000000-0000-4000-8000-0000000000a1", "Ada Example", {
    match: { userId: adaAccount.id, name: "Ada", how: "email" },
  }),
  person("00000000-0000-4000-8000-0000000000a2", "Priya R.", {
    match: { userId: "user-priya", name: "Priya Example", how: "admin" },
  }),
  person("00000000-0000-4000-8000-0000000000a3", "Dana Example"),
  person("00000000-0000-4000-8000-0000000000a7", "Ines Example", { invited: true }),
  person("00000000-0000-4000-8000-0000000000a6", "Linus Work", {
    match: { userId: "user-linus", name: "Linus Example", how: "account" },
  }),
];

/** The Apps tab's apps and bots. */
const exampleApps: ReadonlyArray<SlackPersonRow> = [
  person("00000000-0000-4000-8000-0000000000a4", "Alerts Example", { kind: "app" }),
];

/** How many the Members tab's filter holds for {@link examplePeople}. */
const exampleCounts = { all: 5, inZeke: 3, invited: 1, notInZeke: 1 };

/** Slack connected, with the person's account as given, the People tab's summary and its pages. */
const withPeople = (
  options: {
    readonly account?: "connected" | "revoked" | null;
    readonly ownPersonFound?: boolean;
    readonly people?: SlackPeople | null;
    readonly connecting?: SlackWorkspace["connecting"];
    readonly connectingPurpose?: SlackWorkspace["connectingPurpose"];
  } = {},
) => {
  const base = connected(options.account === undefined ? null : options.account);
  const workspace = base.workspace;
  if (workspace === null || workspace.connection === null) return base;
  return {
    ...base,
    workspace: {
      ...workspace,
      connecting: options.connecting ?? "idle",
      connectingPurpose: options.connectingPurpose ?? "workspace",
      connection: {
        ...workspace.connection,
        people: {
          readAt: "2026-12-02T10:05:00.000Z",
          // Everyone, the Members tab's roster and the Apps tab's apps.
          count: 8,
          members: examplePeople.length,
          apps: exampleApps.length,
          ownPersonFound: options.ownPersonFound ?? true,
        },
      },
      people:
        options.people === undefined
          ? {
              query: "",
              show: { tab: "members" as const, filter: "all" as const },
              counts: exampleCounts,
              status: "loaded" as const,
              people: examplePeople,
              hasMore: true,
              loadingMore: false,
              matchedUserIds: [adaAccount.id, "user-priya"],
              matching: [],
              refused: false,
              matchFailures: [],
            }
          : options.people,
    },
  } satisfies SlackViewEncoded;
};

const membersOf = (): MembersViewEncoded => ({
  _tag: "MembersView",
  notice: null,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    invites: null,
    createdInvite: null,
    members: [
      {
        userId: adaAccount.id,
        name: "Ada",
        email: "ada@test.invalid",
        image: null,
        role: "owner",
        accessEndsAt: null,
        joinedAt: "2026-12-01T10:00:00.000Z",
        accessEnded: false,
        isYou: true,
      },
      {
        userId: graceId,
        name: "Grace",
        email: "grace@test.invalid",
        image: null,
        role: "member",
        accessEndsAt: null,
        joinedAt: "2026-12-01T10:00:00.000Z",
        accessEnded: false,
        isYou: false,
      },
      {
        userId: "user-gone",
        name: "Gone Guest",
        email: "gone@test.invalid",
        image: null,
        role: "guest",
        accessEndsAt: "2026-01-01T10:00:00.000Z",
        joinedAt: "2025-12-01T10:00:00.000Z",
        accessEnded: true,
        isYou: false,
      },
    ],
  },
});

describe("Settings › Slack › your own account", () => {
  it("connects it for a member, and says when Zeke found no one with their email", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      slack: withPeople({ account: null, ownPersonFound: false }),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    expect(page.textContent).toContain(
      "Not connected. You can read linked channels; connect to write in them.",
    );
    expect(page.textContent).toContain("Zeke found no one in Slack with your email.");
    await user.click(within(page).getByRole("button", { name: "Connect" }));
    expect(zeke.slackCalls).toContainEqual({
      name: "connectOwnSlack",
      arguments: [adaAccount.id, engineId],
    });
  });

  it("waits for the browser under the account's row while its own connection is under way", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("guest"),
      slack: withPeople({ account: null, connecting: "waiting", connectingPurpose: "own" }),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    expect(saidIn(page).join(" ")).toContain("Your browser is open at Slack.");
    expect(within(page).getByRole("button", { name: "Connect" }).hasAttribute("disabled")).toBe(
      true,
    );
    // A guest does not see the people.
    expect(within(page).queryByRole("tab", { name: /Members/ })).toBeNull();
  });

  it("disconnects it after asking, and offers Connect again once Slack ended it", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      slack: withPeople({ account: "connected" }),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    expect(page.textContent).not.toContain("Zeke found no one in Slack with your email.");
    await user.click(within(page).getByRole("button", { name: "Disconnect" }));
    const dialog = await screen.findByRole("alertdialog", {
      name: "Disconnect your Slack account?",
    });
    expect(dialog.textContent).toContain(
      "Zeke stops posting to Slack as you. You can still read linked channels, but not write in them.",
    );
    await user.click(within(dialog).getByRole("button", { name: "Disconnect" }));
    await waitFor(() =>
      expect(zeke.slackCalls).toContainEqual({
        name: "disconnectOwnSlack",
        arguments: [adaAccount.id, engineId],
      }),
    );
    cleanup();

    const revoked = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      slack: withPeople({ account: "revoked" }),
    });
    render(<App />);
    const again = await openSlack(user);
    expect(again.textContent).toContain("Slack disconnected your account.");
    await user.click(within(again).getByRole("button", { name: "Connect again" }));
    expect(revoked.slackCalls).toContainEqual({
      name: "connectOwnSlack",
      arguments: [adaAccount.id, engineId],
    });
  });
});

describe("Settings › Slack › read marks", () => {
  it("says in one's own row whether read marks are on, and why not", async () => {
    const user = userEvent.setup();
    for (const state of slackReadMarkStates) {
      stubZeke({
        view: oneAccount,
        workspaces: workspacesAs("member"),
        slack: connected("connected", "slack", state),
      });
      render(<App />);
      const page = await openSlack(user);
      expect(page.textContent).toContain(readMarkLines[state]);
      cleanup();
    }
    // The broad permission, and how to turn them off, are said where read marks are on.
    expect(readMarkLines.on).toBe(
      "Read marks sync to Slack: a channel you read here is marked read there. Slack's permission for this also allows archiving, renaming and inviting to channels; Zeke never does those. To turn read marks off, disconnect and connect again without allowing them.",
    );
    expect(readMarkLines.refused).toBe(
      "Read marks are off: Slack refused them for your account. Disconnect and connect again to try again.",
    );
    // A server from before read marks says nothing about them.
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      slack: connected("connected"),
    });
    render(<App />);
    const page = await openSlack(user);
    expect(page.textContent).not.toContain("Read marks");
  });
});

describe("Settings › Slack › Members", () => {
  it("asks for the first page when it opens, and shows who each member is in Zeke", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      slack: withPeople({ people: null }),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    // Each tab carries its count: the roster, and the apps apart.
    expect(within(page).getByRole("tab", { name: /^Apps/ }).textContent).toContain("1");
    const tab = within(page).getByRole("tab", { name: /^Members/ });
    await user.click(tab);
    expect(tab.getAttribute("aria-selected")).toBe("true");
    expect(tab.textContent).toContain("5");
    expect(saidIn(page).join(" ")).toContain("Loading members…");
    await waitFor(() =>
      expect(zeke.slackCalls).toContainEqual({
        name: "searchSlackPeople",
        arguments: [adaAccount.id, engineId, "", "members", "all"],
      }),
    );
    act(() => zeke.pushSlack(withPeople()));
    const table = await within(page).findByRole("table");
    const rows = within(table).getAllByRole("row");
    expect(rows.map((row) => row.textContent)).toEqual([
      "Member in SlackIn Zeke",
      "AAda ExampleIn ZekeAda · Matched by email",
      "PPriya R.In ZekePriya Example · Matched by an admin",
      "DDana ExampleNot in Zeke",
      "IInes ExampleInvitedInvite link made",
      "LLinus WorkIn ZekeLinus Example · Connected their Slack",
    ]);
    // A member sees no Match, Change or Invite to Zeke.
    expect(within(table).queryByRole("button")).toBeNull();
    // In a hairline card, its header row on the sidebar tint.
    expectFramedTable(table, "[data-slack-members-list]");
    // In Zeke in the connected ink beside its green dot; Not in Zeke muted.
    const inZeke = within(rows[1]!).getByText("In Zeke");
    expect(inZeke.className).toContain("text-pill-connected-foreground");
    expect(inZeke.querySelector("[data-slot=status-dot]")?.getAttribute("data-variant")).toBe(
      "connected",
    );
    expect(within(rows[3]!).getByText("Not in Zeke").className).toContain("text-muted-foreground");
  });

  it("lets an admin match by hand, change a match to Not in Zeke, search, show more and refresh", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      slack: withPeople(),
      members: membersOf(),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    await user.click(within(page).getByRole("tab", { name: /^Members/ }));
    const table = await within(page).findByRole("table");
    // Apps and people of another company are never matched.
    expect(
      within(table).queryByRole("button", { name: "Match existing… (Alerts Example)" }),
    ).toBeNull();
    expect(
      within(table).queryByRole("button", { name: "Match existing… (Partner Example)" }),
    ).toBeNull();

    await user.click(within(table).getByRole("button", { name: "Match existing… (Dana Example)" }));
    const dialog = await screen.findByRole("dialog", { name: "Match Dana Example" });
    const choices = within(dialog).getAllByRole("radio");
    // Ada is matched already and the guest's access ended: Grace, or Not in Zeke.
    expect(choices.map((choice) => choice.closest("label")?.textContent)).toEqual([
      "Grace",
      "Not in Zeke",
    ]);
    await user.click(within(dialog).getByRole("radio", { name: "Grace" }));
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(zeke.slackCalls).toContainEqual({
      name: "matchSlackPerson",
      arguments: [
        adaAccount.id,
        engineId,
        "00000000-0000-4000-8000-0000000000a3",
        { kind: "member", userId: graceId },
      ],
    });

    await user.click(within(table).getByRole("button", { name: "Change the match of Priya R." }));
    const change = await screen.findByRole("dialog", { name: "Match Priya R." });
    await user.click(within(change).getByRole("radio", { name: "Not in Zeke" }));
    await user.click(within(change).getByRole("button", { name: "Save" }));
    expect(zeke.slackCalls).toContainEqual({
      name: "matchSlackPerson",
      arguments: [
        adaAccount.id,
        engineId,
        "00000000-0000-4000-8000-0000000000a2",
        { kind: "notInZeke" },
      ],
    });

    await user.click(within(page).getByRole("button", { name: "Show more" }));
    expect(zeke.slackCalls).toContainEqual({
      name: "moreSlackPeople",
      arguments: [adaAccount.id, engineId],
    });
    await user.type(within(page).getByRole("searchbox", { name: "Search members" }), "dan");
    await waitFor(() =>
      expect(zeke.slackCalls).toContainEqual({
        name: "searchSlackPeople",
        arguments: [adaAccount.id, engineId, "dan", "members", "all"],
      }),
    );
    // One search after the pause, not one per letter.
    expect(
      zeke.slackCalls.filter(
        (call) => call.name === "searchSlackPeople" && call.arguments[2] !== "",
      ),
    ).toHaveLength(1);

    await user.click(within(page).getByRole("button", { name: "Refresh from Slack" }));
    expect(zeke.slackCalls).toContainEqual({
      name: "refreshSlackPeople",
      arguments: [adaAccount.id, engineId],
    });
  });

  it("offers Try again when the people could not be loaded", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      slack: withPeople({
        people: {
          query: "",
          show: { tab: "members", filter: "all" },
          counts: null,
          status: "unreachable",
          people: [],
          hasMore: false,
          loadingMore: false,
          matchedUserIds: [],
          matching: [],
          refused: false,
          matchFailures: [],
        },
      }),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    await user.click(within(page).getByRole("tab", { name: /^Members/ }));
    expect(page.textContent).toContain("Zeke could not load the members from Slack.");
    await user.click(within(page).getByRole("button", { name: "Try again" }));
    expect(zeke.slackCalls).toContainEqual({
      name: "searchSlackPeople",
      arguments: [adaAccount.id, engineId, "", "members", "all"],
    });
  });
});

describe("Settings › Slack › Members' filter and invites, and the Apps tab", () => {
  it("filters the members at once, with each choice's count, and says why a filter is empty", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      slack: withPeople(),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    await user.click(within(page).getByRole("tab", { name: /^Members/ }));
    await within(page).findByRole("table");
    const filter = within(page).getByRole("group", { name: "Filter Slack members" });
    const pills = within(filter).getAllByRole("button");
    // Who needs the person first; All, the one chosen, last.
    expect(pills.map((pill) => pill.textContent)).toEqual([
      "Not in Zeke1 (1)",
      "In Zeke3 (3)",
      "Invited1 (1)",
      "All5 (5)",
    ]);
    expect(pills.map((pill) => pill.getAttribute("aria-pressed"))).toEqual([
      "false",
      "false",
      "false",
      "true",
    ]);
    expect(pills[3]!.className).toContain("data-pressed:bg-sidebar-accent");
    await user.click(within(filter).getByRole("button", { name: /^Invited/ }));
    expect(
      within(filter)
        .getByRole("button", { name: /^Invited/ })
        .getAttribute("aria-pressed"),
    ).toBe("true");
    await waitFor(() =>
      expect(zeke.slackCalls).toContainEqual({
        name: "searchSlackPeople",
        arguments: [adaAccount.id, engineId, "", "members", "invited"],
      }),
    );
    act(() =>
      zeke.pushSlack(
        withPeople({
          people: { ...loadedPeople([]), show: { tab: "members", filter: "invited" } },
        }),
      ),
    );
    expect(page.textContent).toContain("No one in this Slack workspace has a Zeke invite waiting.");
    // A search with no answer says so, whatever the filter.
    act(() =>
      zeke.pushSlack(
        withPeople({
          people: { ...loadedPeople([]), show: { tab: "members", filter: "invited" }, query: "zz" },
        }),
      ),
    );
    await user.type(within(page).getByRole("searchbox", { name: "Search members" }), "zz");
    await waitFor(() => expect(page.textContent).toContain("No member in Slack matches that."));
  });

  it("offers no filter, no Apps tab and no invite against a server that does not filter", async () => {
    const base = withPeople();
    const workspace = base.workspace;
    if (workspace === null || workspace.connection === null) return;
    const people = workspace.connection.people;
    const older = {
      ...base,
      workspace: {
        ...workspace,
        connection: {
          ...workspace.connection,
          people: people == null ? null : { readAt: people.readAt, count: 8, ownPersonFound: true },
        },
        people: { ...loadedPeople(examplePeople), counts: null },
      },
    } satisfies SlackViewEncoded;
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      slack: older,
      members: membersOf(),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    const tab = within(page).getByRole("tab", { name: /^Members/ });
    // Its count of everyone, whom Members then shows, and no Apps tab.
    expect(tab.textContent).toContain("8");
    expect(within(page).queryByRole("tab", { name: /^Apps/ })).toBeNull();
    await user.click(tab);
    const table = await within(page).findByRole("table");
    expect(within(page).queryByRole("group", { name: "Filter Slack members" })).toBeNull();
    // That server would make a link for anyone: no Invite to Zeke, Match stays.
    expect(within(table).queryByRole("button", { name: /^Invite to Zeke \(/ })).toBeNull();
    expect(
      within(table).getByRole("button", { name: "Match existing… (Dana Example)" }),
    ).toBeTruthy();
  });

  it("lets an admin invite a member not in Zeke from their row, and shows the link once", async () => {
    const members = membersOf();
    const membersWorkspace = members.workspace;
    if (membersWorkspace === null) return;
    const created: MembersViewEncoded = {
      ...members,
      workspace: {
        ...membersWorkspace,
        createdInvite: {
          id: "00000000-0000-4000-8000-0000000000f1",
          role: "member",
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
          guestAccessEndsAt: null,
          createdByName: "Ada",
          forSlackPerson: true,
          link: "http://localhost:1337/invite#abc",
        },
      },
    };
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      slack: withPeople(),
      members,
      answerMembers: { createInvite: created, dismissInviteLink: members },
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    await user.click(within(page).getByRole("tab", { name: /^Members/ }));
    const table = await within(page).findByRole("table");
    const controlsOf = (name: string) => {
      const row = within(table).getByText(name).closest("tr");
      return row === null
        ? []
        : within(row)
            .queryAllByRole("button")
            .map((button) => button.textContent);
    };
    // Not in Zeke: invite or match; Invited: match; In Zeke: change.
    expect(controlsOf("Dana Example")).toEqual(["Invite to Zeke", "Match existing…"]);
    expect(controlsOf("Ines Example")).toEqual(["Match existing…"]);
    expect(controlsOf("Ada Example")).toEqual(["Change"]);
    // Every row button's name starts with the words it shows (WCAG 2.5.3).
    for (const button of within(table).getAllByRole("button")) {
      const name = button.getAttribute("aria-label") ?? "";
      expect(name.startsWith(button.textContent ?? "")).toBe(true);
    }

    await user.click(within(table).getByRole("button", { name: "Invite to Zeke (Dana Example)" }));
    expect(zeke.memberCalls).toContainEqual({
      name: "createInvite",
      arguments: [adaAccount.id, engineId, "member", null, "00000000-0000-4000-8000-0000000000a3"],
    });
    const dialog = await screen.findByRole("dialog", { name: "Invite Dana Example to Zeke" });
    expect(
      await within(dialog).findByDisplayValue("http://localhost:1337/invite#abc"),
    ).toBeTruthy();
    expect(dialog.textContent).toContain("Single-use · Expires");
    await user.click(within(dialog).getByRole("button", { name: "Done" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Invite Dana Example to Zeke" })).toBeNull(),
    );
    expect(zeke.memberCalls).toContainEqual({
      name: "dismissInviteLink",
      arguments: [adaAccount.id, engineId],
    });
  });

  it("never shows an older link as the person's when the server did not make one", async () => {
    const members = membersOf();
    const membersWorkspace = members.workspace;
    if (membersWorkspace === null) return;
    // A guest link made earlier on the Members page, not copied yet.
    const older: MembersViewEncoded = {
      ...members,
      workspace: {
        ...membersWorkspace,
        createdInvite: {
          id: "00000000-0000-4000-8000-0000000000f2",
          role: "guest",
          createdAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
          expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
          guestAccessEndsAt: null,
          createdByName: "Ada",
          link: "http://localhost:1337/invite#older",
        },
      },
    };
    // The server refuses: the view comes back as it was, with why.
    const refused: MembersViewEncoded = {
      ...older,
      notice: "That person is no longer among the members of the Slack workspace.",
    };
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      slack: withPeople(),
      members: older,
      answerMembers: { createInvite: refused },
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    await user.click(within(page).getByRole("tab", { name: /^Members/ }));
    const table = await within(page).findByRole("table");
    await user.click(within(table).getByRole("button", { name: "Invite to Zeke (Dana Example)" }));
    const dialog = await screen.findByRole("dialog", { name: "Invite Dana Example to Zeke" });
    expect(
      await within(dialog).findByText(
        "That person is no longer among the members of the Slack workspace.",
      ),
    ).toBeTruthy();
    expect(within(dialog).queryByDisplayValue("http://localhost:1337/invite#older")).toBeNull();
  });

  it("lists the apps in a tab of their own, with their own search and no match", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      slack: withPeople(),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    await user.click(within(page).getByRole("tab", { name: /^Members/ }));
    await within(page).findByRole("table");
    await user.click(within(page).getByRole("tab", { name: /^Apps/ }));
    // The Members tab's pages are not the Apps tab's.
    expect(saidIn(page).join(" ")).toContain("Loading apps…");
    await waitFor(() =>
      expect(zeke.slackCalls).toContainEqual({
        name: "searchSlackPeople",
        arguments: [adaAccount.id, engineId, "", "apps", null],
      }),
    );
    expect(within(page).queryByRole("group", { name: "Filter Slack members" })).toBeNull();
    act(() =>
      zeke.pushSlack(
        withPeople({
          people: { ...loadedPeople(exampleApps), show: { tab: "apps" }, counts: null },
        }),
      ),
    );
    const table = await within(page).findByRole("table");
    expect(
      within(table)
        .getAllByRole("row")
        .map((row) => row.textContent),
    ).toEqual(["App in Slack", "AAlerts ExampleSlack app"]);
    expect(within(table).queryByRole("button")).toBeNull();
    // Framed as the Channels and Members tables are.
    expectFramedTable(table, "[data-slack-apps-list]");
    await user.type(within(page).getByRole("searchbox", { name: "Search apps" }), "al");
    await waitFor(() =>
      expect(zeke.slackCalls).toContainEqual({
        name: "searchSlackPeople",
        arguments: [adaAccount.id, engineId, "al", "apps", null],
      }),
    );
    act(() =>
      zeke.pushSlack(
        withPeople({ people: { ...loadedPeople([]), show: { tab: "apps" }, counts: null } }),
      ),
    );
    await user.clear(within(page).getByRole("searchbox", { name: "Search apps" }));
    expect(page.textContent).toContain("No Slack apps in this workspace.");
    // Members keeps its own search, empty.
    await user.click(within(page).getByRole("tab", { name: /^Members/ }));
    expect(
      within(page).getByRole<HTMLInputElement>("searchbox", { name: "Search members" }).value,
    ).toBe("");
  });
});

/** The People tab's pages, loaded, with `rows` and the matches being saved. */
const loadedPeople = (
  rows: ReadonlyArray<SlackPersonRow>,
  matching: ReadonlyArray<string> = [],
): SlackPeople => ({
  query: "",
  show: { tab: "members", filter: "all" },
  counts: exampleCounts,
  status: "loaded",
  people: rows,
  hasMore: false,
  loadingMore: false,
  matchedUserIds: [],
  matching,
  refused: false,
  matchFailures: [],
});

/** The page drawn alone for `workspaceId`, its calls run through `window.zeke`. */
/** Opens the People tab of the page on screen: Channels comes first. */
const showPeopleTab = async () => {
  await userEvent.setup().click(await screen.findByRole("tab", { name: /^Members/ }));
};

const pageFor = (workspaceId: string, slack: SlackViewEncoded) => (
  <main aria-label="Slack">
    <SlackSettings
      slack={{
        view: slack,
        notice: null,
        act: async (call: () => Promise<unknown>) => {
          await call();
          return true;
        },
        actView: (call) => call(),
      }}
      workspaces={controller(twoWorkspacesWith(workspaceId))}
      accounts={{
        view: oneAccount,
        notice: null,
        act: () => Promise.resolve(oneAccount),
        refresh: () => Promise.resolve(),
      }}
      members={controller(membersOf())}
      channels={controller({ _tag: "ChannelsView" as const, workspace: null, notice: null })}
    />
  </main>
);

describe("Settings › Slack › People across workspaces, the search box and the focus after a match", () => {
  it("asks another workspace's first page when the selection moves on the People tab", async () => {
    const zeke = stubZeke({ view: oneAccount, workspaces: twoWorkspacesWith(engineId) });
    const user = userEvent.setup();
    const { rerender } = render(pageFor(engineId, withPeople()));
    const main = screen.getByRole("main", { name: "Slack" });
    await user.click(within(main).getByRole("tab", { name: /^Members/ }));
    await within(main).findByRole("table");
    rerender(pageFor(babbageId, inWorkspace(withPeople({ people: null }), babbageId)));
    // Another workspace starts its tabs afresh, on Channels, which asks
    // its own first page; People asks once it is opened.
    await waitFor(() =>
      expect(zeke.slackCalls).toContainEqual({
        name: "searchSlackChannels",
        arguments: [adaAccount.id, babbageId, ""],
      }),
    );
    await user.click(within(main).getByRole("tab", { name: /^Members/ }));
    await waitFor(() =>
      expect(zeke.slackCalls).toContainEqual({
        name: "searchSlackPeople",
        arguments: [adaAccount.id, babbageId, "", "members", "all"],
      }),
    );
    // Its answer shows, rather than "Loading members…" for ever.
    rerender(pageFor(babbageId, inWorkspace(withPeople(), babbageId)));
    expect(await within(main).findByRole("table")).toBeTruthy();
  });

  it("puts the search box in the tabs row, beside the Members filter, as a search field with no clear button of Chromium's", async () => {
    stubZeke({ view: oneAccount, workspaces: workspacesAs("member"), slack: withPeople() });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    const tabs = within(page).getByRole("tablist", { name: "Slack connection" });
    // Channels comes first, with its own search in the same place.
    const channelsSearch = within(page).getByRole("searchbox", { name: "Search channels" });
    expect(tabs.parentElement?.contains(channelsSearch)).toBe(true);
    await user.click(within(page).getByRole("tab", { name: /^Members/ }));
    const search = within(page).getByRole("searchbox", { name: "Search members" });
    expect(search.getAttribute("type")).toBe("text");
    // On Members the search sits beside the filter pills, on a row of its
    // own under the tabs that wraps rather than squeezes.
    const filters = within(page).getByRole("group", { name: "Filter Slack members" });
    expect(tabs.parentElement?.contains(search)).toBe(false);
    expect(filters.parentElement?.contains(search)).toBe(true);
    expect(filters.parentElement?.className).toContain("flex-wrap");
    expect(within(page).getByRole("tabpanel").contains(search)).toBe(false);
    expect(within(page).getByRole("tabpanel").className).toContain("focus-visible:outline-2");
  });

  it("draws the focus on the tab panel while ui-sdk makes it a tab stop", async () => {
    stubZeke({ view: oneAccount, workspaces: twoWorkspacesWith(engineId) });
    render(pageFor(engineId, withPeople({ people: null })));
    // Holding nothing focusable ("Loading members…"), the panel is a tab stop.
    const panel = await screen.findByRole("tabpanel");
    expect(panel.getAttribute("tabindex")).toBe("0");
    expect(panel.className).toContain("focus-visible:outline-2");
  });

  it("gives the focus back to Match existing… after a match, and keeps it focusable while it saves", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      slack: withPeople(),
      members: membersOf(),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    await user.click(within(page).getByRole("tab", { name: /^Members/ }));
    const table = await within(page).findByRole("table");
    const match = within(table).getByRole("button", { name: "Match existing… (Dana Example)" });
    await user.click(match);
    const dialog = await screen.findByRole("dialog", { name: "Match Dana Example" });
    await user.click(within(dialog).getByRole("radio", { name: "Grace" }));
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(document.activeElement).toBe(match));

    act(() =>
      zeke.pushSlack(
        withPeople({
          people: loadedPeople(examplePeople, ["00000000-0000-4000-8000-0000000000a3"]),
        }),
      ),
    );
    expect(match.hasAttribute("disabled")).toBe(false);
    expect(match.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(match);
    // A press while it saves opens nothing.
    await user.click(match);
    expect(screen.queryByRole("dialog", { name: "Match Dana Example" })).toBeNull();
  });

  it("tells the main process the People tab is on screen, and when it goes", async () => {
    const zeke = stubZeke({ view: oneAccount, workspaces: twoWorkspacesWith(engineId) });
    const { unmount } = render(pageFor(engineId, withPeople()));
    await showPeopleTab();
    await screen.findByRole("table");
    expect(zeke.slackCalls).toContainEqual({
      name: "reportSlackPeopleShown",
      arguments: [adaAccount.id, engineId, true],
    });
    unmount();
    expect(zeke.slackCalls).toContainEqual({
      name: "reportSlackPeopleShown",
      arguments: [adaAccount.id, engineId, false],
    });
  });

  it("asks again whenever no people are held and no request is out", async () => {
    const zeke = stubZeke({ view: oneAccount, workspaces: twoWorkspacesWith(engineId) });
    const { rerender } = render(pageFor(engineId, withPeople()));
    await showPeopleTab();
    await screen.findByRole("table");
    const searches = () => zeke.slackCalls.filter((call) => call.name === "searchSlackPeople");
    const before = searches().length;
    // The main process dropped them (the tab was hidden a moment): it asks at once.
    rerender(pageFor(engineId, withPeople({ people: null })));
    await waitFor(() => expect(searches().length).toBe(before + 1));
    expect(screen.getByRole("main", { name: "Slack" }).textContent).toContain("Loading members…");
  });
});

/** The People tab of an admin, with `people` as given, drawn alone. */
const adminPage = (slack: SlackViewEncoded) => (
  <main aria-label="Slack">
    <SlackSettings
      slack={{
        view: slack,
        notice: null,
        act: async (call: () => Promise<unknown>) => {
          await call();
          return true;
        },
        actView: (call) => call(),
      }}
      workspaces={controller({
        ...twoWorkspacesWith(engineId),
        accounts: [
          {
            accountId: adaAccount.id,
            status: "loaded",
            workspaces: [{ id: engineId, name: "Analytical Engine", role: "admin" }],
          },
        ],
      })}
      accounts={{
        view: oneAccount,
        notice: null,
        act: () => Promise.resolve(oneAccount),
        refresh: () => Promise.resolve(),
      }}
      members={controller(membersOf())}
      channels={controller({ _tag: "ChannelsView" as const, workspace: null, notice: null })}
    />
  </main>
);

describe("Settings › Slack › People: the match picker", () => {
  it("starts a person nobody chose for with no choice, and Save stays off on the match now", async () => {
    const zeke = stubZeke({ view: oneAccount, workspaces: workspacesAs("admin") });
    const user = userEvent.setup();
    render(adminPage(withPeople()));
    await showPeopleTab();
    const table = await screen.findByRole("table");
    await user.click(within(table).getByRole("button", { name: "Match existing… (Dana Example)" }));
    const dialog = await screen.findByRole("dialog", { name: "Match Dana Example" });
    expect(dialog.textContent).toContain("Now: not matched to anyone in Zeke.");
    expect(
      within(dialog)
        .getAllByRole("radio")
        .some((radio) => radio.getAttribute("aria-checked") === "true"),
    ).toBe(false);
    const save = within(dialog).getByRole("button", { name: "Save" });
    // One Save on the default would have pinned the person: there is none.
    await user.click(save);
    expect(zeke.slackCalls.some((call) => call.name === "matchSlackPerson")).toBe(false);
    expect(screen.queryByRole("dialog", { name: "Match Dana Example" })).not.toBeNull();
    // No "Match automatically" for a person no admin chose for.
    expect(within(dialog).queryByRole("radio", { name: "Match automatically" })).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));

    // A person matched by email: the picker says so, and Save is off on that member.
    await user.click(
      within(table).getByRole("button", { name: "Change the match of Ada Example" }),
    );
    const change = await screen.findByRole("dialog", { name: "Match Ada Example" });
    expect(change.textContent).toContain("Now: Ada. Matched by email.");
    expect(within(change).getByRole("radio", { name: "Ada" }).getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(within(change).getByRole("button", { name: "Save" }).hasAttribute("disabled")).toBe(
      true,
    );
  });

  it("shows a person an admin set Not in Zeke as set, and Match automatically takes it away", async () => {
    const zeke = stubZeke({ view: oneAccount, workspaces: workspacesAs("admin") });
    const user = userEvent.setup();
    const pinned = person("00000000-0000-4000-8000-0000000000c1", "Pinned Example", {
      pinned: true,
    });
    render(adminPage(withPeople({ people: loadedPeople([pinned]) })));
    await showPeopleTab();
    const table = await screen.findByRole("table");
    expect(within(table).getAllByRole("row")[1]?.textContent).toContain(
      "Not in ZekeSet by an admin",
    );
    await user.click(
      within(table).getByRole("button", { name: "Match existing… (Pinned Example)" }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Match Pinned Example" });
    expect(dialog.textContent).toContain("Now: Not in Zeke. Set by an admin.");
    expect(
      within(dialog).getByRole("radio", { name: "Not in Zeke" }).getAttribute("aria-checked"),
    ).toBe("true");
    await user.click(within(dialog).getByRole("radio", { name: "Match automatically" }));
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(zeke.slackCalls).toContainEqual({
      name: "matchSlackPerson",
      arguments: [adaAccount.id, engineId, pinned.id, { kind: "automatic" }],
    });
  });
});

describe("Settings › Slack: failures where the action was taken", () => {
  it("shows a failed match under its row, with Try again sending the same choice", async () => {
    const zeke = stubZeke({ view: oneAccount, workspaces: workspacesAs("admin") });
    const user = userEvent.setup();
    const dana = "00000000-0000-4000-8000-0000000000a3";
    const people = {
      ...loadedPeople(examplePeople),
      matchFailures: [
        {
          personId: dana,
          notice: "That member is matched to another person from Slack. Undo that match first.",
          choice: { kind: "member" as const, userId: graceId },
        },
      ],
    };
    render(adminPage(withPeople({ people })));
    await showPeopleTab();
    const table = await screen.findByRole("table");
    const rows = within(table).getAllByRole("row");
    const danaRow = rows.findIndex((row) => row.textContent?.includes("Dana Example"));
    const failureRow = rows[danaRow + 1];
    expect(failureRow?.textContent).toContain("That member is matched to another person");
    if (failureRow === undefined) throw new Error("The failure has a row of its own.");
    await user.click(within(failureRow).getByRole("button", { name: "Try again" }));
    expect(zeke.slackCalls).toContainEqual({
      name: "matchSlackPerson",
      arguments: [adaAccount.id, engineId, dana, { kind: "member", userId: graceId }],
    });
  });

  it("shows a failed Refresh under the workspace's row and a failed disconnect in one's own", async () => {
    const zeke = stubZeke({ view: oneAccount, workspaces: workspacesAs("admin") });
    const user = userEvent.setup();
    const base = withPeople({ account: "connected" });
    const workspace = base.workspace;
    if (workspace === null) throw new Error("Slack is connected in this test.");
    const { rerender } = render(adminPage(base));
    const main = screen.getByRole("main", { name: "Slack" });
    expect(within(main).queryAllByRole("alert")).toEqual([]);
    // Failures that appear while the page is shown are announced.
    rerender(
      adminPage({
        ...base,
        workspace: {
          ...workspace,
          refreshFailure: "Zeke could not reach the server. Check your connection, then try again.",
          disconnectAccountFailure: "Zeke could not do that. Try again.",
        },
      }),
    );
    const alerts = within(main).getAllByRole("alert");
    expect(alerts.map((alert) => alert.textContent)).toEqual([
      "Zeke could not reach the server. Check your connection, then try again.",
      "Zeke could not do that. Try again.",
    ]);
    const [refreshAgain, disconnectAgain] = within(main).getAllByRole("button", {
      name: "Try again",
    });
    if (refreshAgain === undefined || disconnectAgain === undefined) {
      throw new Error("Each failure has its Try again.");
    }
    await user.click(refreshAgain);
    expect(zeke.slackCalls).toContainEqual({
      name: "refreshSlackPeople",
      arguments: [adaAccount.id, engineId],
    });
    await user.click(disconnectAgain);
    expect(zeke.slackCalls).toContainEqual({
      name: "disconnectOwnSlack",
      arguments: [adaAccount.id, engineId],
    });
  });

  it("does not announce failures already there when the page opens, only one that comes back", async () => {
    stubZeke({ view: oneAccount, workspaces: workspacesAs("admin") });
    const base = withPeople({ account: "connected" });
    const workspace = base.workspace;
    if (workspace === null) throw new Error("Slack is connected in this test.");
    const dana = "00000000-0000-4000-8000-0000000000a3";
    const matchFailure = {
      personId: dana,
      notice: "That member is matched to another person from Slack. Undo that match first.",
      choice: { kind: "member" as const, userId: graceId },
    };
    const failed = (matchFailures: Array<typeof matchFailure>, refreshFailure: string | null) => ({
      ...base,
      workspace: {
        ...workspace,
        refreshFailure,
        disconnectAccountFailure: "Zeke could not do that. Try again.",
        people: { ...loadedPeople(examplePeople), matchFailures },
      },
    });
    const refreshFailure =
      "Zeke could not reach the server. Check your connection, then try again.";
    const { rerender } = render(adminPage(failed([matchFailure], refreshFailure)));
    const main = screen.getByRole("main", { name: "Slack" });
    await userEvent.setup().click(within(main).getByRole("tab", { name: /^Members/ }));
    await screen.findByRole("table");
    expect(main.textContent).toContain(refreshFailure);
    expect(main.textContent).toContain("Zeke could not do that. Try again.");
    expect(main.textContent).toContain(matchFailure.notice);
    expect(within(main).queryAllByRole("alert")).toEqual([]);

    // Once a line goes, the next failure there is announced; the others stay quiet.
    rerender(adminPage(failed([], null)));
    rerender(adminPage(failed([matchFailure], refreshFailure)));
    expect(
      within(main)
        .getAllByRole("alert")
        .map((alert) => alert.textContent),
    ).toEqual([refreshFailure, matchFailure.notice]);
  });

  it("says a People load was refused for the role, not that the server is unreachable", async () => {
    stubZeke({ view: oneAccount, workspaces: workspacesAs("member") });
    render(
      pageFor(
        engineId,
        withPeople({
          people: { ...loadedPeople([]), status: "unreachable", refused: true },
        }),
      ),
    );
    await showPeopleTab();
    const main = screen.getByRole("main", { name: "Slack" });
    await waitFor(() =>
      expect(main.textContent).toContain(
        "Only owners, admins and members can see the people from Slack.",
      ),
    );
    expect(main.textContent).not.toContain("could not reach the server");
  });
});

describe("Settings › Slack › People: Show more", () => {
  it("stays focusable while its page loads, says so, and moves the focus to the first new row", async () => {
    const zeke = stubZeke({ view: oneAccount, workspaces: workspacesAs("member") });
    const user = userEvent.setup();
    const first = examplePeople.slice(0, 3);
    const page = (people: SlackPeople) =>
      pageFor(engineId, withPeople({ people: { ...people, hasMore: true } }));
    const { rerender } = render(page(loadedPeople(first)));
    await showPeopleTab();
    const more = await screen.findByRole("button", { name: "Show more" });
    await user.click(more);
    expect(zeke.slackCalls).toContainEqual({
      name: "moreSlackPeople",
      arguments: [adaAccount.id, engineId],
    });
    rerender(page({ ...loadedPeople(first), loadingMore: true }));
    const loading = screen.getByRole("button", { name: "Show more" });
    expect(loading.getAttribute("aria-disabled")).toBe("true");
    expect(loading.hasAttribute("disabled")).toBe(false);
    expect(screen.getByRole("main", { name: "Slack" }).textContent).toContain(
      "Loading more members…",
    );
    rerender(page(loadedPeople(examplePeople)));
    const rows = within(screen.getByRole("table")).getAllByRole("row");
    // The header row, then the people: the fourth person is the first new one.
    await waitFor(() => expect(document.activeElement).toBe(rows[4]));
  });
});

describe("Settings › Slack › your own account: the focus after a disconnect and the code form", () => {
  it("gives the focus to Connect once the account is disconnected", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      slack: withPeople({ account: "connected" }),
      answerSlack: { disconnectOwnSlack: withPeople({ account: null }) },
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    await user.click(within(page).getByRole("button", { name: "Disconnect" }));
    const dialog = await screen.findByRole("alertdialog", {
      name: "Disconnect your Slack account?",
    });
    await user.click(within(dialog).getByRole("button", { name: "Disconnect" }));
    const connect = await within(page).findByRole("button", { name: "Connect" });
    await waitFor(() => expect(document.activeElement).toBe(connect));
  });

  it("folds the code form away behind Have a code?, unless a connection waits", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      slack: withPeople({ account: null }),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    const toggle = within(page).getByRole("button", { name: "Have a code?" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(within(page).queryByRole("textbox", { name: "Code from Slack's page" })).toBeNull();
    await user.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const field = within(page).getByRole("textbox", { name: "Code from Slack's page" });
    await user.type(field, "AbcFinishCode");
    await user.click(within(page).getByRole("button", { name: "Continue" }));
    expect(zeke.slackCalls).toContainEqual({
      name: "pasteSlackCode",
      // From "Your Slack account": a code this run did not start finishes as the account's.
      arguments: ["AbcFinishCode", "own"],
    });
  });

  it("disconnects the account of the workspace the confirmation opened on, whatever is selected later", async () => {
    const zeke = stubZeke({ view: oneAccount, workspaces: twoWorkspacesWith(engineId) });
    const user = userEvent.setup();
    const { rerender } = render(pageFor(engineId, withPeople({ account: "connected" })));
    const main = screen.getByRole("main", { name: "Slack" });
    await user.click(within(main).getByRole("button", { name: "Disconnect" }));
    const dialog = await screen.findByRole("alertdialog", {
      name: "Disconnect your Slack account?",
    });
    // The selection moves while the confirmation is open.
    rerender(pageFor(babbageId, inWorkspace(withPeople({ account: "connected" }), babbageId)));
    await user.click(within(dialog).getByRole("button", { name: "Disconnect" }));
    const disconnects = zeke.slackCalls.filter((call) => call.name === "disconnectOwnSlack");
    expect(disconnects).toEqual([
      { name: "disconnectOwnSlack", arguments: [adaAccount.id, engineId] },
    ]);
  });
});
