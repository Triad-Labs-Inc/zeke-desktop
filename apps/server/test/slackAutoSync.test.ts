import { assert, describe, it } from "@effect/vitest";
import { findChannelAccess, findWorkspaceMember, sendMessage } from "@zeke/db";
import {
  channelRowForTests,
  endSlackChannelsReadPauseForTests,
  hasSlackDepartureForTests,
  makeSlackEventsDueForTests,
  slackAutoSyncStateForTests,
  unappliedSlackDepartureForTests,
} from "@zeke/db/testing";
import {
  Channel,
  ChannelList,
  channelMessagesPath,
  MessageSent,
  SlackChannelLinked,
  workspaceSlackLinksPath,
  ChannelNameTaken,
  InvalidWorkspaceRequest,
  MessagePage,
  messagesByPositionPath,
  type SlackChannel,
  SlackAutoSyncDone,
  SlackAutoSyncKept,
  SlackAutoSyncList,
  SlackAutoSyncNotFound,
  SlackChannelsPage,
  SlackConnectFinished,
  SlackConnectStarted,
  SlackConnection,
  slackEventsPath,
  SlackLinkNotPrivate,
  SlackLinkNotPublic,
  SlackLinkWidensAccess,
  SlackPeoplePage,
  WorkspaceActionNotAllowed,
  workspaceChannelsPath,
  workspaceSlackAutoSyncChannelPath,
  workspaceSlackAutoSyncPath,
  workspaceSlackChannelsPath,
  workspaceSlackConnectPath,
  workspaceSlackPath,
  workspaceSlackPeoplePath,
  workspaceSlackPersonMatchPath,
  workspaceSlackRefreshPath,
} from "@zeke/shared";
import { Effect, Predicate } from "effect";
import type { SlackSetUp } from "../src/Slack.ts";
import {
  type FakeBotApproval,
  fakeBotUserId,
  fakeSlackSetUp,
  signedEventRequest,
  slackEvents,
} from "./fakeSlack.ts";
import {
  callback,
  connectUntilCode,
  connectWorkspace,
  finish,
  pageCode,
  redirectUri,
  slackChangedFor,
  type SlackTeam,
  withSlackTeam,
} from "./slackTestTeam.ts";
import type { TestSession } from "./testBetterAuth.ts";
import { bearer, bodyText, expectJson, jsonRequest, onDatabase, timeout } from "./testRoutes.ts";

/**
 * "Auto-sync new channels" against the local Postgres and the local
 * stand-in for Slack: the switch (on by default, owners and admins), what
 * counts as new (a public channel created after it was on; a channel the
 * connecting person created or joined after then, private ones
 * included; never anything older, nor others' private channels), found
 * by a read or by Slack's `channel_created`, a name taken in Zeke holding
 * a channel for an owner or admin ("Link to it", "Create as a new
 * channel", dismiss), Undo until something is written from Zeke, private
 * channels shown only to who is in them, the Zeke Sync bot, the doubt in
 * the same second, and the logs. Channels and people are invented.
 */

const ids = {
  general: "C0000GEN01",
  hiring: "G0000HIR01",
  launch: "C0000LAU01",
  plans: "G0000PLA01",
  design: "C0000DES01",
  ops: "G0000OPS01",
  linusOwn: "G0000LIN01",
  older: "C0000OLD01",
  quiet: "C0000QUI01",
} as const;

const nowSeconds = () => Math.floor(Date.now() / 1000);

/** The test team's channels before anything is new: an old public one and an old private one of Linus's. */
const addOldChannels = (team: SlackTeam) => {
  const teamId = team.slack.teams.test.id;
  const { ada, linus } = team.slack.people;
  team.slack.addChannel({ id: ids.general, teamId, name: "general", members: [ada.id, linus.id] });
  team.slack.addChannel({
    id: ids.hiring,
    teamId,
    name: "hiring",
    isPrivate: true,
    members: [linus.id],
    creator: linus.id,
  });
};

/** A Slack channel created a moment from now, so after auto-sync started. */
const addNewChannel = (
  team: SlackTeam,
  channel: {
    readonly id: string;
    readonly name: string;
    readonly isPrivate?: boolean;
    readonly members: ReadonlyArray<string>;
    readonly creator: string;
    readonly created?: number;
  },
) =>
  team.slack.addChannel({
    teamId: team.slack.teams.test.id,
    created: nowSeconds() + 2,
    messages: ["1800000000.000100"],
    ...channel,
  });

/** Ada connects the workspace; Linus connects his own account. */
const connectBoth = (team: SlackTeam) =>
  Effect.gen(function* () {
    yield* connectWorkspace(team, team.ada);
    const linus = yield* connectUntilCode(team, team.linus, team.slack.people.linus, undefined, {
      purpose: "own",
    });
    yield* expectJson(yield* finish(team, team.linus, linus.finishCode), 200, SlackConnectFinished);
  });

/** Refresh from Slack as Ada: the reads, then auto-sync, run before the answer. */
const refresh = (team: SlackTeam, fetchSlack = team.fetchSlack) =>
  fetchSlack(
    workspaceSlackRefreshPath(team.workspaceId),
    jsonRequest("POST", team.ada.token, {}),
  ).pipe(Effect.flatMap((response) => expectJson(response, 200, SlackConnection)));

const tab = (team: SlackTeam, session: TestSession) =>
  team
    .fetchSlack(workspaceSlackChannelsPath(team.workspaceId), { headers: bearer(session.token) })
    .pipe(
      Effect.flatMap((response) => expectJson(response, 200, SlackChannelsPage)),
      Effect.map((page) => page.channels),
    );

const rowOf = (rows: ReadonlyArray<SlackChannel>, name: string) =>
  rows.find((row) => row.name === name);

const named = (rows: ReadonlyArray<SlackChannel>, name: string) => {
  const row = rowOf(rows, name);
  assert.isDefined(row, `no row ${name}`);
  return row;
};

const autoSyncList = (team: SlackTeam, session: TestSession) =>
  team
    .fetchSlack(workspaceSlackAutoSyncPath(team.workspaceId), { headers: bearer(session.token) })
    .pipe(Effect.flatMap((response) => expectJson(response, 200, SlackAutoSyncList)));

const act = (team: SlackTeam, session: TestSession, slackChannelId: string, action: unknown) =>
  team.fetchSlack(
    workspaceSlackAutoSyncChannelPath(team.workspaceId, slackChannelId),
    jsonRequest("POST", session.token, action),
  );

const setSwitch = (team: SlackTeam, session: TestSession, on: unknown) =>
  team.fetchSlack(
    workspaceSlackAutoSyncPath(team.workspaceId),
    jsonRequest("PUT", session.token, { on }),
  );

const connectionOf = (team: SlackTeam, session: TestSession) =>
  team
    .fetchSlack(workspaceSlackPath(team.workspaceId), { headers: bearer(session.token) })
    .pipe(Effect.flatMap((response) => expectJson(response, 200, SlackConnection)));

const channelList = (team: SlackTeam, session: TestSession) =>
  team
    .fetchSlack(workspaceChannelsPath(team.workspaceId), { headers: bearer(session.token) })
    .pipe(Effect.flatMap((response) => expectJson(response, 200, ChannelList)));

const createZekeChannel = (
  team: SlackTeam,
  session: TestSession,
  name: string,
  visibility: "public" | "private",
) =>
  team
    .fetchSlack(
      workspaceChannelsPath(team.workspaceId),
      jsonRequest("POST", session.token, { name, visibility }),
    )
    .pipe(Effect.flatMap((response) => expectJson(response, 200, Channel)));

/** A signed channel event of the test team, dispatched at `eventTime` (Slack's seconds). */
const sendEventAt = (
  team: SlackTeam,
  event: Record<string, unknown>,
  eventTime: number,
  fetchSlack = team.fetchSlack,
) =>
  Effect.gen(function* () {
    const response = yield* fetchSlack(
      slackEventsPath,
      yield* signedEventRequest({
        ...slackEvents.channel(team.slack.teams.test.id, event),
        event_time: eventTime,
      }),
    );
    assert.strictEqual(response.status, 200);
  });

const stateOf = (team: SlackTeam) =>
  onDatabase(team.database, slackAutoSyncStateForTests(team.workspaceId));

const pageByPosition = (team: SlackTeam, session: TestSession, channelId: string) =>
  team
    .fetchSlack(messagesByPositionPath(team.workspaceId, channelId), {
      headers: bearer(session.token),
    })
    .pipe(Effect.flatMap((response) => expectJson(response, 200, MessagePage)));

const sendAs = (team: SlackTeam, session: TestSession, channelId: string, text: string) =>
  onDatabase(
    team.database,
    Effect.gen(function* () {
      const member = yield* findWorkspaceMember({
        workspaceId: team.workspaceId,
        userId: session.user.id,
      });
      const access = yield* findChannelAccess(member, channelId);
      yield* sendMessage(access, { clientMessageId: crypto.randomUUID(), text, reply: null });
    }),
  );

describe("auto-sync's switch", () => {
  it.live(
    "is on once connected, and only owners and admins may turn it off and on",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          addOldChannels(team);
          const before = yield* connectionOf(team, team.ada);
          assert.isNull(before.workspace);
          yield* connectBoth(team);
          assert.deepStrictEqual((yield* connectionOf(team, team.ada)).workspace?.autoSync, {
            on: true,
            canChange: true,
          });
          assert.deepStrictEqual((yield* connectionOf(team, team.linus)).workspace?.autoSync, {
            on: true,
          });
          yield* expectJson(
            yield* setSwitch(team, team.linus, false),
            403,
            WorkspaceActionNotAllowed,
          );
          const told = slackChangedFor(team).length;
          const off = yield* expectJson(
            yield* setSwitch(team, team.grace, false),
            200,
            SlackConnection,
          );
          assert.deepStrictEqual(off.workspace?.autoSync, { on: false, canChange: true });
          assert.strictEqual(slackChangedFor(team).length, told + 1);
          // The same choice again changes and tells nothing.
          yield* expectJson(yield* setSwitch(team, team.grace, false), 200, SlackConnection);
          assert.strictEqual(slackChangedFor(team).length, told + 1);
          yield* expectJson(yield* setSwitch(team, team.ada, "yes"), 400, InvalidWorkspaceRequest);
        }),
      ),
    timeout,
  );
});

describe("what counts as new", () => {
  it.live(
    "a public channel created after it was on syncs on the next read, with the people in it; nothing older does",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          addOldChannels(team);
          yield* connectBoth(team);
          // Created a minute before auto-sync started: not new.
          addNewChannel(team, {
            id: ids.older,
            name: "older",
            members: [team.slack.people.ada.id],
            creator: team.slack.people.linus.id,
            created: nowSeconds() - 60,
          });
          addNewChannel(team, {
            id: ids.launch,
            name: "launch",
            members: [team.slack.people.linus.id],
            creator: "U0000OTH01",
          });
          yield* refresh(team);
          const rows = yield* tab(team, team.ada);
          for (const name of ["general", "hiring", "older"]) {
            assert.isNull(rowOf(rows, name)?.link ?? null, name);
            assert.isUndefined(rowOf(rows, name)?.autoSync, name);
          }
          const launch = named(rows, "launch");
          assert.strictEqual(launch.autoSync?.state, "synced");
          // The tab's pages never say whether Undo may work: only the list does.
          assert.notProperty(launch.autoSync ?? {}, "canUndo");
          const listed = named((yield* autoSyncList(team, team.ada)).synced, "launch");
          assert.strictEqual(listed.autoSync?.state === "synced" && listed.autoSync.canUndo, true);
          // The list is owners' and admins' alone.
          yield* expectJson(
            yield* team.fetchSlack(workspaceSlackAutoSyncPath(team.workspaceId), {
              headers: bearer(team.linus.token),
            }),
            403,
            WorkspaceActionNotAllowed,
          );
          const channelId = launch.link?.channel?.id ?? "";
          assert.strictEqual(launch.link?.channel?.visibility, "public");
          // Linus is in it in Slack and connected: he is in it here; Ada uses Browse.
          const forLinus = (yield* channelList(team, team.linus)).channels.find(
            (channel) => channel.id === channelId,
          );
          assert.strictEqual(forLinus?.name, "launch");
          assert.isTrue(forLinus?.isInChannel);
          assert.isUndefined(
            (yield* channelList(team, team.ada)).channels.find(
              (channel) => channel.id === channelId,
            ),
          );
          // Its line says it was linked automatically, read by position only.
          const page = yield* pageByPosition(team, team.linus, channelId);
          const line = page.messages.find((message) =>
            Predicate.isTagged(message.event, "SlackLinked"),
          );
          assert.deepStrictEqual(line?.event, {
            _tag: "SlackLinked",
            slackChannelName: "launch",
            automatic: true,
          });
          // Its history copy was queued, as for a link by hand.
          assert.isAbove(team.historyQueued.length, 0);
          assert.deepStrictEqual(
            (yield* stateOf(team)).rows.map((row) => [row.slackChannelId, row.state, row.reason]),
            [[ids.launch, "synced", "new-public"]],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "Slack's channel_created syncs a new public channel at once, asking Slack about it, and an old one never",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          addOldChannels(team);
          yield* connectBoth(team);
          addNewChannel(team, {
            id: ids.launch,
            name: "launch",
            members: [team.slack.people.ada.id],
            creator: "U0000OTH01",
          });
          const reads = team.slack.calls.filter((method) => method === "conversations.list").length;
          yield* sendEventAt(
            team,
            { type: "channel_created", channel: { id: ids.launch, name: "launch" } },
            nowSeconds() + 2,
          );
          // No whole read: one question about that channel.
          assert.strictEqual(
            team.slack.calls.filter((method) => method === "conversations.list").length,
            reads,
          );
          assert.include(team.slack.calls, "conversations.info");
          const launch = named(yield* tab(team, team.ada), "launch");
          assert.strictEqual(launch.autoSync?.state, "synced");
          // Ada is in it in Slack.
          assert.isTrue(
            (yield* channelList(team, team.ada)).channels.some(
              (channel) => channel.id === launch.link?.channel?.id && channel.isInChannel,
            ),
          );
          // An event about an old channel, said to be created now: Slack's own answer dates it.
          addNewChannel(team, {
            id: ids.older,
            name: "older",
            members: [],
            creator: "U0000OTH01",
            created: 1_449_252_889,
          });
          yield* sendEventAt(
            team,
            { type: "channel_created", channel: { id: ids.older, name: "older" } },
            nowSeconds() + 3,
          );
          const older = named(yield* tab(team, team.ada), "older");
          assert.isNull(older.link);
          assert.isUndefined(older.autoSync);
        }),
      ),
    timeout,
  );

  it.live(
    "the connecting person's own new private channel syncs, private and only for who is in it; another's never",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          addOldChannels(team);
          yield* connectBoth(team);
          const { ada, linus } = team.slack.people;
          addNewChannel(team, {
            id: ids.plans,
            name: "plans",
            isPrivate: true,
            members: [ada.id],
            creator: ada.id,
          });
          // Linus's own new private channel: he did not connect the workspace.
          addNewChannel(team, {
            id: ids.linusOwn,
            name: "linus-own",
            isPrivate: true,
            members: [linus.id],
            creator: linus.id,
          });
          yield* refresh(team);
          const plans = named(yield* tab(team, team.ada), "plans");
          assert.strictEqual(plans.autoSync?.state, "synced");
          assert.strictEqual(plans.link?.channel?.visibility, "private");
          const channelId = plans.link?.channel?.id ?? "";
          assert.isTrue(
            (yield* channelList(team, team.ada)).channels.some(
              (channel) => channel.id === channelId && channel.isInChannel,
            ),
          );
          // Grace (an admin) and Linus are not in it in Slack: they never see it.
          for (const session of [team.grace, team.linus]) {
            assert.isUndefined(rowOf(yield* tab(team, session), "plans"));
            assert.isFalse(
              (yield* channelList(team, session)).channels.some(
                (channel) => channel.id === channelId,
              ),
            );
          }
          assert.isUndefined(
            (yield* autoSyncList(team, team.grace)).synced.find((row) => row.name === "plans"),
          );
          const linusOwn = named(yield* tab(team, team.linus), "linus-own");
          assert.isNull(linusOwn.link);
          assert.isUndefined(linusOwn.autoSync);
          assert.deepStrictEqual(
            (yield* stateOf(team)).rows.map((row) => [row.slackChannelId, row.reason]),
            [[ids.plans, "connector"]],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "the connecting person joining an old private channel syncs it; anyone else's join, or one before it was on, never",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          addOldChannels(team);
          team.slack.addChannel({
            id: ids.quiet,
            teamId: team.slack.teams.test.id,
            name: "quiet",
            members: [],
          });
          yield* connectBoth(team);
          const { ada, linus } = team.slack.people;
          const since = (yield* stateOf(team)).sinceSeconds ?? 0;
          // Linus joins an old public channel: not the connecting person.
          team.slack.changeChannel(ids.quiet, { members: [linus.id] });
          yield* sendEventAt(
            team,
            {
              type: "member_joined_channel",
              user: linus.id,
              channel: ids.quiet,
              channel_type: "C",
            },
            nowSeconds() + 2,
          );
          // Ada's join dispatched in the second auto-sync started from: its order is unknown.
          team.slack.changeChannel(ids.hiring, { members: [linus.id, ada.id] });
          yield* sendEventAt(
            team,
            { type: "member_joined_channel", user: ada.id, channel: ids.hiring, channel_type: "G" },
            since,
          );
          yield* refresh(team);
          assert.isNull(named(yield* tab(team, team.ada), "hiring").link);
          assert.isNull(named(yield* tab(team, team.linus), "quiet").link);
          assert.deepStrictEqual((yield* stateOf(team)).rows, []);
          // Her join a second later counts: the old private channel syncs, for both of them.
          yield* sendEventAt(
            team,
            { type: "member_joined_channel", user: ada.id, channel: ids.hiring, channel_type: "G" },
            since + 1,
          );
          const hiring = named(yield* tab(team, team.ada), "hiring");
          assert.strictEqual(hiring.autoSync?.state, "synced");
          assert.strictEqual(hiring.link?.channel?.visibility, "private");
          const channelId = hiring.link?.channel?.id ?? "";
          for (const session of [team.ada, team.linus]) {
            assert.isTrue(
              (yield* channelList(team, session)).channels.some(
                (channel) => channel.id === channelId && channel.isInChannel,
              ),
            );
          }
          assert.isFalse(
            (yield* channelList(team, team.grace)).channels.some(
              (channel) => channel.id === channelId,
            ),
          );
        }),
      ),
    timeout,
  );

  it.live(
    "turned off: nothing new syncs and the links stay; turned on again, what came meanwhile is not new",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          addOldChannels(team);
          yield* connectBoth(team);
          const { linus } = team.slack.people;
          addNewChannel(team, {
            id: ids.launch,
            name: "launch",
            members: [linus.id],
            creator: linus.id,
          });
          yield* refresh(team);
          assert.strictEqual(named(yield* tab(team, team.ada), "launch").autoSync?.state, "synced");
          yield* expectJson(yield* setSwitch(team, team.ada, false), 200, SlackConnection);
          addNewChannel(team, {
            id: ids.design,
            name: "design",
            members: [linus.id],
            creator: linus.id,
          });
          yield* refresh(team);
          const rows = yield* tab(team, team.ada);
          assert.isNotNull(named(rows, "launch").link);
          assert.isNull(named(rows, "design").link);
          // On again: design was created before, so it is not new.
          yield* Effect.sleep("2 seconds");
          yield* expectJson(yield* setSwitch(team, team.ada, true), 200, SlackConnection);
          yield* refresh(team);
          assert.isNull(named(yield* tab(team, team.ada), "design").link);
        }),
      ),
    timeout * 2,
  );
});

describe("the doubt of the same second", () => {
  it.live(
    "a channel Slack dates in the second auto-sync started from is not new; one a second later is",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          addOldChannels(team);
          yield* connectBoth(team);
          const since = (yield* stateOf(team)).sinceSeconds ?? 0;
          const { linus } = team.slack.people;
          addNewChannel(team, {
            id: ids.launch,
            name: "launch",
            members: [linus.id],
            creator: linus.id,
            created: since,
          });
          addNewChannel(team, {
            id: ids.design,
            name: "design",
            members: [linus.id],
            creator: linus.id,
            created: since + 1,
          });
          yield* refresh(team);
          const rows = yield* tab(team, team.ada);
          assert.isNull(named(rows, "launch").link);
          assert.strictEqual(named(rows, "design").autoSync?.state, "synced");
        }),
      ),
    timeout,
  );
});

describe("a name taken in Zeke", () => {
  it.live(
    "holds the channel; Link to it merges by time, only of the same visibility",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          addOldChannels(team);
          yield* connectBoth(team);
          const { ada } = team.slack.people;
          const zekeDesign = yield* createZekeChannel(team, team.ada, "design", "public");
          yield* createZekeChannel(team, team.ada, "plans", "public");
          yield* createZekeChannel(team, team.ada, "ops", "private");
          addNewChannel(team, {
            id: ids.design,
            name: "design",
            members: [ada.id],
            creator: ada.id,
          });
          addNewChannel(team, {
            id: ids.plans,
            name: "plans",
            isPrivate: true,
            members: [ada.id],
            creator: ada.id,
          });
          addNewChannel(team, { id: ids.launch, name: "ops", members: [ada.id], creator: ada.id });
          yield* refresh(team);
          const list = yield* autoSyncList(team, team.ada);
          assert.deepStrictEqual(list.held.map((row) => row.name).toSorted(), [
            "design",
            "ops",
            "plans",
          ]);
          const held = (name: string) => named(list.held, name);
          assert.deepStrictEqual(
            { ...held("design").autoSync, at: undefined },
            { state: "held", reason: "name-taken", name: "design", at: undefined, canLink: true },
          );
          // Private in Slack, public in Zeke; public in Slack, private in Zeke: no Link to it.
          assert.notProperty(held("plans").autoSync ?? {}, "canLink");
          assert.notProperty(held("ops").autoSync ?? {}, "canLink");
          // Nothing was made, renamed or merged by itself.
          const names = (yield* channelList(team, team.ada)).channels.map(
            (channel) => channel.name,
          );
          assert.deepStrictEqual(
            names.filter((name) => name.startsWith("design")),
            ["design"],
          );
          // A member may not decide.
          yield* expectJson(
            yield* act(team, team.linus, held("design").id, { kind: "link" }),
            403,
            WorkspaceActionNotAllowed,
          );
          yield* expectJson(
            yield* act(team, team.ada, held("plans").id, { kind: "link" }),
            409,
            SlackLinkNotPrivate,
          );
          yield* expectJson(
            yield* act(team, team.ada, held("ops").id, { kind: "link" }),
            409,
            SlackLinkNotPublic,
          );
          yield* sendAs(team, team.ada, zekeDesign.id, "said in zeke first");
          const linked = yield* expectJson(
            yield* act(team, team.ada, held("design").id, { kind: "link" }),
            200,
            SlackAutoSyncDone,
          );
          assert.strictEqual(linked.channelId, zekeDesign.id);
          assert.strictEqual(linked.channel?.link?.channel?.id, zekeDesign.id);
          assert.isUndefined(linked.channel?.autoSync);
          // Merged by time: the channel's own message, then the link's line, not automatic.
          const page = yield* pageByPosition(team, team.ada, zekeDesign.id);
          const line = page.messages.find((message) =>
            Predicate.isTagged(message.event, "SlackLinked"),
          );
          assert.deepStrictEqual(line?.event, { _tag: "SlackLinked", slackChannelName: "design" });
          assert.include(
            page.messages.map((message) => message.text),
            "said in zeke first",
          );
          // Decided: it waits no more.
          yield* expectJson(
            yield* act(team, team.ada, held("design").id, { kind: "link" }),
            404,
            SlackAutoSyncNotFound,
          );
          assert.isUndefined(
            (yield* autoSyncList(team, team.ada)).held.find((row) => row.name === "design"),
          );
        }),
      ),
    timeout * 2,
  );

  it.live(
    "Create as a new channel takes only a free, valid name; a dismissed channel never syncs by itself",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          addOldChannels(team);
          yield* connectBoth(team);
          const { ada } = team.slack.people;
          yield* createZekeChannel(team, team.ada, "plans", "public");
          yield* createZekeChannel(team, team.ada, "design", "private");
          addNewChannel(team, {
            id: ids.plans,
            name: "plans",
            isPrivate: true,
            members: [ada.id],
            creator: ada.id,
          });
          addNewChannel(team, {
            id: ids.design,
            name: "design",
            members: [ada.id],
            creator: ada.id,
          });
          yield* refresh(team);
          const list = yield* autoSyncList(team, team.ada);
          const plans = named(list.held, "plans");
          yield* expectJson(
            yield* act(team, team.ada, plans.id, { kind: "create", name: "Plans Two" }),
            400,
            InvalidWorkspaceRequest,
          );
          yield* expectJson(
            yield* act(team, team.ada, plans.id, { kind: "create", name: "design" }),
            409,
            ChannelNameTaken,
          );
          const created = yield* expectJson(
            yield* act(team, team.ada, plans.id, { kind: "create", name: "plans-slack" }),
            200,
            SlackAutoSyncDone,
          );
          const made = (yield* channelList(team, team.ada)).channels.find(
            (channel) => channel.id === created.channelId,
          );
          assert.strictEqual(made?.name, "plans-slack");
          assert.strictEqual(made?.visibility, "private");
          assert.isTrue(made?.isInChannel);
          // Dismissed: gone from the list, and a read does not bring it back.
          const design = named(list.held, "design");
          const skipped = yield* expectJson(
            yield* act(team, team.ada, design.id, { kind: "skip" }),
            200,
            SlackAutoSyncDone,
          );
          assert.isNull(skipped.channelId);
          assert.isUndefined(skipped.channel?.autoSync);
          yield* refresh(team);
          assert.deepStrictEqual((yield* autoSyncList(team, team.ada)).held, []);
          assert.isNull(named(yield* tab(team, team.ada), "design").link);
          assert.deepStrictEqual(
            (yield* stateOf(team)).rows.map((row) => [row.slackChannelId, row.state]),
            [
              [ids.design, "skipped"],
              [ids.plans, "linked"],
            ],
          );
        }),
      ),
    timeout * 2,
  );
});

describe("Undo", () => {
  it.live(
    "removes a channel auto-sync made, its messages and the channel itself, and it never syncs again",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          addOldChannels(team);
          yield* connectBoth(team);
          const { ada, linus } = team.slack.people;
          addNewChannel(team, {
            id: ids.launch,
            name: "launch",
            members: [ada.id, linus.id],
            creator: ada.id,
          });
          yield* refresh(team);
          const launch = named(yield* tab(team, team.ada), "launch");
          const channelId = launch.link?.channel?.id ?? "";
          yield* team.takeHistory();
          assert.isAbove(
            (yield* onDatabase(team.database, channelRowForTests(channelId))).messages,
            0,
          );
          yield* expectJson(
            yield* act(team, team.linus, launch.id, { kind: "undo" }),
            403,
            WorkspaceActionNotAllowed,
          );
          const undone = yield* expectJson(
            yield* act(team, team.grace, launch.id, { kind: "undo" }),
            200,
            SlackAutoSyncDone,
          );
          assert.isNull(undone.channelId);
          assert.isNull(undone.channel?.link ?? null);
          // The removal ran after the answer: the channel and its messages are gone.
          assert.deepStrictEqual(yield* onDatabase(team.database, channelRowForTests(channelId)), {
            exists: false,
            messages: 0,
          });
          for (const session of [team.ada, team.linus]) {
            assert.isFalse(
              (yield* channelList(team, session)).channels.some(
                (channel) => channel.id === channelId,
              ),
            );
          }
          yield* refresh(team);
          assert.isNull(named(yield* tab(team, team.ada), "launch").link);
          assert.deepStrictEqual(
            (yield* stateOf(team)).rows.map((row) => [
              row.slackChannelId,
              row.state,
              row.channelId,
            ]),
            [[ids.launch, "removed", null]],
          );
          // A second Undo finds nothing.
          yield* expectJson(
            yield* act(team, team.ada, launch.id, { kind: "undo" }),
            404,
            SlackAutoSyncNotFound,
          );
        }),
      ),
    timeout * 2,
  );

  it.live(
    "is refused once someone wrote in the channel from Zeke",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          addOldChannels(team);
          yield* connectBoth(team);
          const { ada } = team.slack.people;
          addNewChannel(team, {
            id: ids.launch,
            name: "launch",
            members: [ada.id],
            creator: ada.id,
          });
          yield* refresh(team);
          const launch = named(yield* tab(team, team.ada), "launch");
          const channelId = launch.link?.channel?.id ?? "";
          yield* sendAs(team, team.ada, channelId, "hello from zeke");
          const after = named((yield* autoSyncList(team, team.ada)).synced, "launch");
          assert.strictEqual(after.autoSync?.state, "synced");
          assert.notProperty(after.autoSync ?? {}, "canUndo");
          yield* expectJson(
            yield* act(team, team.ada, launch.id, { kind: "undo" }),
            409,
            SlackAutoSyncKept,
          );
          assert.isTrue((yield* onDatabase(team.database, channelRowForTests(channelId))).exists);
        }),
      ),
    timeout,
  );
});

describe("the review's cases", () => {
  it.live("Create as a new channel works for a held public channel", () =>
    withSlackTeam((team) =>
      Effect.gen(function* () {
        addOldChannels(team);
        yield* connectBoth(team);
        const { ada } = team.slack.people;
        yield* createZekeChannel(team, team.ada, "design", "public");
        addNewChannel(team, { id: ids.design, name: "design", members: [ada.id], creator: ada.id });
        yield* refresh(team);
        const held = named((yield* autoSyncList(team, team.ada)).held, "design");
        const created = yield* expectJson(
          yield* act(team, team.ada, held.id, { kind: "create", name: "design-slack" }),
          200,
          SlackAutoSyncDone,
        );
        const made = (yield* channelList(team, team.ada)).channels.find(
          (channel) => channel.id === created.channelId,
        );
        assert.strictEqual(made?.name, "design-slack");
        assert.strictEqual(made?.visibility, "public");
        assert.strictEqual(created.channel?.link?.channel?.id, created.channelId);
      }),
    ),
  );

  it.live(
    "a private channel never takes someone only an admin's hand match ties to it",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          addOldChannels(team);
          team.slack.addUser({
            id: team.slack.people.linus.id,
            teamId: team.slack.teams.test.id,
            realName: "Linus Example",
          });
          yield* connectBoth(team);
          const { ada, linus } = team.slack.people;
          // Grace, an admin, matches Linus's Slack person to herself by hand.
          const page = yield* expectJson(
            yield* team.fetchSlack(`${workspaceSlackPeoplePath(team.workspaceId)}?query=Linus`, {
              headers: bearer(team.grace.token),
            }),
            200,
            SlackPeoplePage,
          );
          const person = page.people.find((entry) => entry.name.includes("Linus"));
          assert.isDefined(person);
          const matched = yield* team.fetchSlack(
            workspaceSlackPersonMatchPath(team.workspaceId, person?.id ?? ""),
            jsonRequest("PUT", team.grace.token, { kind: "member", userId: team.grace.user.id }),
          );
          assert.strictEqual(matched.status, 200);
          addNewChannel(team, {
            id: ids.plans,
            name: "plans",
            isPrivate: true,
            members: [ada.id, linus.id],
            creator: ada.id,
          });
          yield* refresh(team);
          const plans = named(yield* tab(team, team.ada), "plans");
          assert.strictEqual(plans.autoSync?.state, "synced");
          const channelId = plans.link?.channel?.id ?? "";
          // Ada and Linus, by their own connected accounts; never Grace.
          for (const session of [team.ada, team.linus]) {
            assert.isTrue(
              (yield* channelList(team, session)).channels.some(
                (channel) => channel.id === channelId && channel.isInChannel,
              ),
            );
          }
          assert.isFalse(
            (yield* channelList(team, team.grace)).channels.some(
              (channel) => channel.id === channelId,
            ),
          );
        }),
      ),
    timeout,
  );

  it.live(
    "a join noted before the switch was turned off and on again does not sync its channel",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          addOldChannels(team);
          yield* connectBoth(team);
          const { ada } = team.slack.people;
          // An old private channel Zeke does not know yet; Ada joins it.
          team.slack.addChannel({
            id: ids.ops,
            teamId: team.slack.teams.test.id,
            name: "ops",
            isPrivate: true,
            members: [ada.id],
            creator: "U0000OTH01",
          });
          // The read the join makes due cannot list the channels now.
          team.slack.failNext("conversations.list");
          yield* sendEventAt(
            team,
            { type: "member_joined_channel", user: ada.id, channel: ids.ops, channel_type: "G" },
            nowSeconds() + 1,
          );
          assert.deepStrictEqual(
            (yield* stateOf(team)).rows.map((row) => [row.slackChannelId, row.state]),
            [[ids.ops, "joined"]],
          );
          yield* Effect.sleep("3 seconds");
          yield* expectJson(yield* setSwitch(team, team.ada, false), 200, SlackConnection);
          yield* expectJson(yield* setSwitch(team, team.ada, true), 200, SlackConnection);
          yield* refresh(team);
          const ops = named(yield* tab(team, team.ada), "ops");
          assert.isNull(ops.link);
          assert.isUndefined(ops.autoSync);
          // Her join again, after the new start, counts: the note takes its time.
          yield* sendEventAt(
            team,
            { type: "member_joined_channel", user: ada.id, channel: ids.ops, channel_type: "G" },
            nowSeconds() + 1,
          );
          assert.strictEqual(named(yield* tab(team, team.ada), "ops").autoSync?.state, "synced");
        }),
      ),
    timeout * 2,
  );
});

const botOn: SlackSetUp = { ...fakeSlackSetUp, botOn: true };

/** Connects the workspace as Ada with Zeke Sync approved, as Slack does when `scope=` asked for it. */
const connectWithBot = (
  team: SlackTeam,
  fetchSlack: SlackTeam["fetchSlack"],
  bot: FakeBotApproval,
) =>
  Effect.gen(function* () {
    const started = yield* expectJson(
      yield* fetchSlack(
        workspaceSlackConnectPath(team.workspaceId),
        jsonRequest("POST", team.ada.token, { purpose: "workspace", desktopBuild: "development" }),
      ),
      200,
      SlackConnectStarted,
    );
    const state = new URL(started.authorizeUrl).searchParams.get("state") ?? "";
    const page = yield* callback(team, {
      code: team.slack.approve(team.slack.people.ada, redirectUri, undefined, bot),
      state,
    });
    const { code } = pageCode(yield* bodyText(page));
    yield* expectJson(
      yield* fetchSlack("/api/slack/connect/finish", jsonRequest("POST", team.ada.token, { code })),
      200,
      SlackConnectFinished,
    );
  });

describe("with the Zeke Sync bot", () => {
  it.live(
    "SLACK_BOT=on: a new public channel syncs and the bot joins it",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            addOldChannels(team);
            yield* connectWithBot(team, team.fetchSlack, {});
            addNewChannel(team, {
              id: ids.launch,
              name: "launch",
              members: [],
              creator: "U0000OTH01",
            });
            yield* refresh(team);
            const launch = named(yield* tab(team, team.ada), "launch");
            assert.strictEqual(launch.autoSync?.state, "synced");
            assert.include(
              team.slack.membersOf(ids.launch),
              fakeBotUserId(team.slack.teams.test.id),
            );
            assert.strictEqual(launch.link?.bot, "in");
          }),
        botOn,
      ),
    timeout,
  );

  it.live(
    "SLACK_BOT=off: a new private channel nobody connected is in waits; the connecting person's syncs",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          addOldChannels(team);
          yield* connectBoth(team);
          const { ada } = team.slack.people;
          addNewChannel(team, {
            id: ids.ops,
            name: "ops",
            isPrivate: true,
            members: [ada.id],
            creator: ada.id,
          });
          yield* refresh(team);
          const ops = named(yield* tab(team, team.ada), "ops");
          assert.strictEqual(ops.autoSync?.state, "synced");
          assert.isUndefined(ops.link?.bot);
          assert.notInclude(team.slack.calls, "conversations.join");
        }),
      ),
    timeout,
  );
});

describe("the logs of auto-sync", () => {
  it.live(
    "hold no channel name, Slack id, Zeke id or token",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          addOldChannels(team);
          yield* connectBoth(team);
          const { ada } = team.slack.people;
          yield* createZekeChannel(team, team.ada, "design", "public");
          addNewChannel(team, {
            id: ids.design,
            name: "design",
            members: [ada.id],
            creator: ada.id,
          });
          addNewChannel(team, {
            id: ids.launch,
            name: "launch",
            members: [ada.id],
            creator: ada.id,
          });
          // Slack cannot be asked about a created channel: a fixed sentence.
          team.slack.failNext("conversations.info");
          addNewChannel(team, { id: ids.quiet, name: "quiet", members: [], creator: "U0000OTH01" });
          yield* sendEventAt(
            team,
            { type: "channel_created", channel: { id: ids.quiet, name: "quiet" } },
            nowSeconds() + 2,
          );
          yield* refresh(team);
          const launch = named(yield* tab(team, team.ada), "launch");
          yield* expectJson(
            yield* act(team, team.ada, launch.id, { kind: "undo" }),
            200,
            SlackAutoSyncDone,
          );
          const logs = team.logLines.join("\n");
          for (const secret of [
            "design",
            "launch",
            "quiet",
            ids.design,
            ids.launch,
            ids.quiet,
            ada.id,
            team.workspaceId,
            launch.id,
            ...team.slack.issuedTokens(),
          ]) {
            assert.notInclude(logs, secret);
          }
        }),
      ),
    timeout,
  );
});

/** Whether `session` is in the Zeke channel `channelId`. */
const isIn = (team: SlackTeam, session: TestSession, channelId: string) =>
  channelList(team, session).pipe(
    Effect.map((list) =>
      list.channels.some((channel) => channel.id === channelId && channel.isInChannel),
    ),
  );

const memberEvent = (
  team: SlackTeam,
  kind: "member_joined_channel" | "member_left_channel",
  slackUserId: string,
  slackChannelId: string,
  eventTime: number,
) =>
  sendEventAt(
    team,
    { type: kind, user: slackUserId, channel: slackChannelId, channel_type: "G" },
    eventTime,
  );

describe("a private channel auto-sync made follows Slack's members", () => {
  it.live(
    "someone who leaves in Slack leaves it, and joins again with Slack; a channel linked by hand keeps its people",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          addOldChannels(team);
          yield* connectBoth(team);
          const { ada, linus } = team.slack.people;
          const manualId = "G0000MAN01";
          team.slack.addChannel({
            id: manualId,
            teamId: team.slack.teams.test.id,
            name: "manual",
            isPrivate: true,
            members: [ada.id, linus.id],
            messages: ["1700000000.000100"],
          });
          addNewChannel(team, {
            id: ids.ops,
            name: "ops",
            isPrivate: true,
            members: [ada.id, linus.id],
            creator: ada.id,
          });
          yield* refresh(team);
          const ops = named(yield* tab(team, team.ada), "ops");
          assert.strictEqual(ops.autoSync?.state, "synced");
          const opsId = ops.link?.channel?.id ?? "";
          assert.isTrue(yield* isIn(team, team.linus, opsId));
          // Linked by hand: the same people, by the rule of a link by hand.
          const manual = named(yield* tab(team, team.ada), "manual");
          const linked = yield* expectJson(
            yield* team.fetchSlack(
              workspaceSlackLinksPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, {
                slackChannelId: manual.id,
                target: { kind: "new" },
              }),
            ),
            200,
            SlackChannelLinked,
          );
          assert.isTrue(yield* isIn(team, team.linus, linked.channelId));
          team.recordedRooms.told.splice(0);
          // Linus leaves both in Slack.
          team.slack.changeChannel(ids.ops, { members: [ada.id] });
          team.slack.changeChannel(manualId, { members: [ada.id] });
          const left = nowSeconds() + 3;
          yield* memberEvent(team, "member_left_channel", linus.id, ids.ops, left);
          yield* memberEvent(team, "member_left_channel", linus.id, manualId, left);
          assert.isFalse(yield* isIn(team, team.linus, opsId));
          assert.isTrue(yield* isIn(team, team.ada, opsId));
          // The channel linked by hand keeps him (not followed: a known gap).
          assert.isTrue(yield* isIn(team, team.linus, linked.channelId));
          // His notes, and the channel's people, as a removal tells them.
          const refreshed = team.recordedRooms.told.filter(
            (entry) =>
              entry.command.kind === "NotesRefreshed" &&
              entry.command.inChannel === opsId &&
              entry.command.channelsChangedFor.includes(team.linus.user.id),
          );
          assert.lengthOf(refreshed, 1);
          // He joins again in Slack: he is in it again.
          team.slack.changeChannel(ids.ops, { members: [ada.id, linus.id] });
          yield* memberEvent(team, "member_joined_channel", linus.id, ids.ops, left + 2);
          assert.isTrue(yield* isIn(team, team.linus, opsId));
        }),
      ),
    timeout * 2,
  );

  it.live(
    "a leave in doubt (the same second as the join) takes him out: the safe side",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          addOldChannels(team);
          yield* connectBoth(team);
          const { ada, linus } = team.slack.people;
          addNewChannel(team, {
            id: ids.ops,
            name: "ops",
            isPrivate: true,
            members: [ada.id],
            creator: ada.id,
          });
          yield* refresh(team);
          const opsId = named(yield* tab(team, team.ada), "ops").link?.channel?.id ?? "";
          assert.isFalse(yield* isIn(team, team.linus, opsId));
          const at = nowSeconds() + 3;
          team.slack.changeChannel(ids.ops, { members: [ada.id, linus.id] });
          yield* memberEvent(team, "member_joined_channel", linus.id, ids.ops, at);
          assert.isTrue(yield* isIn(team, team.linus, opsId));
          // The leave in the same second: its order is unknown, and it wins.
          team.slack.changeChannel(ids.ops, { members: [ada.id] });
          yield* memberEvent(team, "member_left_channel", linus.id, ids.ops, at);
          assert.isFalse(yield* isIn(team, team.linus, opsId));
        }),
      ),
    timeout,
  );
});

/** Ends Slack's pauses of the workspace's reads, as their time being up would. */
const endPauses = (team: SlackTeam) =>
  onDatabase(
    team.database,
    Effect.gen(function* () {
      yield* endSlackChannelsReadPauseForTests(team.workspaceId);
      yield* makeSlackEventsDueForTests(team.workspaceId);
    }),
  );

describe("a private channel auto-sync made takes people out only on a departure", () => {
  it.live(
    "reads never take anyone out (connecting again, a read stopped in its list phase, a refused read); a leave does; a departure older than the join does not",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          addOldChannels(team);
          yield* connectBoth(team);
          const { ada, linus } = team.slack.people;
          addNewChannel(team, {
            id: ids.ops,
            name: "ops",
            isPrivate: true,
            members: [ada.id, linus.id],
            creator: ada.id,
          });
          yield* refresh(team);
          const opsId = named(yield* tab(team, team.ada), "ops").link?.channel?.id ?? "";
          assert.isTrue(yield* isIn(team, team.linus, opsId));
          // Linus connects his own account again: his memberships are forgotten,
          // and the read of his channels that follows is stopped by Slack's limit.
          const disconnected = yield* team.fetchSlack(
            `${workspaceSlackPath(team.workspaceId)}/account/disconnect`,
            jsonRequest("POST", team.linus.token, {}),
          );
          assert.strictEqual(disconnected.status, 200);
          team.slack.rateLimitNext("users.conversations", 60);
          const again = yield* connectUntilCode(team, team.linus, linus, undefined, {
            purpose: "own",
          });
          yield* expectJson(
            yield* finish(team, team.linus, again.finishCode),
            200,
            SlackConnectFinished,
          );
          assert.isTrue(yield* isIn(team, team.linus, opsId));
          // A member event of someone else judges only that person.
          yield* memberEvent(team, "member_joined_channel", ada.id, ids.ops, nowSeconds() + 2);
          assert.isTrue(yield* isIn(team, team.linus, opsId));
          // Grace connects the workspace as a new Slack user: the read stops in its list phase.
          yield* endPauses(team);
          team.slack.rateLimitNext("conversations.list", 60);
          yield* connectWorkspace(team, team.grace, {
            id: "U0000GRC01",
            teamId: team.slack.teams.test.id,
          });
          assert.isTrue(yield* isIn(team, team.linus, opsId));
          // A read whose person reads Slack refuses.
          yield* endPauses(team);
          team.slack.refuseCalls("users.conversations", "fatal_error");
          yield* refresh(team);
          assert.isTrue(yield* isIn(team, team.linus, opsId));
          team.slack.refuseCalls("users.conversations", null);
          // He leaves in Slack with no event Zeke hears: a read through says nothing of it.
          team.slack.changeChannel(ids.ops, { members: [ada.id] });
          yield* endPauses(team);
          yield* refresh(team);
          assert.isTrue(yield* isIn(team, team.linus, opsId));
          // The leave Slack sends takes him out.
          yield* memberEvent(team, "member_left_channel", linus.id, ids.ops, nowSeconds() + 4);
          assert.isFalse(yield* isIn(team, team.linus, opsId));
          // Ada adds him back by hand: his departure is older than that join.
          const added = yield* team.fetchSlack(
            `${workspaceChannelsPath(team.workspaceId)}/${opsId}/members`,
            jsonRequest("POST", team.ada.token, { userId: team.linus.user.id }),
          );
          assert.strictEqual(added.status, 200);
          yield* endPauses(team);
          yield* refresh(team);
          yield* memberEvent(team, "member_joined_channel", ada.id, ids.ops, nowSeconds() + 6);
          assert.isTrue(yield* isIn(team, team.linus, opsId));
        }),
      ),
    timeout * 2,
  );
});

describe("departures of a private channel auto-sync made", () => {
  it.live(
    "a departure over a day old that was never applied survives the end of a read, which applies it",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          addOldChannels(team);
          yield* connectBoth(team);
          const { ada, linus } = team.slack.people;
          addNewChannel(team, {
            id: ids.ops,
            name: "ops",
            isPrivate: true,
            members: [ada.id, linus.id],
            creator: ada.id,
          });
          yield* refresh(team);
          const opsId = named(yield* tab(team, team.ada), "ops").link?.channel?.id ?? "";
          assert.isTrue(yield* isIn(team, team.linus, opsId));
          // Linus left two days ago; the follow of that leave never ran.
          team.slack.changeChannel(ids.ops, { members: [ada.id] });
          const departure = {
            workspaceId: team.workspaceId,
            slackChannelId: ids.ops,
            slackUserId: linus.id,
          };
          yield* onDatabase(
            team.database,
            unappliedSlackDepartureForTests({
              ...departure,
              channelId: opsId,
              userId: team.linus.user.id,
              daysAgo: 2,
            }),
          );
          // A whole read ends (pruning day-old departures), then follows.
          yield* endPauses(team);
          yield* refresh(team);
          assert.isFalse(yield* isIn(team, team.linus, opsId));
          // Applied, it is no longer kept: the next read's end prunes it.
          yield* endPauses(team);
          yield* refresh(team);
          assert.isFalse(yield* onDatabase(team.database, hasSlackDepartureForTests(departure)));
        }),
      ),
    timeout,
  );

  it.live(
    "a leave sent again does not take out someone added back by hand; a later leave does",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          addOldChannels(team);
          yield* connectBoth(team);
          const { ada, linus } = team.slack.people;
          addNewChannel(team, {
            id: ids.ops,
            name: "ops",
            isPrivate: true,
            members: [ada.id, linus.id],
            creator: ada.id,
          });
          yield* refresh(team);
          const opsId = named(yield* tab(team, team.ada), "ops").link?.channel?.id ?? "";
          team.slack.changeChannel(ids.ops, { members: [ada.id] });
          const left = nowSeconds() + 3;
          yield* memberEvent(team, "member_left_channel", linus.id, ids.ops, left);
          assert.isFalse(yield* isIn(team, team.linus, opsId));
          const added = yield* team.fetchSlack(
            `${workspaceChannelsPath(team.workspaceId)}/${opsId}/members`,
            jsonRequest("POST", team.ada.token, { userId: team.linus.user.id }),
          );
          assert.strictEqual(added.status, 200);
          // Slack sends the same leave again: he stays.
          yield* memberEvent(team, "member_left_channel", linus.id, ids.ops, left);
          assert.isTrue(yield* isIn(team, team.linus, opsId));
          // A leave Slack dispatched later takes him out.
          yield* memberEvent(team, "member_left_channel", linus.id, ids.ops, left + 2);
          assert.isFalse(yield* isIn(team, team.linus, opsId));
        }),
      ),
    timeout,
  );
});

describe("Link to it on a held private channel", () => {
  it.live(
    "asks to confirm who would newly see its Slack history, and refuses a set that changed",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          addOldChannels(team);
          yield* connectBoth(team);
          const { ada, linus } = team.slack.people;
          const zekePlans = yield* createZekeChannel(team, team.ada, "plans", "private");
          // Grace is in the Zeke channel, not in the Slack one.
          const added = yield* team.fetchSlack(
            `${workspaceChannelsPath(team.workspaceId)}/${zekePlans.id}/members`,
            jsonRequest("POST", team.ada.token, { userId: team.grace.user.id }),
          );
          assert.strictEqual(added.status, 200);
          addNewChannel(team, {
            id: ids.plans,
            name: "plans",
            isPrivate: true,
            members: [ada.id, linus.id],
            creator: ada.id,
          });
          yield* refresh(team);
          const held = named((yield* autoSyncList(team, team.ada)).held, "plans");
          assert.strictEqual(held.autoSync?.state, "held");
          const seeing = held.autoSync?.state === "held" ? held.autoSync.wouldNewlySee : undefined;
          assert.deepStrictEqual(
            { count: seeing?.count, names: seeing?.names },
            { count: 1, names: [team.grace.user.name] },
          );
          // Grace may not decide it: she is not in it in Slack. She is told one is held.
          const forGrace = yield* autoSyncList(team, team.grace);
          assert.isUndefined(forGrace.held.find((row) => row.name === "plans"));
          assert.strictEqual(forGrace.heldPrivateUnseen, 1);
          assert.notProperty(yield* autoSyncList(team, team.ada), "heldPrivateUnseen");
          // Not confirmed, or confirmed for another set: refused with the count.
          for (const action of [
            { kind: "link" },
            { kind: "link", confirmNewlySee: "0".repeat(32) },
          ]) {
            const refused = yield* expectJson(
              yield* act(team, team.ada, held.id, action),
              409,
              SlackLinkWidensAccess,
            );
            assert.strictEqual(refused.count, 1);
          }
          const linked = yield* expectJson(
            yield* act(team, team.ada, held.id, { kind: "link", confirmNewlySee: seeing?.key }),
            200,
            SlackAutoSyncDone,
          );
          assert.strictEqual(linked.channelId, zekePlans.id);
        }),
      ),
    timeout * 2,
  );
});

describe("a held channel whose clash is gone", () => {
  it.live(
    "syncs once the Zeke channel is renamed, or the Slack channel is, and Link to it goes only to the channel it clashed with",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          addOldChannels(team);
          yield* connectBoth(team);
          const { ada } = team.slack.people;
          const zekeDesign = yield* createZekeChannel(team, team.ada, "design", "public");
          yield* createZekeChannel(team, team.ada, "launch", "public");
          addNewChannel(team, {
            id: ids.design,
            name: "design",
            members: [ada.id],
            creator: ada.id,
          });
          addNewChannel(team, {
            id: ids.launch,
            name: "launch",
            members: [ada.id],
            creator: ada.id,
          });
          yield* refresh(team);
          assert.deepStrictEqual(
            (yield* autoSyncList(team, team.ada)).held.map((row) => row.name).toSorted(),
            ["design", "launch"],
          );
          // The Zeke channel is renamed: the list settles it, and it syncs under its name.
          const renamed = yield* team.fetchSlack(
            `${workspaceChannelsPath(team.workspaceId)}/${zekeDesign.id}`,
            jsonRequest("PATCH", team.ada.token, { name: "design-old" }),
          );
          assert.strictEqual(renamed.status, 200);
          const list = yield* autoSyncList(team, team.ada);
          assert.deepStrictEqual(
            list.held.map((row) => row.name),
            ["launch"],
          );
          const design = named(list.synced, "design");
          assert.strictEqual(design.link?.channel?.name, "design");
          assert.notStrictEqual(design.link?.channel?.id, zekeDesign.id);
          // The Slack channel is renamed: the rename's settling syncs it under the new name.
          team.slack.changeChannel(ids.launch, { name: "launch-team" });
          yield* sendEventAt(
            team,
            { type: "channel_rename", channel: { id: ids.launch, name: "launch-team" } },
            nowSeconds() + 3,
          );
          const launch = named(yield* tab(team, team.ada), "launch-team");
          assert.strictEqual(launch.autoSync?.state, "synced");
          assert.strictEqual(launch.link?.channel?.name, "launch-team");
          assert.deepStrictEqual((yield* autoSyncList(team, team.ada)).held, []);
        }),
      ),
    timeout * 2,
  );

  it.live(
    "a name Zeke cannot use holds the channel rather than calling it slack-channel",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          addOldChannels(team);
          yield* connectBoth(team);
          const { ada } = team.slack.people;
          addNewChannel(team, { id: ids.design, name: "設計", members: [ada.id], creator: ada.id });
          addNewChannel(team, { id: ids.launch, name: "発表", members: [ada.id], creator: ada.id });
          yield* refresh(team);
          const list = yield* autoSyncList(team, team.ada);
          assert.deepStrictEqual(
            list.held.map((row) => row.autoSync?.state === "held" && row.autoSync.reason),
            ["name-unusable", "name-unusable"],
          );
          assert.isFalse(
            (yield* channelList(team, team.ada)).channels.some((channel) =>
              channel.name.startsWith("slack-channel"),
            ),
          );
          const held = named(list.held, "設計");
          assert.notProperty(held.autoSync ?? {}, "canLink");
          const created = yield* expectJson(
            yield* act(team, team.ada, held.id, { kind: "create", name: "design" }),
            200,
            SlackAutoSyncDone,
          );
          assert.isNotNull(created.channelId);
        }),
      ),
    timeout,
  );
});

describe("the review's second cases", () => {
  it.live(
    "a channel id change keeps the dismissed row over a join note, so it never syncs",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          addOldChannels(team);
          yield* connectBoth(team);
          const { ada } = team.slack.people;
          const newId = "C0000NEW01";
          yield* createZekeChannel(team, team.ada, "design", "public");
          addNewChannel(team, {
            id: ids.design,
            name: "design",
            members: [ada.id],
            creator: ada.id,
          });
          yield* refresh(team);
          const held = named((yield* autoSyncList(team, team.ada)).held, "design");
          yield* expectJson(
            yield* act(team, team.ada, held.id, { kind: "skip" }),
            200,
            SlackAutoSyncDone,
          );
          // Ada joins the channel under its new id before Zeke hears of the change.
          team.slack.failNext("conversations.list");
          yield* memberEvent(team, "member_joined_channel", ada.id, newId, nowSeconds() + 2);
          assert.deepStrictEqual(
            (yield* stateOf(team)).rows.map((row) => [row.slackChannelId, row.state]),
            [
              [ids.design, "skipped"],
              [newId, "joined"],
            ],
          );
          team.slack.failNext("conversations.list");
          yield* sendEventAt(
            team,
            { type: "channel_id_changed", old_channel_id: ids.design, new_channel_id: newId },
            nowSeconds() + 3,
          );
          assert.deepStrictEqual(
            (yield* stateOf(team)).rows.map((row) => [row.slackChannelId, row.state]),
            [[newId, "skipped"]],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "another admin connecting again keeps the connecting person while they are here; after they disconnect, it changes",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          addOldChannels(team);
          yield* connectBoth(team);
          const before = yield* stateOf(team);
          const grace = { id: "U0000GRC01", teamId: team.slack.teams.test.id };
          yield* Effect.sleep("1100 millis");
          yield* connectWorkspace(team, team.grace, grace);
          const kept = yield* connectionOf(team, team.ada);
          assert.strictEqual(kept.workspace?.connectedByName, team.ada.user.name);
          // Its time stays too: auto-sync's start does not move.
          assert.strictEqual((yield* stateOf(team)).sinceSeconds, before.sinceSeconds);
          // Ada disconnects her own account: the next connection names its own person.
          const disconnected = yield* team.fetchSlack(
            `${workspaceSlackPath(team.workspaceId)}/account/disconnect`,
            jsonRequest("POST", team.ada.token, {}),
          );
          assert.strictEqual(disconnected.status, 200);
          yield* connectWorkspace(team, team.grace, grace);
          assert.strictEqual(
            (yield* connectionOf(team, team.ada)).workspace?.connectedByName,
            team.grace.user.name,
          );
        }),
      ),
    timeout * 2,
  );

  it.live(
    "a channel shared with another company never syncs by itself",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          addOldChannels(team);
          yield* connectBoth(team);
          const { ada } = team.slack.people;
          team.slack.addChannel({
            id: ids.launch,
            teamId: team.slack.teams.test.id,
            name: "launch",
            isShared: true,
            members: [ada.id],
            creator: ada.id,
            created: nowSeconds() + 2,
          });
          yield* refresh(team);
          const launch = named(yield* tab(team, team.ada), "launch");
          assert.isNull(launch.link);
          assert.isUndefined(launch.autoSync);
          assert.deepStrictEqual((yield* stateOf(team)).rows, []);
        }),
      ),
    timeout,
  );

  it.live(
    "channel_created asks Slack nothing while auto-sync is off",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          addOldChannels(team);
          yield* connectBoth(team);
          yield* expectJson(yield* setSwitch(team, team.ada, false), 200, SlackConnection);
          addNewChannel(team, {
            id: ids.launch,
            name: "launch",
            members: [],
            creator: "U0000OTH01",
          });
          const asked = team.slack.calls.filter((method) => method === "conversations.info").length;
          yield* sendEventAt(
            team,
            { type: "channel_created", channel: { id: ids.launch, name: "launch" } },
            nowSeconds() + 2,
          );
          assert.strictEqual(
            team.slack.calls.filter((method) => method === "conversations.info").length,
            asked,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "the first message from Zeke in a channel auto-sync made tells the tab Undo ended",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          addOldChannels(team);
          yield* connectBoth(team);
          const { linus } = team.slack.people;
          addNewChannel(team, {
            id: ids.launch,
            name: "launch",
            members: [linus.id],
            creator: linus.id,
          });
          yield* refresh(team);
          const launch = named(yield* tab(team, team.ada), "launch");
          const channelId = launch.link?.channel?.id ?? "";
          const send = (text: string) =>
            team
              .fetchSlack(
                channelMessagesPath(team.workspaceId, channelId),
                jsonRequest("POST", team.linus.token, {
                  clientMessageId: crypto.randomUUID(),
                  text,
                }),
              )
              .pipe(Effect.flatMap((response) => expectJson(response, 200, MessageSent)));
          const told = slackChangedFor(team).length;
          yield* send("first from zeke");
          assert.strictEqual(slackChangedFor(team).length, told + 1);
          assert.notProperty(
            named((yield* autoSyncList(team, team.ada)).synced, "launch").autoSync ?? {},
            "canUndo",
          );
          // Later ones tell nothing more.
          yield* send("second");
          yield* send("third");
          assert.strictEqual(slackChangedFor(team).length, told + 2);
        }),
      ),
    timeout,
  );
});
