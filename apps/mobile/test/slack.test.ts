import { appLinkScheme, type MobileBuild } from "@zeke/shared/desktopSignIn";
import { desktopSlackLink } from "@zeke/shared/desktopSlackLinks";
import { describe, expect, it } from "vitest";
import type { BrowserResult } from "../src/lib/signIn.ts";
import {
  botPostsLine,
  channelAccessibilityName,
  checkSlackCallback,
  dmSyncLine,
  dmSyncModeOf,
  historyDetail,
  historyTitle,
  ownAccountLine,
  sharedInviteLine,
  slackAbilitiesOf,
  slackAttemptLifetimeMs,
  slackCallbackSentences,
  slackChannelRowAccessibility,
  slackChannelRowLine,
  slackRedirectUrl,
  workspaceStatusLine,
} from "../src/lib/slackModel.ts";
import type { SlackChannel, SlackConnection, WorkspaceRole } from "../src/lib/wire.ts";
import { busyProblem, notAllowedProblem } from "../src/state/managementServices.ts";
import { createSlackController } from "../src/state/slackController.ts";
import { adaInAcme } from "./chatServer.ts";
import { acmeWorkspace, ada, designWorkspace, settle } from "./fakes.ts";
import { adaInDesign, managementSetup } from "./managementFakes.ts";

// ---------------------------------------------------------------------------
// Samples.

const start = Date.parse("2026-12-10T12:00:00.000Z");
const attemptId = "7b4a2c1e-9d3f-4e5a-8b6c-1d2e3f4a5b6c";
const otherAttemptId = "8c5b3d2f-0e4a-4f6b-9c7d-2e3f4a5b6c7d";
const finishCode = "Zk3_q-9VhQm2Lw8xYtRb4NcPa7EuDs1FgHjKoIp6Ue0";
const zekeChannelId = "4e9f0a1b-2c3d-4e4f-9a5b-8c9d0e1f2a3b";
const authorizeUrl = "https://slack.com/oauth/v2/authorize?client_id=1&state=s";

const acmeSlack: NonNullable<SlackConnection["workspace"]> = {
  teamName: "Acme",
  status: "connected",
  connectedByName: "Ada",
  connectedAt: "2026-11-01T09:00:00.000Z",
  disconnectedBy: null,
  dmSync: { allowed: true },
};

const connected: SlackConnection = {
  _tag: "SlackConnection",
  available: true,
  workspace: acmeSlack,
  account: null,
  people: { readAt: "2026-12-01T00:00:00.000Z", count: 12, ownPersonFound: false },
  channels: { count: 2 },
  dmSync: {
    state: "off",
    revokedReason: null,
    hasScopes: false,
    discovering: false,
    totalConversations: 0,
    syncedConversations: 0,
    removingConversations: 0,
  },
};

const withAccount = (change: Partial<SlackConnection> = {}): SlackConnection => ({
  ...connected,
  account: { status: "connected", revokedReason: null, connectedAt: "2026-12-10T12:00:00.000Z" },
  ...change,
});

const dmSync = (change: Partial<NonNullable<SlackConnection["dmSync"]>>) => ({
  state: "off" as const,
  revokedReason: null,
  hasScopes: true,
  discovering: false,
  totalConversations: 0,
  syncedConversations: 0,
  removingConversations: 0,
  ...change,
});

const linkedRow: SlackChannel = {
  id: "row-1",
  name: "general",
  isPrivate: false,
  isShared: true,
  isArchived: false,
  memberCount: 14,
  link: {
    id: "link-1",
    channel: { id: zekeChannelId, name: "general", visibility: "public" },
    attention: null,
  },
  unlinkedReason: null,
};

const unlinkedRow: SlackChannel = {
  id: "row-2",
  name: "plans",
  isPrivate: true,
  isShared: false,
  isArchived: false,
  memberCount: null,
  link: null,
  unlinkedReason: null,
};

const page = (channels: ReadonlyArray<SlackChannel>, nextCursor: string | null = null) => ({
  _tag: "SlackChannelsPage",
  channels,
  nextCursor,
});

const started = (id = attemptId) => ({ _tag: "SlackConnectStarted", authorizeUrl, attemptId: id });

const finished = (connection: SlackConnection, workspaceId: string = acmeWorkspace.id) => ({
  _tag: "SlackConnectFinished",
  workspaceId,
  connection,
});

const returnedLink = (id = attemptId, build: "mobile" | "mobile-development" = "mobile") =>
  desktopSlackLink(appLinkScheme[build], finishCode, id);

// ---------------------------------------------------------------------------
// The model.

describe("Zeke Sync model", () => {
  it("lets everyone connect their own Slack, everyone but guests see channels, and owners and admins manage", () => {
    const by = (role: WorkspaceRole | null) => slackAbilitiesOf(role, connected);
    expect(by("guest")).toEqual({
      connected: true,
      connectOwn: true,
      seeChannels: false,
      manage: false,
    });
    expect(by("member")).toEqual({
      connected: true,
      connectOwn: true,
      seeChannels: true,
      manage: false,
    });
    expect(by("admin").manage).toBe(true);
    expect(by("owner").manage).toBe(true);
    expect(by(null).connectOwn).toBe(false);
    const disconnected: SlackConnection = {
      ...connected,
      workspace: { ...acmeSlack, status: "disconnected", disconnectedBy: "slack" },
    };
    expect(slackAbilitiesOf("owner", disconnected)).toEqual({
      connected: false,
      connectOwn: false,
      seeChannels: false,
      manage: false,
    });
    expect(slackAbilitiesOf("owner", { ...connected, available: false }).connected).toBe(false);
    expect(slackAbilitiesOf("owner", null).connected).toBe(false);
  });

  it("says where the workspace and the person's own account stand", () => {
    expect(workspaceStatusLine(connected)).toBe("Connected to Acme by Ada.");
    expect(workspaceStatusLine({ ...connected, available: false })).toBe(
      "Slack is not set up on this server.",
    );
    expect(workspaceStatusLine({ ...connected, workspace: null })).toContain("Not connected");
    expect(ownAccountLine(connected)).toContain("connect to write in them");
    expect(
      ownAccountLine({
        ...connected,
        workspace: { ...acmeSlack, bot: { state: "ready" } },
      }),
    ).toContain("post as Zeke Sync under your name");
    expect(ownAccountLine(withAccount())).toContain("posted to Slack as you");
    expect(
      ownAccountLine(
        withAccount({
          account: {
            status: "revoked",
            revokedReason: "unreadable",
            connectedAt: "2026-12-10T12:00:00.000Z",
          },
        }),
      ),
    ).toBe("Zeke can no longer read this connection. Connect again.");
  });

  it("returns Slack's page to this build's own scheme", () => {
    expect(slackRedirectUrl("installed")).toBe("zeke-mobile://slack");
    expect(slackRedirectUrl("development")).toBe("zeke-mobile-dev://slack");
  });

  it("sends a code only for an attempt started here, in time, with its account and workspace on screen", () => {
    const attempt = {
      attemptId,
      accountId: ada.id,
      workspaceId: acmeWorkspace.id,
      startedAt: start,
      dms: false,
    };
    const binding = { accountId: ada.id, workspaceId: acmeWorkspace.id };
    expect(checkSlackCallback({ attempt, binding, now: start + 1000 })).toEqual({
      ok: true,
      attempt,
    });
    expect(checkSlackCallback({ attempt: undefined, binding, now: start })).toEqual({
      ok: false,
      reason: "unknown",
    });
    expect(
      checkSlackCallback({ attempt, binding, now: start + slackAttemptLifetimeMs + 1 }),
    ).toEqual({ ok: false, reason: "expired" });
    expect(checkSlackCallback({ attempt, binding, now: start - 1 })).toEqual({
      ok: false,
      reason: "expired",
    });
    for (const other of [
      { accountId: ada.id, workspaceId: designWorkspace.id },
      { accountId: "bramUser02", workspaceId: acmeWorkspace.id },
      null,
    ]) {
      expect(checkSlackCallback({ attempt, binding: other, now: start })).toEqual({
        ok: false,
        reason: "other-place",
      });
    }
  });

  it("works out the person's own DM sync in one order, never for anyone else", () => {
    expect(dmSyncModeOf(null, false)).toEqual({ kind: "hidden" });
    // A server before DM sync leaves both out.
    const { dmSync: _policy, ...beforeDmSync } = acmeSlack;
    const { dmSync: _own, ...olderConnection } = connected;
    expect(dmSyncModeOf({ ...olderConnection, workspace: beforeDmSync }, false)).toEqual({
      kind: "hidden",
    });
    expect(
      dmSyncModeOf(withAccount({ workspace: { ...acmeSlack, dmSync: { allowed: false } } }), false),
    ).toEqual({ kind: "admin-disabled" });
    expect(dmSyncModeOf(connected, false)).toEqual({ kind: "account-not-connected" });
    expect(dmSyncModeOf(withAccount({ dmSync: dmSync({ hasScopes: false }) }), false)).toEqual({
      kind: "off",
    });
    expect(dmSyncModeOf(withAccount({ dmSync: dmSync({ hasScopes: false }) }), true)).toEqual({
      kind: "permission-prompt",
    });
    expect(
      dmSyncModeOf(
        withAccount({
          dmSync: dmSync({ state: "active", totalConversations: 3, syncedConversations: 3 }),
        }),
        false,
      ),
    ).toEqual({ kind: "active", totalConversations: 3 });
    const filling = dmSyncModeOf(
      withAccount({
        dmSync: dmSync({ state: "active", totalConversations: 4, syncedConversations: 1 }),
      }),
      false,
    );
    expect(filling).toMatchObject({ kind: "backfilling", percent: 25 });
    expect(
      dmSyncModeOf(
        withAccount({ dmSync: dmSync({ state: "removing", removingConversations: 2 }) }),
        false,
      ),
    ).toEqual({ kind: "removing", removingConversations: 2 });
    expect(
      dmSyncModeOf(
        withAccount({ dmSync: dmSync({ state: "revoked", revokedReason: "account" }) }),
        false,
      ),
    ).toEqual({ kind: "revoked-account" });
    expect(
      dmSyncModeOf(
        withAccount({ dmSync: dmSync({ state: "revoked", revokedReason: "permission" }) }),
        false,
      ),
    ).toEqual({ kind: "revoked-permission" });
    expect(dmSyncLine({ kind: "admin-disabled" }, "Acme")).toBe("Turned off for Acme by an admin.");
    expect(dmSyncLine({ kind: "active", totalConversations: 1 }, "Acme")).toContain(
      "1 conversation from Slack",
    );
  });

  it("explains a channel's history copy, bot posts and Slack Connect invite", () => {
    expect(historyTitle({ state: "copying", percent: 62, since: null })).toBe(
      "Copying history · 62%",
    );
    expect(historyTitle({ state: "copying", percent: 62, since: null, waiting: "starting" })).toBe(
      "Copying history · 62%",
    );
    const paused = { state: "copying", percent: 40, since: null, waiting: "no-reader" } as const;
    expect(historyTitle(paused)).toBe("History paused · 40%");
    expect(historyDetail(paused)).toContain("nobody connected can read this channel");
    expect(historyTitle({ state: "done", percent: 100, since: null })).toBe("History copied");
    expect(historyDetail({ state: "done", percent: 100, since: null })).toBeNull();
    const stopped = { state: "failed", percent: 10, since: null, failure: "now-private" } as const;
    expect(historyTitle(stopped)).toBe("History stopped copying");
    expect(historyDetail(stopped)).toBe("This channel became private in Slack.");
    expect(historyDetail({ state: "failed", percent: 10, since: null })).toContain("new channel");

    const invite = {
      recipientEmail: "lin@globex.example",
      createdAt: "2026-12-01T00:00:00.000Z",
      resolvedAt: null,
    };
    expect(sharedInviteLine({ ...invite, status: "pending" })).toContain(
      "Waiting for lin@globex.example",
    );
    expect(sharedInviteLine({ ...invite, status: "declined" })).toContain("declined");
    expect(sharedInviteLine({ ...invite, status: "accepted" })).toBeNull();
    expect(sharedInviteLine(null)).toBeNull();

    const ready: SlackConnection = {
      ...connected,
      workspace: { ...acmeSlack, bot: { state: "ready" } },
    };
    const link = { channelName: "general", botPosts: true };
    expect(botPostsLine(link, ready)).toContain("posted by Zeke Sync under your name");
    expect(botPostsLine(link, { ...ready, account: withAccount().account })).toContain(
      "for people who haven't connected",
    );
    expect(botPostsLine({ channelName: "general" }, ready)).toBeNull();
    expect(botPostsLine(link, connected)).toBeNull();
  });

  it("names Slack and shared channels for VoiceOver", () => {
    expect(
      channelAccessibilityName({
        name: "general",
        visibility: "public",
        slack: { channelName: "general", shared: true },
      }),
    ).toBe("#general, synced with Slack, shared with another company");
    expect(
      channelAccessibilityName({
        name: "plans",
        visibility: "private",
        slack: { channelName: "plans", synced: false },
      }),
    ).toBe("plans, private, linked to Slack, not syncing");
    expect(channelAccessibilityName({ name: "random", visibility: "public", slack: null })).toBe(
      "#random",
    );
    expect(slackChannelRowAccessibility(linkedRow)).toBe(
      "#general, Slack channel, shared with another company, Linked to #general",
    );
    expect(slackChannelRowLine(unlinkedRow)).toBe("Not linked");
    expect(
      slackChannelRowLine({
        ...linkedRow,
        link: { id: "link-1", channel: null, attention: "archived" },
      }),
    ).toContain("Linked to a private channel you're not in · It is archived in Slack");
    expect(slackChannelRowLine({ ...unlinkedRow, unlinkedReason: "now-private" })).toContain(
      "became private",
    );
  });
});

// ---------------------------------------------------------------------------
// The controller.

/** A browser the person closed without approving. */
const closedBrowser = (): Promise<BrowserResult> => Promise.resolve({ type: "closed" });

const slackSetup = (
  options: {
    readonly role?: WorkspaceRole | null;
    readonly build?: MobileBuild;
    readonly connection?: SlackConnection;
    readonly open?: boolean;
  } = {},
) => {
  const setup = managementSetup({ role: options.role === undefined ? "owner" : options.role });
  let clock = start;
  const sessions: Array<{ readonly url: string; readonly redirectUrl: string }> = [];
  let browser = closedBrowser;
  const build = options.build ?? "installed";
  const slack = createSlackController({
    ...setup.services,
    now: () => clock,
    build,
    scheme: build === "development" ? "zeke-mobile-dev" : "zeke-mobile",
    openAuthSession: (url, redirectUrl) => {
      sessions.push({ url, redirectUrl });
      return browser();
    },
  });
  setup.answer(`GET ${setup.path("/slack")}`, options.connection ?? connected);
  setup.answer(`GET ${setup.path("/slack/channels")}`, page([linkedRow, unlinkedRow]));
  setup.hub.bind(adaInAcme);
  slack.start();
  const close = options.open === false ? () => undefined : slack.open();
  return {
    ...setup,
    slack,
    sessions,
    close,
    setBrowser: (next: () => Promise<BrowserResult>) => {
      browser = next;
    },
    advance: (ms: number) => {
      clock += ms;
    },
    bodyOf: (key: string) => {
      const request = setup.requests.find(
        (item) => `${item.method} ${item.url.slice("https://work.zeke.so".length)}` === key,
      );
      return request?.body === undefined ? undefined : (JSON.parse(request.body) as unknown);
    },
  };
};

describe("Zeke Sync controller", () => {
  it("loads nothing until a screen shows it, then the connection and the channels", async () => {
    const setup = slackSetup({ open: false });
    await settle();
    expect(setup.requests).toHaveLength(0);
    expect(setup.slack.getSnapshot().status).toBe("idle");
    setup.slack.open();
    await settle();
    expect(setup.slack.getSnapshot()).toMatchObject({ status: "ready", connection: connected });
    expect(setup.slack.getSnapshot().channels).toMatchObject({
      status: "ready",
      rows: [linkedRow, unlinkedRow],
    });
    expect(setup.asked()).toEqual([
      `GET ${setup.path("/slack")}`,
      `GET ${setup.path("/slack/channels")}`,
    ]);
  });

  it("never loads the Slack channels for a guest, and refuses them the admin's writes", async () => {
    const setup = slackSetup({ role: "guest" });
    await settle();
    expect(setup.slack.getSnapshot().status).toBe("ready");
    expect(setup.slack.getSnapshot().channels.status).toBe("idle");
    expect(setup.asked()).toEqual([`GET ${setup.path("/slack")}`]);
    expect(await setup.slack.link("row-2", { kind: "new" })).toEqual({
      ok: false,
      problem: notAllowedProblem,
    });
    expect(await setup.slack.refreshFromSlack()).toEqual({ ok: false, problem: notAllowedProblem });
    expect(await setup.slack.unlinkChannel(zekeChannelId, "general")).toEqual({
      ok: false,
      problem: notAllowedProblem,
    });
  });

  it("connects the person's own Slack in the browser and finishes with the code it hands back", async () => {
    const setup = slackSetup();
    await settle();
    setup.answer(`POST ${setup.path("/slack/connect")}`, started());
    setup.answer("POST /api/slack/connect/finish", finished(withAccount()));
    setup.setBrowser(() => Promise.resolve({ type: "returned", url: returnedLink() }));
    expect(await setup.slack.connectOwn()).toEqual({ ok: true, value: null });
    expect(setup.sessions).toEqual([{ url: authorizeUrl, redirectUrl: "zeke-mobile://slack" }]);
    expect(setup.bodyOf(`POST ${setup.path("/slack/connect")}`)).toEqual({
      purpose: "own",
      desktopBuild: "mobile",
    });
    expect(setup.bodyOf("POST /api/slack/connect/finish")).toEqual({ code: finishCode });
    expect(setup.slack.getSnapshot()).toMatchObject({
      connecting: "idle",
      notice: null,
      connection: withAccount(),
    });
  });

  it("names the development build, so Slack's page opens it and never the installed app", async () => {
    const setup = slackSetup({ build: "development" });
    await settle();
    setup.answer(`POST ${setup.path("/slack/connect")}`, started());
    setup.answer("POST /api/slack/connect/finish", finished(withAccount()));
    setup.setBrowser(() =>
      Promise.resolve({ type: "returned", url: returnedLink(attemptId, "mobile-development") }),
    );
    await setup.slack.connectOwn();
    expect(setup.sessions[0]?.redirectUrl).toBe("zeke-mobile-dev://slack");
    expect(setup.bodyOf(`POST ${setup.path("/slack/connect")}`)).toEqual({
      purpose: "own",
      desktopBuild: "mobile-development",
    });
    expect(setup.slack.getSnapshot().connection).toEqual(withAccount());
  });

  it("stops quietly when the browser closes, and finishes once if the link arrives later", async () => {
    const setup = slackSetup();
    await settle();
    setup.answer(`POST ${setup.path("/slack/connect")}`, started());
    setup.answer("POST /api/slack/connect/finish", finished(withAccount()));
    await setup.slack.connectOwn();
    expect(setup.slack.getSnapshot()).toMatchObject({ connecting: "idle", notice: null });
    expect(setup.asked()).not.toContain("POST /api/slack/connect/finish");
    await setup.slack.receiveLink({ code: finishCode, attemptId });
    expect(setup.slack.getSnapshot().connection).toEqual(withAccount());
    // The same link again is quiet, and sends nothing.
    await setup.slack.receiveLink({ code: finishCode, attemptId });
    expect(setup.asked().filter((key) => key === "POST /api/slack/connect/finish")).toHaveLength(1);
    expect(setup.slack.getSnapshot().notice).toBeNull();
  });

  it("refuses a callback that would land on another workspace or account, without sending its code", async () => {
    const setup = slackSetup();
    await settle();
    setup.answer(`POST ${setup.path("/slack/connect")}`, started());
    await setup.slack.connectOwn();
    setup.hub.bind(adaInDesign);
    await settle();
    await setup.slack.receiveLink({ code: finishCode, attemptId });
    expect(setup.asked()).not.toContain("POST /api/slack/connect/finish");
    expect(setup.slack.getSnapshot().notice).toBe(slackCallbackSentences["other-place"]);
    // Back in Acme, the refused attempt stays refused.
    setup.hub.bind(adaInAcme);
    await settle();
    await setup.slack.receiveLink({ code: finishCode, attemptId });
    expect(setup.asked()).not.toContain("POST /api/slack/connect/finish");
  });

  it("refuses a code for an attempt it never started, or one that took too long", async () => {
    const setup = slackSetup();
    await settle();
    await setup.slack.receiveLink({ code: finishCode, attemptId: otherAttemptId });
    expect(setup.slack.getSnapshot().notice).toBe(slackCallbackSentences.unknown);
    await setup.slack.receiveLink({ code: finishCode, attemptId: undefined });
    expect(setup.slack.getSnapshot().notice).toBe(slackCallbackSentences.unknown);
    setup.answer(`POST ${setup.path("/slack/connect")}`, started());
    await setup.slack.connectOwn();
    setup.advance(slackAttemptLifetimeMs + 1);
    await setup.slack.receiveLink({ code: finishCode, attemptId });
    expect(setup.slack.getSnapshot().notice).toBe(slackCallbackSentences.expired);
    expect(setup.asked()).not.toContain("POST /api/slack/connect/finish");
  });

  it("lets the Connect button go when Slack hands back an address it cannot read", async () => {
    const setup = slackSetup();
    await settle();
    setup.answer(`POST ${setup.path("/slack/connect")}`, started());
    setup.setBrowser(() => Promise.resolve({ type: "returned", url: "zeke-mobile://slack#x=1" }));
    const result = await setup.slack.connectOwn();
    expect(result.ok).toBe(false);
    expect(setup.slack.getSnapshot()).toMatchObject({
      connecting: "idle",
      notice: "Zeke couldn't read Slack's answer. Connect again.",
    });
    expect(setup.asked()).not.toContain("POST /api/slack/connect/finish");
  });

  it("never shows a connection the server says belongs to another workspace", async () => {
    const setup = slackSetup();
    await settle();
    setup.answer(`POST ${setup.path("/slack/connect")}`, started());
    setup.answer("POST /api/slack/connect/finish", finished(withAccount(), designWorkspace.id));
    setup.setBrowser(() => Promise.resolve({ type: "returned", url: returnedLink() }));
    await setup.slack.connectOwn();
    await settle();
    expect(setup.slack.getSnapshot().connection).toEqual(connected);
  });

  it("says why a finish was refused, and why a start was", async () => {
    const setup = slackSetup();
    await settle();
    setup.answer(
      `POST ${setup.path("/slack/connect")}`,
      { _tag: "SlackTooManyAttempts", message: "x" },
      409,
    );
    const refused = await setup.slack.connectOwn();
    expect(refused.ok).toBe(false);
    expect(setup.slack.getSnapshot()).toMatchObject({ connecting: "idle" });
    expect(setup.slack.getSnapshot().notice).toContain("waiting to finish");
    expect(setup.sessions).toHaveLength(0);

    setup.answer(`POST ${setup.path("/slack/connect")}`, started());
    setup.answer(
      "POST /api/slack/connect/finish",
      { _tag: "SlackConnectNotFound", message: "x" },
      404,
    );
    setup.setBrowser(() => Promise.resolve({ type: "returned", url: returnedLink() }));
    await setup.slack.connectOwn();
    expect(setup.slack.getSnapshot().notice).toBe(
      "That Slack connection expired or was already used. Connect again.",
    );
    expect(setup.slack.getSnapshot().connection).toEqual(connected);
  });

  it("won't connect before the workspace is connected to Slack", async () => {
    const setup = slackSetup({ connection: { ...connected, workspace: null } });
    await settle();
    const result = await setup.slack.connectOwn();
    expect(result.ok).toBe(false);
    expect(setup.asked()).not.toContain(`POST ${setup.path("/slack/connect")}`);
  });

  it("disconnects the person's own account, removing their DM copies only when asked", async () => {
    const setup = slackSetup({ connection: withAccount() });
    await settle();
    setup.answer(`POST ${setup.path("/slack/account/disconnect")}`, connected);
    expect((await setup.slack.disconnectOwn(true)).ok).toBe(true);
    expect(setup.bodyOf(`POST ${setup.path("/slack/account/disconnect")}`)).toEqual({
      removeCopies: true,
    });
    expect(setup.slack.getSnapshot().connection).toEqual(connected);
  });

  it("turns the person's own DM sync on and off, asking Slack for the DM scopes when missing", async () => {
    const withScopes = withAccount({ dmSync: dmSync({ hasScopes: true }) });
    const setup = slackSetup({ connection: withScopes });
    await settle();
    const active = withAccount({ dmSync: dmSync({ state: "active", discovering: true }) });
    setup.answer(`POST ${setup.path("/slack/dms/start")}`, active);
    expect((await setup.slack.startDmSync()).ok).toBe(true);
    expect(setup.slack.getSnapshot().connection).toEqual(active);
    setup.answer(`POST ${setup.path("/slack/dms/stop")}`, withScopes);
    expect((await setup.slack.stopDmSync(false)).ok).toBe(true);
    expect(setup.bodyOf(`POST ${setup.path("/slack/dms/stop")}`)).toEqual({ removeCopies: false });
    expect(setup.slack.getSnapshot().connection).toEqual(withScopes);

    const dmId = "77777777-7777-4777-8777-777777777777";
    setup.answer(`POST ${setup.path(`/slack/dms/${dmId}/stop`)}`, {
      _tag: "SlackDmLinkUpdated",
      changed: true,
    });
    expect(await setup.slack.stopChannelDmSync(dmId)).toEqual({
      ok: true,
      value: { _tag: "SlackDmLinkUpdated", changed: true },
    });
    setup.answer(`POST ${setup.path(`/slack/dms/${dmId}/resume`)}`, {
      _tag: "SlackDmLinkUpdated",
      changed: true,
    });
    expect(await setup.slack.resumeChannelDmSync(dmId)).toEqual({
      ok: true,
      value: { _tag: "SlackDmLinkUpdated", changed: true },
    });

    // Per-DM failure maps SlackAccountNeeded cleanly and never pollutes global Slack settings notice.
    setup.answer(
      `POST ${setup.path(`/slack/dms/${dmId}/resume`)}`,
      { _tag: "SlackAccountNeeded", postedAsYou: false },
      403,
    );
    const failedResume = await setup.slack.resumeChannelDmSync(dmId);
    expect(failedResume).toEqual({
      ok: false,
      problem: "Connect your Slack account first.",
    });
    expect(setup.slack.getSnapshot().notice).toBeNull();

    const noScopes = slackSetup({
      connection: withAccount({ dmSync: dmSync({ hasScopes: false }) }),
    });
    await settle();
    noScopes.answer(`POST ${noScopes.path("/slack/connect")}`, started());
    await noScopes.slack.startDmSync();
    expect(noScopes.bodyOf(`POST ${noScopes.path("/slack/connect")}`)).toEqual({
      purpose: "own",
      desktopBuild: "mobile",
      dms: true,
    });
    expect(noScopes.asked()).not.toContain(`POST ${noScopes.path("/slack/dms/start")}`);
    expect(noScopes.slack.getSnapshot().needsDmPermission).toBe(true);
  });

  it("leaves the DM permission prompt alone when connecting is refused before Slack opens", async () => {
    const setup = slackSetup({
      connection: withAccount({ dmSync: dmSync({ hasScopes: false }) }),
      role: "admin",
    });
    await settle();
    setup.hold(`POST ${setup.path("/slack/refresh")}`);
    setup.answer(`POST ${setup.path("/slack/refresh")}`, connected);
    const refreshing = setup.slack.refreshFromSlack();
    expect(await setup.slack.startDmSync()).toMatchObject({ ok: false });
    expect(setup.slack.getSnapshot().needsDmPermission).toBe(false);
    expect(setup.sessions).toHaveLength(0);
    setup.release(`POST ${setup.path("/slack/refresh")}`);
    await refreshing;
  });

  it("asks for the DM permission when the server says the scopes are missing, and refuses DM sync an admin turned off", async () => {
    const setup = slackSetup({ connection: withAccount({ dmSync: dmSync({ hasScopes: true }) }) });
    await settle();
    setup.answer(
      `POST ${setup.path("/slack/dms/start")}`,
      { _tag: "SlackDmScopesMissing", message: "x" },
      409,
    );
    expect((await setup.slack.startDmSync()).ok).toBe(false);
    expect(setup.slack.getSnapshot().needsDmPermission).toBe(true);

    const off = slackSetup({
      connection: withAccount({ workspace: { ...acmeSlack, dmSync: { allowed: false } } }),
    });
    await settle();
    expect((await off.slack.startDmSync()).ok).toBe(false);
    expect(off.asked()).not.toContain(`POST ${off.path("/slack/dms/start")}`);
    const signedOut = slackSetup();
    await settle();
    expect(await signedOut.slack.startDmSync()).toEqual({
      ok: false,
      problem: "Connect your Slack account first.",
    });
  });

  it("links and unlinks Slack channels for an owner, with the row the server answers", async () => {
    const setup = slackSetup();
    await settle();
    const nowLinked: SlackChannel = {
      ...unlinkedRow,
      link: {
        id: "link-2",
        channel: { id: zekeChannelId, name: "plans", visibility: "private" },
        attention: null,
      },
    };
    setup.answer(`POST ${setup.path("/slack/links")}`, {
      _tag: "SlackChannelLinked",
      linkId: "link-2",
      channelId: zekeChannelId,
      created: true,
      channel: nowLinked,
    });
    expect((await setup.slack.link("row-2", { kind: "new" })).ok).toBe(true);
    expect(setup.bodyOf(`POST ${setup.path("/slack/links")}`)).toEqual({
      slackChannelId: "row-2",
      target: { kind: "new" },
    });
    expect(setup.slack.getSnapshot().channels.rows).toEqual([linkedRow, nowLinked]);
    expect(setup.hub.events.refreshes).toBe(1);

    setup.answer(`DELETE ${setup.path("/slack/links/link-1")}`, {
      _tag: "SlackChannelUnlinked",
      channelId: zekeChannelId,
      channel: { ...linkedRow, link: null },
    });
    expect((await setup.slack.unlink("row-1", "link-1")).ok).toBe(true);
    expect(setup.slack.getSnapshot().channels.rows[0]?.link).toBeNull();
    expect(setup.hub.events.refreshes).toBe(2);
  });

  it("offers the channels a Slack channel may link to, for owners and admins", async () => {
    const setup = slackSetup();
    await settle();
    setup.answer(`GET ${setup.path("/slack/link-choices?slackChannelId=row-2")}`, {
      _tag: "SlackLinkChoices",
      channels: [{ id: zekeChannelId, name: "plans", visibility: "private", memberCount: 3 }],
    });
    expect(await setup.slack.linkChoices("row-2")).toEqual({
      ok: true,
      value: [{ id: zekeChannelId, name: "plans", visibility: "private", memberCount: 3 }],
    });
    const member = slackSetup({ role: "member" });
    await settle();
    expect(await member.slack.linkChoices("row-2")).toEqual({
      ok: false,
      problem: notAllowedProblem,
    });
  });

  it("lets an owner stop syncing a channel even while the workspace Slack connection is disconnected", async () => {
    const setup = slackSetup({
      role: "owner",
      open: false,
      connection: {
        ...connected,
        workspace:
          connected.workspace === null ? null : { ...connected.workspace, status: "disconnected" },
      },
    });
    const close = setup.slack.open({ channels: false });
    await settle();
    setup.answer(`GET ${setup.path("/slack/channels?query=general")}`, page([linkedRow]));
    setup.answer(`DELETE ${setup.path("/slack/links/link-1")}`, {
      _tag: "SlackChannelUnlinked",
      channelId: zekeChannelId,
    });
    expect((await setup.slack.unlinkChannel(zekeChannelId, "general")).ok).toBe(true);
    close();
  });

  it("stops syncing a channel from its details by finding its link, page by page", async () => {
    const setup = slackSetup({ open: false });
    const close = setup.slack.open({ channels: false });
    await settle();
    // Channel details needs only the connection, never the Slack channels.
    expect(setup.asked()).toEqual([`GET ${setup.path("/slack")}`]);
    const before = setup.requests.length;
    const general2 = { ...unlinkedRow, id: "row-3", name: "general-2" };
    setup.hold(`GET ${setup.path("/slack/channels?query=general")}`);
    setup.answer(`GET ${setup.path("/slack/channels?query=general")}`, page([general2], "next-1"));
    setup.answer(
      `GET ${setup.path("/slack/channels?query=general&cursor=next-1")}`,
      page([linkedRow]),
    );
    setup.answer(`DELETE ${setup.path("/slack/links/link-1")}`, {
      _tag: "SlackChannelUnlinked",
      channelId: zekeChannelId,
    });
    const stopping = setup.slack.unlinkChannel(zekeChannelId, "general");
    // Busy from the search on, so a second tap starts nothing.
    expect(setup.slack.getSnapshot().busy).toBe("unlink");
    expect(await setup.slack.unlinkChannel(zekeChannelId, "general")).toEqual({
      ok: false,
      problem: busyProblem,
    });
    setup.release(`GET ${setup.path("/slack/channels?query=general")}`);
    expect((await stopping).ok).toBe(true);
    expect(setup.asked().slice(before)).toEqual([
      `GET ${setup.path("/slack/channels?query=general")}`,
      `GET ${setup.path("/slack/channels?query=general&cursor=next-1")}`,
      `DELETE ${setup.path("/slack/links/link-1")}`,
    ]);
    expect(setup.slack.getSnapshot()).toMatchObject({ busy: null, busyRowId: null });
    expect(setup.hub.events.refreshes).toBe(1);

    setup.answer(`GET ${setup.path("/slack/channels?query=general")}`, page([unlinkedRow]));
    expect(await setup.slack.unlinkChannel(zekeChannelId, "general")).toEqual({
      ok: false,
      problem: "Couldn't find this channel's link. Open Zeke Sync to stop syncing it.",
    });
    expect(setup.slack.getSnapshot().busy).toBeNull();
    expect(setup.hub.events.refreshes).toBe(2);

    // The Zeke Sync screen opening beside it loads the channels then.
    setup.slack.open();
    await settle();
    expect(setup.asked()).toContain(`GET ${setup.path("/slack/channels")}`);
    close();
  });

  it("clears old rows/cursor on a new search, blocks loadMore during first-page loads, and restarts a search replaced by a link write", async () => {
    const setup = slackSetup({ open: false });
    setup.answer(`GET ${setup.path("/slack/channels")}`, page([linkedRow], "cursor-1"));
    setup.slack.open();
    await settle();
    expect(setup.slack.getSnapshot().channels).toMatchObject({
      status: "ready",
      rows: [linkedRow],
      nextCursor: "cursor-1",
    });

    // Starting a new search clears old rows/cursor immediately and blocks loadMore.
    setup.hold(`GET ${setup.path("/slack/channels?query=plans")}`);
    setup.answer(`GET ${setup.path("/slack/channels?query=plans")}`, page([unlinkedRow]));
    const searching = setup.slack.searchChannels("plans");
    expect(setup.slack.getSnapshot().channels).toMatchObject({
      status: "loading",
      query: "plans",
      rows: [],
      nextCursor: null,
    });
    await setup.slack.loadMoreChannels();
    expect(setup.asked()).not.toContain(
      `GET ${setup.path("/slack/channels?query=plans&cursor=cursor-1")}`,
    );

    // A link write answering while the search is in flight restarts the search cleanly.
    const nowLinked: SlackChannel = {
      ...unlinkedRow,
      link: {
        id: "link-2",
        channel: { id: zekeChannelId, name: "plans", visibility: "private" },
        attention: null,
      },
    };
    setup.answer(`POST ${setup.path("/slack/links")}`, {
      _tag: "SlackChannelLinked",
      linkId: "link-2",
      channelId: zekeChannelId,
      created: false,
      channel: nowLinked,
    });
    expect((await setup.slack.link("row-2", { kind: "new" })).ok).toBe(true);
    setup.answer(`GET ${setup.path("/slack/channels?query=plans")}`, page([nowLinked]));
    setup.release(`GET ${setup.path("/slack/channels?query=plans")}`);
    await searching;
    await settle();
    expect(setup.slack.getSnapshot().channels).toMatchObject({
      status: "ready",
      query: "plans",
      rows: [nowLinked],
      loadingMore: false,
    });

    // Even during a same-query reload (status stays "ready"), loadMore is blocked until page 1 finishes.
    setup.answer(`GET ${setup.path("/slack/channels?query=plans")}`, page([nowLinked], "cursor-2"));
    await setup.slack.searchChannels("plans");
    setup.hold(`GET ${setup.path("/slack/channels?query=plans")}`);
    const reloading = setup.slack.searchChannels("plans");
    await setup.slack.loadMoreChannels();
    expect(setup.asked()).not.toContain(
      `GET ${setup.path("/slack/channels?query=plans&cursor=cursor-2")}`,
    );
    setup.release(`GET ${setup.path("/slack/channels?query=plans")}`);
    await reloading;
  });

  it("never leaves the Slack channels loading when a link answers mid-load", async () => {
    const setup = slackSetup({ open: false });
    setup.hold(`GET ${setup.path("/slack/channels")}`);
    setup.slack.open();
    await settle();
    expect(setup.slack.getSnapshot().channels.status).toBe("loading");
    const nowLinked: SlackChannel = {
      ...unlinkedRow,
      link: {
        id: "link-2",
        channel: { id: zekeChannelId, name: "plans", visibility: "private" },
        attention: null,
      },
    };
    setup.answer(`POST ${setup.path("/slack/links")}`, {
      _tag: "SlackChannelLinked",
      linkId: "link-2",
      channelId: zekeChannelId,
      created: false,
      channel: nowLinked,
    });
    expect((await setup.slack.link("row-2", { kind: "new" })).ok).toBe(true);
    setup.answer(`GET ${setup.path("/slack/channels")}`, page([linkedRow, nowLinked]));
    setup.release(`GET ${setup.path("/slack/channels")}`);
    await settle();
    expect(setup.slack.getSnapshot().channels).toMatchObject({
      status: "ready",
      loadingMore: false,
      rows: [linkedRow, nowLinked],
    });

    // A page loading on when a link answers stops, rather than staying busy.
    setup.answer(`GET ${setup.path("/slack/channels")}`, page([linkedRow, nowLinked], "next-1"));
    await setup.slack.searchChannels("");
    setup.hold(`GET ${setup.path("/slack/channels?cursor=next-1")}`);
    void setup.slack.loadMoreChannels();
    expect(setup.slack.getSnapshot().channels.loadingMore).toBe(true);
    setup.answer(`DELETE ${setup.path("/slack/links/link-2")}`, {
      _tag: "SlackChannelUnlinked",
      channelId: zekeChannelId,
      channel: unlinkedRow,
    });
    expect((await setup.slack.unlink("row-2", "link-2")).ok).toBe(true);
    expect(setup.slack.getSnapshot().channels).toMatchObject({
      loadingMore: false,
      rows: [linkedRow, unlinkedRow],
    });
    setup.release(`GET ${setup.path("/slack/channels?cursor=next-1")}`);
  });

  it("tells its screens when the session stops", async () => {
    const setup = slackSetup();
    await settle();
    let heard = 0;
    setup.slack.subscribe(() => {
      heard += 1;
    });
    setup.slack.stop();
    expect(heard).toBe(1);
    expect(setup.slack.getSnapshot()).toMatchObject({ status: "idle", connection: null });
  });

  it("reads from Slack again for an admin, and refuses a member", async () => {
    const admin = slackSetup({ role: "admin" });
    await settle();
    const later = { ...connected, channels: { count: 3 } };
    admin.answer(`POST ${admin.path("/slack/refresh")}`, later);
    expect((await admin.slack.refreshFromSlack()).ok).toBe(true);
    expect(admin.slack.getSnapshot().connection).toEqual(later);
    const member = slackSetup({ role: "member" });
    await settle();
    expect(await member.slack.refreshFromSlack()).toEqual({
      ok: false,
      problem: notAllowedProblem,
    });
    expect(member.asked()).not.toContain(`POST ${member.path("/slack/refresh")}`);
  });

  it("never lets a load that started before a write paint over the write's answer", async () => {
    const setup = slackSetup({ connection: withAccount({ dmSync: dmSync({ state: "active" }) }) });
    await settle();
    setup.hold(`GET ${setup.path("/slack")}`);
    void setup.slack.reload();
    const stopped = withAccount({ dmSync: dmSync({}) });
    setup.answer(`POST ${setup.path("/slack/dms/stop")}`, stopped);
    await setup.slack.stopDmSync(false);
    setup.release(`GET ${setup.path("/slack")}`);
    await settle();
    expect(setup.slack.getSnapshot().connection).toEqual(stopped);
  });

  it("drops an answer from before a switch to another workspace", async () => {
    const setup = slackSetup();
    setup.hold(`GET ${setup.path("/slack")}`);
    await settle();
    setup.hub.bind(adaInDesign);
    setup.release(`GET ${setup.path("/slack")}`);
    await settle();
    expect(setup.slack.getSnapshot().connection).toBeNull();
  });

  it("tells the session about a dead token", async () => {
    const setup = slackSetup({ open: false });
    setup.answer(`GET ${setup.path("/slack")}`, {}, 401);
    setup.slack.open();
    await settle();
    expect(setup.ended).toEqual([ada.id]);
    expect(setup.slack.getSnapshot().status).toBe("error");
  });

  it("loads again when the room says Slack changed, while shown", async () => {
    const setup = slackSetup();
    await settle();
    const before = setup.requests.length;
    setup.hub.emit({ _tag: "SlackChanged", linksChanged: true });
    await settle();
    expect(setup.asked().slice(before)).toEqual([
      `GET ${setup.path("/slack")}`,
      `GET ${setup.path("/slack/channels")}`,
    ]);
    setup.close();
    const after = setup.requests.length;
    setup.hub.emit({ _tag: "SlackChanged" });
    await settle();
    expect(setup.requests.length).toBe(after);
  });

  it("searches the Slack channels and pages on with the same search", async () => {
    const setup = slackSetup();
    setup.answer(`GET ${setup.path("/slack/channels")}`, page([linkedRow], "next-1"));
    await settle();
    setup.answer(`GET ${setup.path("/slack/channels?cursor=next-1")}`, page([unlinkedRow]));
    await setup.slack.loadMoreChannels();
    expect(setup.slack.getSnapshot().channels).toMatchObject({
      rows: [linkedRow, unlinkedRow],
      nextCursor: null,
    });
    setup.answer(`GET ${setup.path("/slack/channels?query=pla")}`, page([unlinkedRow]));
    await setup.slack.searchChannels("pla");
    expect(setup.slack.getSnapshot().channels).toMatchObject({ query: "pla", rows: [unlinkedRow] });
  });
});
