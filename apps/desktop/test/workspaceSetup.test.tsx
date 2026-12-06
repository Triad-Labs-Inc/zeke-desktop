// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { ChannelsViewEncoded, SlackViewEncoded, WorkspacesViewEncoded } from "@zeke/shared";
import { workspaceIconPictureUrl } from "@zeke/shared/workspaceIcons";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { nextWorkspaceSetup, type WorkspaceSetup } from "../src/renderer/lib/onboarding.ts";
import {
  adaAccount,
  emptyChannels,
  emptyView,
  emptyWorkspaces,
  graceAccount,
  installDialogShims,
  stubZeke,
} from "./fakeZeke.tsx";

/**
 * Creating a workspace from the onboarding canvas: "Name your workspace",
 * "Connect Slack", and once Slack is connected "Choose channels to bring
 * into Zeke", each through what a screen reader gets, with the Slack
 * calls they make.
 */

installDialogShims();

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const oneAccount = { ...emptyView, accounts: [adaAccount] };
const newId = "00000000-0000-4000-8000-0000000000aa";
const engineId = "00000000-0000-4000-8000-000000000001";
const notesId = "00000000-0000-4000-8000-000000000002";

/** Ada's workspaces, loaded, with the first selected as the main process does. */
const adaIn = (
  ...workspaces: ReadonlyArray<{ id: string; name: string; role: "owner" | "member" }>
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

const babbage = { id: newId, name: "Babbage", role: "owner" } as const;
const engine = { id: engineId, name: "Analytical Engine", role: "owner" } as const;
const notes = { id: notesId, name: "notes", role: "member" } as const;

/** What the create answers: the new workspace, selected. */
const created = (...others: ReadonlyArray<typeof engine | typeof notes>) => ({
  ...adaIn(babbage, ...others),
});

type WorkspaceChannels = NonNullable<ChannelsViewEncoded["workspace"]>;
type ChannelEncoded = WorkspaceChannels["channels"][number];

const zekeGeneral: ChannelEncoded = {
  id: "c-general",
  name: "general",
  visibility: "public",
  isGeneral: true,
  isInChannel: true,
  isCreator: true,
  memberCount: 1,
  conversation: null,
};

const zekeChannels = (selectedChannelId = zekeGeneral.id): ChannelsViewEncoded => ({
  ...emptyChannels,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: newId,
    status: "loaded",
    channels: [zekeGeneral, { ...zekeGeneral, id: "c-random", name: "random", isGeneral: false }],
    selectedChannelId,
    viewedChannel: null,
    people: null,
    browse: null,
    candidates: null,
  },
});

type SlackWorkspace = NonNullable<SlackViewEncoded["workspace"]>;
type SlackChannelRow = NonNullable<SlackWorkspace["channels"]>["channels"][number];

const slackView = (workspace: Partial<SlackWorkspace> = {}): SlackViewEncoded => ({
  _tag: "SlackView",
  workspace: {
    accountId: adaAccount.id,
    workspaceId: newId,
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
  notice: null,
});

const row = (name: string, fields: Partial<SlackChannelRow> = {}): SlackChannelRow => ({
  id: `S-${name}`,
  name,
  isPrivate: false,
  isShared: false,
  isArchived: false,
  memberCount: 4,
  link: null,
  unlinkedReason: null,
  ...fields,
});

const slackRows = [
  row("general"),
  row("random"),
  row("secret", { isPrivate: true }),
  row("partners", { isShared: true }),
  row("old", { isArchived: true }),
];

const channelsTab = (
  channels: ReadonlyArray<SlackChannelRow> = slackRows,
  fields: Partial<NonNullable<SlackWorkspace["channels"]>> = {},
): NonNullable<SlackWorkspace["channels"]> => ({
  query: "",
  status: "loaded",
  channels: [...channels],
  hasMore: false,
  loadingMore: false,
  linking: [],
  outdated: [],
  refused: false,
  linkFailures: [],
  ...fields,
});

/** Connected to Slack, with DM sync as `dms` says: its scopes granted or not. */
const connected = (
  options: {
    teamName?: string;
    dms?: "needs-scopes" | "has-scopes" | "not-allowed" | "active";
    tab?: NonNullable<SlackWorkspace["channels"]> | null;
  } = {},
  workspace: Partial<SlackWorkspace> = {},
) => {
  const dms = options.dms ?? "needs-scopes";
  return slackView({
    connection: {
      available: true,
      workspace: {
        teamName: options.teamName ?? "Example Team",
        status: "connected",
        connectedByName: "Ada",
        connectedAt: "2026-12-02T10:00:00.000Z",
        disconnectedBy: null,
        dmSync: { allowed: dms !== "not-allowed", canChange: true },
      },
      account: {
        status: "connected",
        revokedReason: null,
        connectedAt: "2026-12-02T10:00:00.000Z",
      },
      dmSync: {
        state: dms === "active" ? "active" : "off",
        revokedReason: null,
        hasScopes: dms === "has-scopes" || dms === "active",
        discovering: false,
        totalConversations: 0,
        syncedConversations: 0,
        removingConversations: 0,
      },
    },
    channels: options.tab === undefined ? channelsTab() : options.tab,
    ...workspace,
  });
};

const isDisabled = (element: HTMLElement) =>
  element.hasAttribute("disabled") || element.getAttribute("aria-disabled") === "true";

/** The first-workspace screen, with `options` for the fake main process. */
const startFirstWorkspace = (options: Parameters<typeof stubZeke>[0] = {}) => {
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: adaIn(),
    answerWorkspaces: { createWorkspace: created() },
    channels: zekeChannels(),
    ...options,
  });
  const user = userEvent.setup();
  render(<App />);
  return { zeke, user };
};

/** Names the workspace Babbage and creates it; resolves to step 2's card. */
const createBabbage = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.type(await screen.findByRole("textbox", { name: "Workspace name" }), "Babbage");
  await user.click(screen.getByRole("button", { name: "Create workspace" }));
  return screen.findByRole("region", { name: "Bring your Slack channels into Zeke" });
};

describe("Name your workspace", () => {
  it("is step 1 of 2, with the initial live in the field and no address or picture", async () => {
    const { zeke, user } = startFirstWorkspace();
    const card = await screen.findByRole("region", { name: "Name your workspace" });
    expect(within(card).getByText("Step 1 of 2 · Workspace")).toBeTruthy();
    expect(card.querySelector("[data-setup-progress]")?.getAttribute("data-setup-progress")).toBe(
      "1",
    );
    // One field: no address to choose and no picture to upload.
    expect(
      within(card)
        .getAllByRole("textbox")
        .map((field) => field.getAttribute("id")),
    ).toEqual([within(card).getByRole("textbox", { name: "Workspace name" }).getAttribute("id")]);
    expect(card.querySelector('input[type="file"]')).toBeNull();
    expect(card.textContent).not.toMatch(/URL|address|picture/i);

    const tile = card.querySelector("[data-workspace-tile]");
    expect(tile?.textContent).toBe("");
    const create = within(card).getByRole("button", { name: "Create workspace" });
    expect(isDisabled(create)).toBe(true);
    await user.type(within(card).getByRole("textbox", { name: "Workspace name" }), "babbage");
    expect(tile?.textContent).toBe("B");
    expect(isDisabled(create)).toBe(false);

    expect(within(card).getByText("Joining an existing team?")).toBeTruthy();
    const join = within(card).getByRole("button", { name: "Join with a code" });
    expect(join.querySelector("svg")).toBeNull();

    await user.click(create);
    expect(zeke.workspaceCalls).toEqual([
      { name: "createWorkspace", arguments: [adaAccount.id, "babbage"] },
    ]);
  });

  it("opens Join with a code from its footer", async () => {
    const { user } = startFirstWorkspace();
    await user.click(await screen.findByRole("button", { name: "Join with a code" }));
    expect(await screen.findByRole("region", { name: "Join with a code" })).toBeTruthy();
  });

  it("shows a failed create after submitting, and stays on step 1", async () => {
    const { user } = startFirstWorkspace({
      answerWorkspaces: {
        createWorkspace: { ...adaIn(), notice: "Zeke could not create the workspace." },
      },
    });
    const card = await screen.findByRole("region", { name: "Name your workspace" });
    expect(within(card).queryByRole("alert")).toBeNull();
    await user.type(within(card).getByRole("textbox", { name: "Workspace name" }), "Babbage");
    await user.click(within(card).getByRole("button", { name: "Create workspace" }));
    expect((await within(card).findByRole("alert")).textContent).toBe(
      "Zeke could not create the workspace.",
    );
    expect(screen.getByRole("region", { name: "Name your workspace" })).toBe(card);
  });

  it("has Back to Choose where to start, not Join with a code, when opened from there", async () => {
    const zeke = stubZeke({
      view: emptyView,
      answerWorkspaces: { createWorkspace: created(engine, notes) },
      channels: zekeChannels(),
    });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { name: "Sign in to Zeke" });
    act(() => zeke.push({ ...emptyView, signIn: "waiting" }));
    act(() => {
      zeke.push(oneAccount);
      zeke.pushWorkspaces(adaIn(engine, notes));
    });
    const launcher = await screen.findByRole("region", { name: "Choose where to start" });
    await user.click(within(launcher).getByRole("button", { name: "Create a workspace" }));
    const card = await screen.findByRole("region", { name: "Name your workspace" });
    expect(within(card).queryByRole("button", { name: "Join with a code" })).toBeNull();
    await user.click(within(card).getByRole("button", { name: "Back" }));
    await user.click(
      within(await screen.findByRole("region", { name: "Choose where to start" })).getByRole(
        "button",
        { name: "Create a workspace" },
      ),
    );
    expect(await createBabbage(user)).toBeTruthy();
  });

  it("leaves the rail's Create a workspace dialog as it was", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: adaIn(engine),
      answerWorkspaces: { createWorkspace: created(engine) },
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Create a workspace" }));
    const dialog = await screen.findByRole("dialog", { name: "Create a workspace" });
    await user.type(within(dialog).getByRole("textbox", { name: "Workspace name" }), "Babbage");
    await user.click(within(dialog).getByRole("button", { name: "Create" }));
    expect(zeke.workspaceCalls).toEqual([
      { name: "createWorkspace", arguments: [adaAccount.id, "Babbage"] },
    ]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // No setup canvas: the rail's dialog goes straight to the workspace.
    expect(
      screen.queryByRole("region", { name: "Bring your Slack channels into Zeke" }),
    ).toBeNull();
    expect(screen.getByRole("complementary", { name: "Zeke" })).toBeTruthy();
  });
});

describe("Connect Slack", () => {
  it("follows the create as step 2 of 2, with both marks and three calm promises", async () => {
    const { zeke, user } = startFirstWorkspace();
    const card = await createBabbage(user);
    // Still the canvas: no rail or sidebar under it.
    expect(screen.queryByRole("complementary", { name: "Zeke" })).toBeNull();
    expect(within(card).getByText("Step 2 of 2 · Connect Slack")).toBeTruthy();
    expect(card.querySelector("[data-setup-progress]")?.getAttribute("data-setup-progress")).toBe(
      "2",
    );
    expect(within(card).getByText("Optional")).toBeTruthy();
    const fills = [...card.querySelectorAll("svg path")].map((path) => path.getAttribute("fill"));
    expect(fills).toEqual(expect.arrayContaining(["#36c5f0", "#2eb67d", "#ecb22e", "#e01e5a"]));
    expect(card.querySelector('svg[viewBox="0 0 2447.6 2452.5"]')).not.toBeNull();
    expect(card.querySelector('svg[viewBox="0 0 100 100"]')).not.toBeNull();
    expect(
      within(card)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual([
      "You choose which channels to sync",
      "Sidebar focuses on active DMs from the last 30 days",
      "Disconnect anytime in Settings › Slack",
    ]);
    // No Slack view for the new workspace yet.
    expect(within(card).getByRole("status").textContent).toBe("Checking Slack…");
    act(() => zeke.pushSlack(slackView()));
    expect(await within(card).findByRole("button", { name: "Connect Slack" })).toBeTruthy();
  });

  it("connects through the workspace's Slack calls, with the code, the browser again and Cancel", async () => {
    const waiting = slackView({ connecting: "waiting" });
    const { zeke, user } = startFirstWorkspace({
      slack: slackView(),
      answerSlack: { connectSlack: waiting, cancelSlackConnect: slackView() },
    });
    const card = await createBabbage(user);
    await user.click(within(card).getByRole("button", { name: "Connect Slack" }));
    expect(zeke.slackCalls).toContainEqual({
      name: "connectSlack",
      arguments: [adaAccount.id, newId],
    });
    expect(await within(card).findByText("Waiting for browser")).toBeTruthy();
    await user.type(within(card).getByRole("textbox", { name: "Paste code" }), "abc-123");
    await user.click(within(card).getByRole("button", { name: "Continue" }));
    expect(zeke.slackCalls).toContainEqual({
      name: "pasteSlackCode",
      arguments: ["abc-123", "workspace"],
    });
    await user.click(within(card).getByRole("button", { name: "Re-open browser" }));
    expect(zeke.slackCalls.filter((call) => call.name === "connectSlack")).toHaveLength(2);
    await user.click(within(card).getByRole("button", { name: "Cancel" }));
    expect(zeke.slackCalls).toContainEqual({ name: "cancelSlackConnect", arguments: [] });
    expect(await within(card).findByRole("button", { name: "Connect Slack" })).toBeTruthy();
  });

  it("ignores Enter in Paste code when empty or while finishing", async () => {
    const waiting = slackView({ connecting: "waiting" });
    const { zeke, user } = startFirstWorkspace({
      slack: waiting,
    });
    const card = await createBabbage(user);
    const input = await within(card).findByRole("textbox", { name: "Paste code" });
    await user.type(input, "   {Enter}");
    expect(zeke.slackCalls.some((call) => call.name === "pasteSlackCode")).toBe(false);

    await user.clear(input);
    await user.type(input, "abc-123");
    act(() => zeke.pushSlack(slackView({ connecting: "finishing" })));
    await user.type(input, "{Enter}");
    expect(zeke.slackCalls.some((call) => call.name === "pasteSlackCode")).toBe(false);
  });

  it("uses refreshSlack and role=alert when Slack is unreachable", async () => {
    const unreachable = slackView({ status: "unreachable", connection: null });
    const { zeke, user } = startFirstWorkspace({
      slack: unreachable,
      answerSlack: { refreshSlack: slackView() },
    });
    const card = await createBabbage(user);
    expect(within(card).getByRole("alert").textContent).toBe(
      "Zeke could not reach the server to check Slack.",
    );
    await user.click(within(card).getByRole("button", { name: "Try again" }));
    expect(zeke.slackCalls).toContainEqual({ name: "refreshSlack", arguments: [] });
    expect(await within(card).findByRole("button", { name: "Connect Slack" })).toBeTruthy();
  });

  it("says so when Slack is not set up on the server, with Skip still there", async () => {
    const { user } = startFirstWorkspace({
      slack: slackView({ connection: { available: false, workspace: null, account: null } }),
    });
    const card = await createBabbage(user);
    expect(within(card).getByText("Slack is not set up on this server.")).toBeTruthy();
    expect(within(card).queryByRole("button", { name: "Connect Slack" })).toBeNull();
    expect(
      within(card).getByRole("button", { name: "Skip for now — go to #general" }),
    ).toBeTruthy();
  });

  it("skips into the workspace on #general, cancelling a waiting Slack connect", async () => {
    const waiting = slackView({ connecting: "waiting" });
    const { zeke, user } = startFirstWorkspace({
      slack: slackView(),
      answerSlack: { connectSlack: waiting, cancelSlackConnect: slackView() },
      channels: zekeChannels("c-random"),
    });
    const card = await createBabbage(user);
    await user.click(within(card).getByRole("button", { name: "Connect Slack" }));
    expect(await within(card).findByText("Waiting for browser")).toBeTruthy();
    await user.click(within(card).getByRole("button", { name: "Skip for now — go to #general" }));
    expect(await screen.findByRole("complementary", { name: "Zeke" })).toBeTruthy();
    expect(zeke.slackCalls).toContainEqual({ name: "cancelSlackConnect", arguments: [] });
    expect(zeke.channelCalls).toContainEqual({
      name: "selectChannel",
      arguments: [adaAccount.id, newId, "c-general"],
    });
  });

  it("reloads the Slack connection on focus, for the way back from the browser", async () => {
    const { zeke, user } = startFirstWorkspace({ slack: slackView() });
    await createBabbage(user);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(zeke.slackCalls).toContainEqual({ name: "reloadSlack", arguments: [] });
  });
});

/** Through step 2, then Slack connects. */
const reachPicker = async (
  options: Parameters<typeof stubZeke>[0] = {},
  view: SlackViewEncoded = connected(),
) => {
  const started = startFirstWorkspace({ slack: slackView(), ...options });
  await createBabbage(started.user);
  act(() => started.zeke.pushSlack(view));
  const card = await screen.findByRole("region", { name: "Choose channels to bring into Zeke" });
  return { ...started, card };
};

const rowOf = (card: HTMLElement, name: string) => {
  const found = card.querySelector<HTMLElement>(`[data-channel="${name}"]`);
  if (found === null) throw new Error(`No row for #${name}`);
  return found;
};

describe("Choose channels to bring into Zeke", () => {
  it("shows itself once Slack connects, with the team, the list and its badges", async () => {
    const { zeke, card } = await reachPicker();
    expect(card.textContent).toContain("Connected to Example Team Slack");
    expect(card.querySelector('svg[viewBox="0 0 2447.6 2452.5"]')).not.toBeNull();
    expect(zeke.slackCalls).toContainEqual({
      name: "reportSlackChannelsShown",
      arguments: [adaAccount.id, newId, true],
    });
    const list = within(card).getByRole("list", { name: "Slack channels" });
    // Archived channels are left out.
    expect(within(list).getAllByRole("listitem")).toHaveLength(4);
    expect(rowOf(card, "general").textContent).toContain("Links to #general");
    expect(rowOf(card, "random").textContent).not.toContain("Links to #general");
    expect(rowOf(card, "secret").textContent).toContain(", private");
    expect(rowOf(card, "partners").textContent).toContain("EXT");
    expect(rowOf(card, "random").textContent).not.toContain("EXT");

    // #general starts ticked.
    const general = within(rowOf(card, "general")).getByRole("checkbox");
    expect(general.getAttribute("aria-checked")).toBe("true");
    expect(within(card).getByText("1 selected")).toBeTruthy();
    expect(
      within(card).getByRole("button", { name: "Sync 1 channel & open workspace" }),
    ).toBeTruthy();

    const dms = within(card).getByRole("switch", { name: "Sync active direct messages" });
    expect(dms.getAttribute("aria-checked")).toBe("true");
    expect(card.textContent).toContain("Focuses on DMs active in the last 30 days.");
  });

  it("says the Slack workspace's picture was imported only once the workspace has one", async () => {
    const { zeke, card } = await reachPicker();
    expect(card.querySelector("[data-workspace-icon-imported]")).toBeNull();
    expect(card.textContent).not.toContain("Workspace icon imported");

    // Connecting brought Slack's picture: the main process loads the list again.
    const pictured = { ...babbage, iconVersion: 1 };
    act(() => zeke.pushWorkspaces(adaIn(pictured)));
    const badge = await within(card).findByText("Workspace icon imported");
    expect(badge.closest("[data-workspace-icon-imported]")).not.toBeNull();
    expect(badge.querySelector("img")?.getAttribute("src")).toBe(
      workspaceIconPictureUrl({ accountId: adaAccount.id, workspaceId: newId, version: 1 }),
    );
  });

  it("says Connected to Slack when Slack gave no team name", async () => {
    const { card } = await reachPicker({}, connected({ teamName: "" }));
    expect(card.textContent).toContain("Connected to Slack");
    expect(card.textContent).not.toContain("Connected to  Slack");
  });

  it("filters through the Slack channel search, keeping what was ticked", async () => {
    const { zeke, user, card } = await reachPicker();
    await user.click(within(rowOf(card, "random")).getByRole("checkbox"));
    expect(within(card).getByText("2 selected")).toBeTruthy();
    await user.type(within(card).getByRole("searchbox", { name: "Filter channels…" }), "sec");
    await waitFor(() =>
      expect(zeke.slackCalls).toContainEqual({
        name: "searchSlackChannels",
        arguments: [adaAccount.id, newId, "sec"],
      }),
    );
    act(() =>
      zeke.pushSlack(
        connected({ tab: channelsTab([row("secret", { isPrivate: true })], { query: "sec" }) }),
      ),
    );
    await waitFor(() => expect(card.querySelector('[data-channel="random"]')).toBeNull());
    expect(within(card).getByText("2 selected")).toBeTruthy();
    expect(
      within(card).getByRole("button", { name: "Sync 2 channels & open workspace" }),
    ).toBeTruthy();
  });

  it("offers Check again while Slack's channels are not read yet", async () => {
    const { zeke, user, card } = await reachPicker({}, connected({ tab: channelsTab([]) }));
    expect(card.textContent).toContain("Zeke has not found any channels in Slack yet.");
    await user.click(within(card).getByRole("button", { name: "Check again" }));
    expect(zeke.slackCalls).toContainEqual({
      name: "searchSlackChannels",
      arguments: [adaAccount.id, newId, ""],
    });
    // Nothing ticked, DM sync on: Open workspace.
    expect(within(card).getByRole("button", { name: "Open workspace" })).toBeTruthy();
  });

  it("links #general to Zeke's #general and the others to new channels, then asks Slack for DMs", async () => {
    const { zeke, user, card } = await reachPicker({
      answerSlack: {
        connectOwnSlack: connected({}, { connecting: "waiting", connectingPurpose: "own" }),
      },
    });
    await user.click(within(rowOf(card, "secret")).getByRole("checkbox"));
    await user.click(
      within(card).getByRole("button", { name: "Sync 2 channels & open workspace" }),
    );
    expect(zeke.slackCalls.filter((call) => call.name === "linkSlackChannel")).toEqual([
      {
        name: "linkSlackChannel",
        arguments: [
          adaAccount.id,
          newId,
          "S-general",
          { kind: "existing", channelId: "c-general" },
        ],
      },
      {
        name: "linkSlackChannel",
        arguments: [adaAccount.id, newId, "S-secret", { kind: "new" }],
      },
    ]);
    // The DM scopes were never asked for: Slack is asked once more.
    expect(zeke.slackCalls).toContainEqual({
      name: "connectOwnSlack",
      arguments: [adaAccount.id, newId, false, true],
    });
    expect(await within(card).findByText("Waiting for browser")).toBeTruthy();
    expect(screen.queryByRole("complementary", { name: "Zeke" })).toBeNull();

    // The finish turned DM sync on: into the workspace.
    act(() => zeke.pushSlack(connected({ dms: "active" })));
    expect(await screen.findByRole("complementary", { name: "Zeke" })).toBeTruthy();
  });

  it("starts DM sync straight away when the scopes are granted already", async () => {
    const { zeke, user, card } = await reachPicker({}, connected({ dms: "has-scopes" }));
    expect(card.textContent).not.toContain("Your browser opens once more");
    await user.click(within(card).getByRole("button", { name: "Sync 1 channel & open workspace" }));
    expect(zeke.slackCalls).toContainEqual({
      name: "startSlackDmSync",
      arguments: [adaAccount.id, newId],
    });
    expect(zeke.slackCalls.some((call) => call.name === "connectOwnSlack")).toBe(false);
    expect(await screen.findByRole("complementary", { name: "Zeke" })).toBeTruthy();
  });

  it("says why DM sync did not start, with Open workspace", async () => {
    const { user, card } = await reachPicker(
      {
        answerSlack: {
          startSlackDmSync: connected(
            { dms: "has-scopes" },
            {
              dmSyncFailure: {
                notice: "Zeke could not reach the server.",
                action: "start",
                canRetry: true,
              },
            },
          ),
        },
      },
      connected({ dms: "has-scopes" }),
    );
    await user.click(within(card).getByRole("button", { name: "Sync 1 channel & open workspace" }));
    expect((await within(card).findByRole("alert")).textContent).toBe(
      "Zeke could not reach the server.",
    );
    await user.click(within(card).getByRole("button", { name: "Open workspace" }));
    expect(await screen.findByRole("complementary", { name: "Zeke" })).toBeTruthy();
  });

  it("links without touching DMs when the switch is off, and needs a channel then", async () => {
    const { zeke, user, card } = await reachPicker();
    await user.click(within(card).getByRole("switch", { name: "Sync active direct messages" }));
    await user.click(within(rowOf(card, "general")).getByRole("checkbox"));
    expect(within(card).getByText("0 selected")).toBeTruthy();
    expect(isDisabled(within(card).getByRole("button", { name: "Open workspace" }))).toBe(true);
    await user.click(within(rowOf(card, "random")).getByRole("checkbox"));
    await user.click(within(card).getByRole("button", { name: "Sync 1 channel & open workspace" }));
    expect(await screen.findByRole("complementary", { name: "Zeke" })).toBeTruthy();
    expect(zeke.slackCalls.filter((call) => call.name === "linkSlackChannel")).toHaveLength(1);
    expect(
      zeke.slackCalls.some(
        (call) => call.name === "connectOwnSlack" || call.name === "startSlackDmSync",
      ),
    ).toBe(false);
  });

  it("offers no DM switch when an admin turned DM sync off", async () => {
    const { card } = await reachPicker({}, connected({ dms: "not-allowed" }));
    expect(within(card).queryByRole("switch")).toBeNull();
  });

  it("says which links failed, keeps them ticked to try again, and Skip still opens the workspace", async () => {
    const { zeke, user, card } = await reachPicker();
    vi.spyOn(window.zeke, "linkSlackChannel").mockImplementation((_a, _w, slackChannelId) =>
      Promise.resolve(
        slackChannelId === "S-random"
          ? connected({
              tab: channelsTab(slackRows, {
                linkFailures: [
                  {
                    slackChannelId: "S-random",
                    channelName: "random",
                    notice: "Zeke could not reach the server.",
                    request: { kind: "link", target: { kind: "new" } },
                    canRetry: true,
                  },
                ],
              }),
            })
          : connected(),
      ),
    );
    await user.click(within(rowOf(card, "random")).getByRole("checkbox"));
    await user.click(
      within(card).getByRole("button", { name: "Sync 2 channels & open workspace" }),
    );
    expect((await within(card).findByRole("alert")).textContent).toBe(
      "Zeke could not link #random. Try again, or skip and link it later in Settings.",
    );
    // #general went through; #random stays ticked for Sync to send again.
    expect(within(card).getByText("1 selected")).toBeTruthy();
    expect(
      within(card).getByRole("button", { name: "Sync 1 channel & open workspace" }),
    ).toBeTruthy();
    expect(zeke.slackCalls.some((call) => call.name === "connectOwnSlack")).toBe(false);

    await user.click(
      within(card).getByRole("button", { name: "Skip — link channels later in Settings" }),
    );
    expect(await screen.findByRole("complementary", { name: "Zeke" })).toBeTruthy();
  });

  it("skips straight into the workspace", async () => {
    const { zeke, user, card } = await reachPicker();
    await user.click(
      within(card).getByRole("button", { name: "Skip — link channels later in Settings" }),
    );
    expect(await screen.findByRole("complementary", { name: "Zeke" })).toBeTruthy();
    expect(zeke.slackCalls.some((call) => call.name === "linkSlackChannel")).toBe(false);
  });

  it("does not auto-select an archived #general", async () => {
    const { card } = await reachPicker(
      {},
      connected({ tab: channelsTab([row("general", { isArchived: true }), row("random")]) }),
    );
    expect(card.querySelector('[data-channel="general"]')).toBeNull();
    expect(within(card).getByText("0 selected")).toBeTruthy();
  });

  it("keeps #general selected for retry when slackLinkChoices fails instead of creating a second general", async () => {
    const { zeke, user, card } = await reachPicker({
      channels: emptyChannels,
    });
    vi.spyOn(window.zeke, "slackLinkChoices").mockResolvedValueOnce({
      kind: "failed",
      notice: "Server unavailable.",
      canRetry: true,
    });
    await user.click(within(card).getByRole("button", { name: "Sync 1 channel & open workspace" }));
    expect((await within(card).findByRole("alert")).textContent).toContain("#general");
    expect(within(card).getByText("1 selected")).toBeTruthy();
    expect(zeke.slackCalls.some((call) => call.name === "linkSlackChannel")).toBe(false);
  });

  it("shows errors while waiting for the DM browser connection", async () => {
    const problem = "That code has expired or was already used.";
    const { zeke, user, card } = await reachPicker({
      answerSlack: {
        linkSlackChannel: connected(),
        connectOwnSlack: {
          ...connected({}, { connecting: "waiting", connectingPurpose: "own" }),
          notice: problem,
        },
      },
    });
    await user.click(within(card).getByRole("button", { name: "Sync 1 channel & open workspace" }));
    expect(await within(card).findByText("Waiting for browser")).toBeTruthy();
    expect(within(card).getByRole("alert").textContent).toBe(problem);
    expect(zeke.slackCalls.some((call) => call.name === "connectOwnSlack")).toBe(true);
  });

  it("cancels Slack connect when Skip is clicked while connecting is opening", async () => {
    const opening = slackView({ connecting: "opening" });
    const { zeke, user } = startFirstWorkspace({
      slack: opening,
      answerSlack: { cancelSlackConnect: slackView() },
      channels: zekeChannels("c-general"),
    });
    const card = await createBabbage(user);
    await user.click(within(card).getByRole("button", { name: "Skip for now — go to #general" }));
    expect(await screen.findByRole("complementary", { name: "Zeke" })).toBeTruthy();
    expect(zeke.slackCalls).toContainEqual({ name: "cancelSlackConnect", arguments: [] });
  });

  it("ignores a late createWorkspace reply after Back was clicked", async () => {
    const createReply = Promise.withResolvers<WorkspacesViewEncoded>();
    const zeke = stubZeke({
      view: emptyView,
    });
    window.zeke.createWorkspace = () => createReply.promise;
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { name: "Sign in to Zeke" });
    act(() => zeke.push({ ...emptyView, signIn: "waiting" }));
    act(() => {
      zeke.push(oneAccount);
      zeke.pushWorkspaces(adaIn(engine, { id: "w-notes", name: "notes", role: "member" }));
    });

    await user.click(await screen.findByRole("button", { name: "Create a workspace" }));
    await user.type(screen.getByRole("textbox", { name: "Workspace name" }), "Babbage");
    await user.click(screen.getByRole("button", { name: "Create workspace" }));
    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByRole("region", { name: "Choose where to start" })).toBeTruthy();

    await act(async () => createReply.resolve(created()));
    expect(
      screen.queryByRole("heading", { name: "Bring your Slack channels into Zeke" }),
    ).toBeNull();
    expect(await screen.findByRole("complementary", { name: "Zeke" })).toBeTruthy();
  });
});

describe("nextWorkspaceSetup", () => {
  const slackStep: WorkspaceSetup = {
    stage: "slack",
    accountId: adaAccount.id,
    workspaceId: newId,
  };
  const grace = { ...graceAccount, status: "signed-in" } as const;

  it("keeps a setup while its workspace is selected or the views still load", () => {
    expect(nextWorkspaceSetup(slackStep, oneAccount, created(), false)).toBe(slackStep);
    expect(nextWorkspaceSetup(slackStep, undefined, undefined, false)).toBe(slackStep);
    expect(nextWorkspaceSetup(slackStep, oneAccount, undefined, false)).toBe(slackStep);
    expect(
      nextWorkspaceSetup(
        slackStep,
        oneAccount,
        {
          ...created(),
          accounts: [{ accountId: adaAccount.id, status: "loading", workspaces: [] }],
        },
        false,
      ),
    ).toBe(slackStep);
  });

  it("ends when Settings opens, an invite finishes joining, the account signs out or switches, or the workspace goes", () => {
    expect(nextWorkspaceSetup(slackStep, oneAccount, created(), true)).toBeNull();
    expect(
      nextWorkspaceSetup(slackStep, oneAccount, created(), false, {
        status: "joined",
        workspaceName: "Babbage",
        role: "member",
        alreadyMember: false,
      }),
    ).toBeNull();
    expect(nextWorkspaceSetup(slackStep, emptyView, emptyWorkspaces, false)).toBeNull();
    expect(
      nextWorkspaceSetup(
        slackStep,
        { ...emptyView, accounts: [adaAccount, grace] },
        { ...emptyWorkspaces, activeAccountId: grace.id },
        false,
      ),
    ).toBeNull();
    expect(nextWorkspaceSetup(slackStep, oneAccount, adaIn(engine), false)).toBeNull();
    expect(
      nextWorkspaceSetup(slackStep, oneAccount, { ...adaIn(engine), selected: null }, false),
    ).toBeNull();
  });

  it("keeps naming while the same account can create, and ends if the active account switches", () => {
    const naming: WorkspaceSetup = {
      stage: "name",
      origin: "launcher",
      accountId: adaAccount.id,
      attempt: 1,
    };
    expect(nextWorkspaceSetup(naming, oneAccount, adaIn(engine), false)).toBe(naming);
    expect(nextWorkspaceSetup(naming, emptyView, emptyWorkspaces, false)).toBeNull();
    expect(
      nextWorkspaceSetup(
        naming,
        { ...emptyView, accounts: [adaAccount, grace] },
        { ...emptyWorkspaces, activeAccountId: grace.id },
        false,
      ),
    ).toBeNull();
  });
});
