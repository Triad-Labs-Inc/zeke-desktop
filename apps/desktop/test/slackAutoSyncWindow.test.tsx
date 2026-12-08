// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  ChannelsViewEncoded,
  SlackViewEncoded,
  WorkspaceRole,
  WorkspacesViewEncoded,
} from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { isNewFromSlack, suggestedNewName } from "../src/renderer/lib/slackAutoSync.ts";
import {
  adaAccount,
  emptyChannels,
  emptyView,
  emptyWorkspaces,
  installDialogShims,
  stubZeke,
} from "./fakeZeke.tsx";

/**
 * "Auto-sync new channels" in Settings › Slack, in the window: the "New
 * Slack channels" switch (who may turn it, its failure line), the held
 * channels in their tinted band and their three actions (Link to #name off
 * with why, Create new with its name checked and the server's refusal in
 * the dialog, Dismiss), and the Channels tab's "New from Slack" tag and Undo.
 */

installDialogShims();

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** `value`, which the test knows is there. */
const must = <T,>(value: T | undefined): T => {
  if (value === undefined) throw new Error("Missing in the test");
  return value;
};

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
type AutoSyncView = NonNullable<SlackWorkspace["autoSync"]>;
type SlackChannelEncoded = AutoSyncView["held"][number];

const channelsView: ChannelsViewEncoded = {
  ...emptyChannels,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    channels: [],
    selectedChannelId: null,
    viewedChannel: null,
    people: null,
    browse: null,
    candidates: null,
  },
};

const recently = new Date(Date.now() - 60 * 60 * 1000).toISOString();
const longAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();

const slackChannel = (
  id: string,
  name: string,
  extra: Partial<SlackChannelEncoded> = {},
): SlackChannelEncoded => ({
  id,
  name,
  isPrivate: false,
  isShared: false,
  isArchived: false,
  memberCount: 3,
  link: null,
  unlinkedReason: null,
  ...extra,
});

const roadmap = slackChannel("00000000-0000-4000-8000-0000000000a1", "roadmap", {
  autoSync: { state: "held", reason: "name-taken", name: "roadmap", at: recently, canLink: true },
});
const offsite = slackChannel("00000000-0000-4000-8000-0000000000a2", "offsite", {
  isPrivate: true,
  autoSync: { state: "held", reason: "name-taken", name: "offsite", at: recently },
});
const linkOf = (id: string, name: string) => ({
  id: `link-${id}`,
  channel: {
    id: `00000000-0000-4000-8000-0000000000c${id.slice(-1)}`,
    name,
    visibility: "public" as const,
  },
  attention: null,
});
const launch = slackChannel("00000000-0000-4000-8000-0000000000b1", "launch-spring", {
  link: linkOf("b1", "launch-spring"),
  autoSync: { state: "synced", at: recently, canUndo: true },
});
const older = slackChannel("00000000-0000-4000-8000-0000000000b2", "older", {
  link: linkOf("b2", "older"),
  autoSync: { state: "synced", at: longAgo },
});

const autoSyncList = (extra: Partial<AutoSyncView> = {}): AutoSyncView => ({
  status: "loaded",
  held: [roadmap, offsite],
  synced: [launch, older],
  heldPrivateUnseen: 0,
  refused: false,
  deciding: [],
  outdated: [],
  failures: [],
  ...extra,
});

/** The held band, named by its heading: name clashes, or "waiting for you" for other holds. */
const heldRegion = { name: /new Slack channels? (held for name clash|waiting for you)/ };

const slackView = (
  workspace: Partial<SlackWorkspace> = {},
  autoSync: { on: boolean; canChange?: true } = { on: true, canChange: true },
): SlackViewEncoded => ({
  _tag: "SlackView",
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    connection: {
      available: true,
      workspace: {
        teamName: "Example Team",
        status: "connected",
        connectedByName: "Jonah",
        connectedAt: "2026-12-02T10:00:00.000Z",
        disconnectedBy: null,
        autoSync,
      },
      account: {
        status: "connected",
        revokedReason: null,
        connectedAt: "2026-12-02T10:00:00.000Z",
      },
      channels: { count: 4 },
    },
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
  notice: null,
});

const channelsTab = (
  rows: ReadonlyArray<SlackChannelEncoded>,
): NonNullable<SlackWorkspace["channels"]> => ({
  query: "",
  status: "loaded",
  channels: rows,
  hasMore: false,
  loadingMore: false,
  linking: [],
  outdated: [],
  refused: false,
  linkFailures: [],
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

describe("Settings › Slack › New Slack channels", () => {
  it("lets an owner or admin turn it off, saying both rules and that it is on by default", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      channels: channelsView,
      slack: slackView(),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    const row = within(page).getByRole("region", { name: "New Slack channels" });
    const toggle = within(row).getByRole("switch", {
      name: "Link new Slack channels automatically",
    });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(row.textContent).toContain("Every new public channel in Slack");
    expect(row.textContent).toContain(
      "every channel Jonah creates or joins there, private ones too",
    );
    expect(row.textContent).toContain("On by default.");
    await user.click(toggle);
    expect(zeke.slackCalls).toContainEqual({
      name: "setSlackAutoSync",
      arguments: [adaAccount.id, engineId, false],
    });
  });

  it("shows a member whether it is on, off-limits, and a guest nothing", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView,
      slack: slackView({}, { on: true }),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    const row = within(page).getByRole("region", { name: "New Slack channels" });
    expect(row.textContent).toContain("Managed by admins.");
    const toggle = within(row).getByRole("switch");
    expect(toggle.getAttribute("aria-disabled")).toBe("true");
    await user.click(toggle);
    expect(zeke.slackCalls.some((call) => call.name === "setSlackAutoSync")).toBe(false);
    // No held list for a member: the main process is never asked for it.
    expect(zeke.slackCalls.some((call) => call.name === "loadSlackAutoSync")).toBe(false);
    cleanup();

    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("guest"),
      channels: channelsView,
      slack: slackView({}, { on: true }),
    });
    render(<App />);
    const guestPage = await openSlack(userEvent.setup());
    expect(within(guestPage).queryByRole("region", { name: "New Slack channels" })).toBeNull();
  });

  it("says why a turn failed under the row, with Try again only when the server could not be reached", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      channels: channelsView,
      slack: slackView({
        autoSyncSwitchFailure: {
          notice: "Zeke could not reach the server.",
          on: false,
          canRetry: true,
        },
      }),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    const row = within(page).getByRole("region", { name: "New Slack channels" });
    expect(row.textContent).toContain("Zeke could not reach the server.");
    await user.click(within(row).getByRole("button", { name: "Try again" }));
    expect(zeke.slackCalls).toContainEqual({
      name: "setSlackAutoSync",
      arguments: [adaAccount.id, engineId, false],
    });
    act(() =>
      zeke.pushSlack(
        slackView({
          autoSyncSwitchFailure: {
            notice: "Only owners and admins can decide how new Slack channels sync.",
            on: false,
            canRetry: false,
          },
        }),
      ),
    );
    expect(within(row).queryByRole("button", { name: "Try again" })).toBeNull();
  });
});

describe("Settings › Slack › held new Slack channels", () => {
  it("asks for the list while shown, and lists each held channel with its actions", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      channels: channelsView,
      slack: slackView(),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    await waitFor(() =>
      expect(zeke.slackCalls).toContainEqual({
        name: "loadSlackAutoSync",
        arguments: [adaAccount.id, engineId],
      }),
    );
    expect(zeke.slackCalls).toContainEqual({
      name: "reportSlackAutoSyncShown",
      arguments: [adaAccount.id, engineId, true],
    });
    act(() => zeke.pushSlack(slackView({ autoSync: autoSyncList() })));
    const held = await within(page).findByRole("region", heldRegion);
    expect(within(held).getByRole("heading").textContent).toBe(
      "2 new Slack channels held for name clashes",
    );
    // A calm tinted band with a hairline all round, never a stripe on one side.
    expect(held.hasAttribute("data-on-tint")).toBe(true);
    expect(held.className).toContain("bg-thread-tint");
    expect(held.className).toContain("rounded-[10px]");
    expect(held.className).not.toMatch(/border-l-/);
    const rows = within(held)
      .getAllByRole("row")
      .filter((row) => row.hasAttribute("data-held-channel"));
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain("#roadmap already exists in Zeke.");
    // The visible words name the Zeke channel; the full names stay for screen readers.
    const firstButtons = within(must(rows[0]))
      .getAllByRole("button")
      .map((button) => [button.textContent, button.getAttribute("data-variant")]);
    expect(firstButtons).toEqual([
      ["Link to #roadmap", "default"],
      ["Create new", "outline"],
      ["Dismiss", "ghost"],
    ]);
    expect(rows[1]?.textContent).toContain(", private");

    // Link to it works where the server says it can.
    await user.click(
      within(must(rows[0])).getByRole("button", { name: "Link to #roadmap in Zeke" }),
    );
    expect(zeke.slackCalls).toContainEqual({
      name: "decideSlackAutoSync",
      arguments: [adaAccount.id, engineId, roadmap.id, { kind: "link" }],
    });
    // Off, with why, where it cannot.
    const offLink = within(must(rows[1])).getByRole("button", {
      name: "Link to #offsite in Zeke",
    });
    expect(offLink.getAttribute("aria-disabled")).toBe("true");
    expect(offLink.getAttribute("aria-describedby")).not.toBeNull();
    const reason = document.getElementById(offLink.getAttribute("aria-describedby") ?? "");
    expect(reason?.textContent).toContain("can't be linked to # offsite");
    await user.click(offLink);
    expect(
      zeke.slackCalls.filter(
        (call) => call.name === "decideSlackAutoSync" && call.arguments[2] === offsite.id,
      ),
    ).toHaveLength(0);

    await user.click(within(must(rows[1])).getByRole("button", { name: "Dismiss # offsite" }));
    expect(zeke.slackCalls).toContainEqual({
      name: "decideSlackAutoSync",
      arguments: [adaAccount.id, engineId, offsite.id, { kind: "skip" }],
    });
  });

  it("shows a failed decision under its row, with Try again only when the server could not be reached", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      channels: channelsView,
      slack: slackView({
        autoSync: autoSyncList({
          failures: [
            {
              slackChannelId: roadmap.id,
              channelName: "roadmap",
              notice: "Zeke could not reach the server.",
              action: { kind: "link" },
              canRetry: true,
            },
            {
              slackChannelId: offsite.id,
              channelName: "offsite",
              notice: "That channel was decided already, or you can no longer see it.",
              action: { kind: "skip" },
              canRetry: false,
            },
          ],
        }),
      }),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    const held = await within(page).findByRole("region", heldRegion);
    expect(held.textContent).toContain("That channel was decided already");
    const tryAgain = within(held).getAllByRole("button", { name: "Try again" });
    expect(tryAgain).toHaveLength(1);
    await user.click(must(tryAgain[0]));
    expect(zeke.slackCalls).toContainEqual({
      name: "decideSlackAutoSync",
      arguments: [adaAccount.id, engineId, roadmap.id, { kind: "link" }],
    });
  });

  it("creates a held channel under a name the admin types, checked as typed, keeping the dialog open on the server's refusal", async () => {
    const refused = slackView({
      autoSync: autoSyncList({
        failures: [
          {
            slackChannelId: roadmap.id,
            channelName: "roadmap",
            notice: "A channel in Zeke has that name. Choose another.",
            action: { kind: "create", name: "roadmap-2" },
            canRetry: false,
          },
        ],
      }),
    });
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      channels: channelsView,
      slack: slackView({ autoSync: autoSyncList() }),
      answerSlack: { decideSlackAutoSync: refused },
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    const held = await within(page).findByRole("region", heldRegion);
    await user.click(
      within(held).getByRole("button", { name: "Create new channel for # roadmap" }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Create # roadmap as a new channel" });
    const field = within(dialog).getByRole("textbox", { name: "Channel name" });
    expect(field).toHaveProperty("value", "roadmap-2");
    const create = within(dialog).getByRole("button", { name: "Create channel" });
    expect(within(dialog).queryByRole("alert")).toBeNull();
    // Checked as it is typed: the rule shows at once and Create is off,
    // with no try at Create first.
    await user.clear(field);
    expect(within(dialog).queryByRole("alert")).toBeNull();
    expect(create).toHaveProperty("disabled", true);
    await user.type(field, "bad name!");
    expect(field).toHaveProperty("value", "bad-name!");
    expect(within(dialog).getByRole("alert").textContent).toContain("A channel name needs");
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(create).toHaveProperty("disabled", true);
    await user.clear(field);
    await user.type(field, "-");
    expect(within(dialog).getByRole("alert").textContent).toContain("A channel name needs");
    expect(create).toHaveProperty("disabled", true);
    // A name that breaks the rules is never sent.
    await user.click(create);
    expect(zeke.slackCalls.some((call) => call.name === "decideSlackAutoSync")).toBe(false);

    await user.clear(field);
    await user.type(field, "roadmap-2");
    expect(within(dialog).queryByRole("alert")).toBeNull();
    expect(create).toHaveProperty("disabled", false);
    await user.click(within(dialog).getByRole("button", { name: "Create channel" }));
    expect(zeke.slackCalls).toContainEqual({
      name: "decideSlackAutoSync",
      arguments: [adaAccount.id, engineId, roadmap.id, { kind: "create", name: "roadmap-2" }],
    });
    await waitFor(() =>
      expect(dialog.textContent).toContain("A channel in Zeke has that name. Choose another."),
    );
    expect(screen.getByRole("dialog", { name: "Create # roadmap as a new channel" })).toBe(dialog);
    // Said once: in the dialog, not again under the row.
    expect(
      document.body.textContent?.split("A channel in Zeke has that name. Choose another."),
    ).toHaveLength(2);
  });

  it("closes the create dialog once the server took it", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      channels: channelsView,
      slack: slackView({ autoSync: autoSyncList() }),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    const held = await within(page).findByRole("region", heldRegion);
    await user.click(
      within(held).getByRole("button", { name: "Create new channel for # roadmap" }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Create # roadmap as a new channel" });
    await user.click(within(dialog).getByRole("button", { name: "Create channel" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Create # roadmap as a new channel" }),
      ).toBeNull(),
    );
    expect(zeke.slackCalls).toContainEqual({
      name: "decideSlackAutoSync",
      arguments: [adaAccount.id, engineId, roadmap.id, { kind: "create", name: "roadmap-2" }],
    });
  });
});

describe("Settings › Slack › held new Slack channels, private and unusable channels", () => {
  const seeing = { count: 3, names: ["Grace Hopper", "Mary Somerville"], key: "f".repeat(32) };
  const privateHeld = slackChannel("00000000-0000-4000-8000-0000000000a3", "leadership", {
    isPrivate: true,
    autoSync: {
      state: "held",
      reason: "name-taken",
      name: "leadership",
      at: recently,
      canLink: true,
      wouldNewlySee: seeing,
    },
  });
  const unusable = slackChannel("00000000-0000-4000-8000-0000000000a4", "設計", {
    autoSync: { state: "held", reason: "name-unusable", name: "slack-channel", at: recently },
  });

  it("asks to confirm who would newly see a private channel's Slack history, and shows a refusal in the dialog", async () => {
    const refused = slackView({
      autoSync: autoSyncList({
        held: [privateHeld],
        failures: [
          {
            slackChannelId: privateHeld.id,
            channelName: "leadership",
            notice: "Who would newly see this channel's Slack history changed.",
            action: { kind: "link", confirmNewlySee: seeing.key },
            canRetry: false,
          },
        ],
      }),
    });
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      channels: channelsView,
      slack: slackView({ autoSync: autoSyncList({ held: [privateHeld] }) }),
      answerSlack: { decideSlackAutoSync: refused },
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    const held = await within(page).findByRole("region", heldRegion);
    await user.click(within(held).getByRole("button", { name: "Link to #leadership in Zeke" }));
    // Nothing is sent before the confirmation.
    expect(zeke.slackCalls.some((call) => call.name === "decideSlackAutoSync")).toBe(false);
    const dialog = await screen.findByRole("dialog", {
      name: "Link # leadership to # leadership?",
    });
    expect(dialog.textContent).toContain("These 3 people will see #leadership's Slack history.");
    const people = within(dialog).getByRole("list", {
      name: "People who will see its Slack history",
    });
    expect(
      within(people)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["Grace Hopper", "Mary Somerville", "and 1 more"]);
    await user.click(within(dialog).getByRole("button", { name: "Link and share its history" }));
    expect(zeke.slackCalls).toContainEqual({
      name: "decideSlackAutoSync",
      arguments: [
        adaAccount.id,
        engineId,
        privateHeld.id,
        { kind: "link", confirmNewlySee: seeing.key },
      ],
    });
    await waitFor(() =>
      expect(dialog.textContent).toContain("Who would newly see this channel's Slack history"),
    );
    // Said once: in the dialog, not again under the row.
    expect(
      document.body.textContent?.split("Who would newly see this channel's Slack history"),
    ).toHaveLength(2);
  });

  it("says why Link is off only when it is off for a reason, and offers no Link for a name Zeke cannot use", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      channels: channelsView,
      slack: slackView({
        autoSync: autoSyncList({ held: [offsite, unusable], deciding: [] }),
      }),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    const held = await within(page).findByRole("region", heldRegion);
    const rows = within(held)
      .getAllByRole("row")
      .filter((row) => row.hasAttribute("data-held-channel"));
    expect(within(held).getByRole("heading").textContent).toBe(
      "2 new Slack channels waiting for you",
    );
    expect(held.textContent).toContain(
      "These new Slack channels wait until you choose how to bring them into Zeke.",
    );
    expect(rows[0]?.textContent).toContain("can't be linked");
    expect(rows[1]?.textContent).toContain("#設計 has no name Zeke can use.");
    expect(within(must(rows[1])).queryByRole("button", { name: /^Link / })).toBeNull();
    expect(
      within(must(rows[1])).getByRole("button", { name: "Create new channel for # 設計" }),
    ).not.toBeNull();
  });

  it("hides the reason while a decision is out, and counts held private channels the admin isn't in", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      channels: channelsView,
      slack: slackView({
        autoSync: autoSyncList({ held: [offsite], deciding: [offsite.id], heldPrivateUnseen: 2 }),
      }),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    const held = await within(page).findByRole("region", heldRegion);
    expect(within(held).getByRole("heading").textContent).toBe(
      "1 new Slack channel held for name clash",
    );
    expect(held.textContent).not.toContain("can't be linked");
    expect(held.textContent).toContain("2 held private channels you aren't in wait.");
  });

  it("counts held private channels the admin isn't in when none is listed", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      channels: channelsView,
      slack: slackView({ autoSync: autoSyncList({ held: [], heldPrivateUnseen: 1 }) }),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    await waitFor(() =>
      expect(page.textContent).toContain("1 held private channel you aren't in waits."),
    );
  });
});

describe("Settings › Slack › Channels, for channels auto-sync linked", () => {
  it("tags them New from Slack for a week, and offers Undo while the server says it can work", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      channels: channelsView,
      slack: slackView({
        autoSync: autoSyncList({ held: [] }),
        channels: channelsTab([
          // The tab's own rows carry no `canUndo`: the list's say it.
          { ...launch, autoSync: { state: "synced", at: recently } },
          older,
        ]),
      }),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    const panel = within(page).getByRole("tabpanel");
    const launchRow = within(panel)
      .getAllByRole("row")
      .find((row) => within(row).queryByRole("switch", { name: "Link # launch-spring" }));
    const olderRow = within(panel)
      .getAllByRole("row")
      .find((row) => within(row).queryByRole("switch", { name: "Link # older" }));
    expect(launchRow?.textContent).toContain("New from Slack");
    expect(olderRow?.textContent).not.toContain("New from Slack");
    expect(within(must(olderRow)).queryByRole("button", { name: /^Undo/ })).toBeNull();

    const undo = within(must(launchRow)).getByRole("button", {
      name: "Undo auto-sync: remove # launch-spring from Zeke",
    });
    expect(undo.textContent).toBe("Undo auto-sync");
    expect(undo.getAttribute("data-variant")).toBe("outline");
    await user.click(undo);
    const dialog = await screen.findByRole("alertdialog", {
      name: "Remove # launch-spring from Zeke?",
    });
    expect(dialog.textContent).toContain("Nothing changes in Slack");
    await user.click(within(dialog).getByRole("button", { name: "Remove from Zeke" }));
    expect(zeke.slackCalls).toContainEqual({
      name: "decideSlackAutoSync",
      arguments: [adaAccount.id, engineId, launch.id, { kind: "undo" }],
    });
  });

  it("says under the row why Undo was refused once someone wrote in it from Zeke", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      channels: channelsView,
      slack: slackView({
        autoSync: autoSyncList({ held: [] }),
        channels: channelsTab([launch]),
      }),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    const panel = within(page).getByRole("tabpanel");
    act(() =>
      zeke.pushSlack(
        slackView({
          autoSync: autoSyncList({
            held: [],
            synced: [{ ...launch, autoSync: { state: "synced", at: recently } }],
            failures: [
              {
                slackChannelId: launch.id,
                channelName: "launch-spring",
                notice:
                  "Someone wrote in this channel from Zeke, so it can't be removed. Turn its link off instead.",
                action: { kind: "undo" },
                canRetry: false,
              },
            ],
          }),
          channels: channelsTab([launch]),
        }),
      ),
    );
    expect(panel.textContent).toContain("Someone wrote in this channel from Zeke");
    expect(within(panel).queryByRole("button", { name: /^Undo/ })).toBeNull();
    expect(within(panel).queryByRole("button", { name: "Try again" })).toBeNull();
    await user.keyboard("{Escape}");
  });
});

describe("auto-sync's failures, each where it was taken", () => {
  const linkFailed = {
    slackChannelId: roadmap.id,
    channelName: "roadmap",
    notice: "A public Slack channel can only be linked to a public channel.",
    action: { kind: "link" as const },
    canRetry: true,
  };

  it("keeps a held channel's failed Link off its Channels tab row", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      channels: channelsView,
      slack: slackView({
        autoSync: autoSyncList({ failures: [linkFailed] }),
        // The held channel is on the Channels tab too, unlinked.
        channels: channelsTab([roadmap, launch]),
      }),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    const held = await within(page).findByRole("region", heldRegion);
    expect(held.textContent).toContain(linkFailed.notice);
    const panel = within(page).getByRole("tabpanel");
    expect(panel.textContent).not.toContain(linkFailed.notice);
    expect(within(panel).queryByRole("button", { name: "Try again" })).toBeNull();
    await user.click(within(held).getByRole("button", { name: "Try again" }));
    expect(zeke.slackCalls.filter((call) => call.name === "decideSlackAutoSync")).toEqual([
      {
        name: "decideSlackAutoSync",
        arguments: [adaAccount.id, engineId, roadmap.id, { kind: "link" }],
      },
    ]);
  });

  it("says why a decision failed for a held channel the reload took away, with its name", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("admin"),
      channels: channelsView,
      slack: slackView({
        autoSync: autoSyncList({
          held: [],
          failures: [
            {
              ...linkFailed,
              notice: "That channel was decided already, or you can no longer see it.",
              canRetry: false,
            },
          ],
        }),
      }),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openSlack(user);
    await waitFor(() =>
      expect(page.textContent).toContain(
        "# roadmap: That channel was decided already, or you can no longer see it.",
      ),
    );
    expect(within(page).queryByRole("region", heldRegion)).toBeNull();
  });
});

describe("auto-sync's window rules", () => {
  it("keeps New from Slack for a week, and suggests the taken name with -2", () => {
    const now = new Date("2026-12-10T12:00:00.000Z");
    expect(isNewFromSlack("2026-12-04T12:00:01.000Z", now)).toBe(true);
    expect(isNewFromSlack("2026-12-03T12:00:00.000Z", now)).toBe(false);
    expect(isNewFromSlack("not a date", now)).toBe(false);
    expect(suggestedNewName("roadmap")).toBe("roadmap-2");
    expect(suggestedNewName("a".repeat(80))).toBe(`${"a".repeat(78)}-2`);
  });
});
