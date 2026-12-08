import { assert, describe, it } from "@effect/vitest";
import {
  applySlackChannelEvent,
  disconnectSlackWorkspace,
  findLinkedChannel,
  findWorkspaceMember,
} from "@zeke/db";
import {
  endSlackChannelsReadPauseForTests,
  slackChannelsReadStateForTests,
} from "@zeke/db/testing";
import {
  Channel,
  channelArchivePath,
  ChannelList,
  InvalidWorkspaceRequest,
  type SlackChannel,
  SlackChannelLinked,
  SlackChannelNotFound,
  SlackChannelsPage,
  SlackChannelUnlinked,
  SlackLinkChoices,
  slackChannelsReloadMaxSize,
  syncedChannelArchiveRefusal,
  SlackConnectFinished,
  SlackConnection,
  slackEventsPath,
  SlackLinkNotFound,
  SlackLinkNotPrivate,
  SlackLinkTaken,
  WorkspaceActionNotAllowed,
  workspaceChannelsPath,
  WorkspaceNotFound,
  workspaceSlackChannelsPath,
  workspaceSlackLinkChoicesPath,
  workspaceSlackLinkPath,
  workspaceSlackLinksPath,
  workspaceSlackPath,
  workspaceSlackRefreshPath,
} from "@zeke/shared";
import { Effect, Option } from "effect";
import { boundaryReadersAtMost, boundaryReadersOf } from "../src/Slack.ts";
import { channelEventOf } from "../src/slack/slackRoutes.ts";
import { toChannelInput } from "../src/slack/slackChannelsRead.ts";
import { archivedChannelNotLinked } from "../src/slack/slackRefusals.ts";
import { signedEventRequest, slackEvents } from "./fakeSlack.ts";
import {
  connectUntilCode,
  connectWorkspace,
  finish,
  type SlackTeam,
  slackChangedFor,
  withSlackTeam,
} from "./slackTestTeam.ts";
import type { TestSession } from "./testBetterAuth.ts";
import { bearer, expectJson, jsonHeaders, jsonRequest, onDatabase, timeout } from "./testRoutes.ts";

/**
 * The Slack bridge's third layer against the local Postgres and the local
 * stand-in for Slack: reading the Slack workspace's channels (the public
 * ones, every connected person's private ones, who is in which, Slack's
 * rate limit), the Channels tab's route and who sees what,
 * linking to a new and to an existing channel and the link's boundary,
 * unlinking and linking again, the channel list's Slack mark, what needs
 * attention, Slack's channel events, and the logs. Channels and people are
 * invented.
 */

const ids = {
  general: "C0000GEN01",
  design: "C0000DES01",
  northwind: "C0000NOR01",
  hiring: "G0000HIR01",
  secret: "G0000SEC01",
  old: "C0000OLD01",
} as const;

/** The test team's Slack channels: Ada is in general and hiring, Linus in general, design and secret. */
const addChannels = (team: SlackTeam) => {
  const teamId = team.slack.teams.test.id;
  const { ada, linus } = team.slack.people;
  team.slack.addChannel({
    id: ids.general,
    teamId,
    name: "general",
    members: [ada.id, linus.id, "U0000OTH01"],
    messages: ["1700000000.000100", "1700000300.000200"],
  });
  team.slack.addChannel({ id: ids.design, teamId, name: "design", members: [linus.id] });
  team.slack.addChannel({
    id: ids.northwind,
    teamId,
    name: "northwind",
    isShared: true,
    members: ["U0000PAR01"],
  });
  team.slack.addChannel({
    id: ids.hiring,
    teamId,
    name: "hiring",
    isPrivate: true,
    members: [ada.id],
    messages: ["1700000500.000300"],
  });
  team.slack.addChannel({
    id: ids.secret,
    teamId,
    name: "secret",
    isPrivate: true,
    members: [linus.id],
  });
  team.slack.addChannel({ id: ids.old, teamId, name: "old", isArchived: true, members: [ada.id] });
};

const channelsOf = (team: SlackTeam, session: TestSession, query = "", cursor?: string) => {
  const search = new URLSearchParams({ query });
  if (cursor !== undefined) search.set("cursor", cursor);
  return team.fetchSlack(`${workspaceSlackChannelsPath(team.workspaceId)}?${search.toString()}`, {
    headers: bearer(session.token),
  });
};

const tab = (team: SlackTeam, session: TestSession) =>
  channelsOf(team, session).pipe(
    Effect.flatMap((response) => expectJson(response, 200, SlackChannelsPage)),
    Effect.map((page) => page.channels),
  );

const named = (rows: ReadonlyArray<SlackChannel>, name: string) => {
  const row = rows.find((entry) => entry.name === name);
  assert.isDefined(row, `no row ${name}`);
  return row;
};

const link = (
  team: SlackTeam,
  session: TestSession,
  slackChannelId: string,
  target: { readonly kind: "new" } | { readonly kind: "existing"; readonly channelId: string },
) =>
  team.fetchSlack(
    workspaceSlackLinksPath(team.workspaceId),
    jsonRequest("POST", session.token, { slackChannelId, target }),
  );

const unlink = (team: SlackTeam, session: TestSession, linkId: string) =>
  team.fetchSlack(workspaceSlackLinkPath(team.workspaceId, linkId), {
    method: "DELETE",
    headers: jsonHeaders(session.token),
  });

const channelList = (team: SlackTeam, session: TestSession) =>
  team
    .fetchSlack(workspaceChannelsPath(team.workspaceId), { headers: bearer(session.token) })
    .pipe(Effect.flatMap((response) => expectJson(response, 200, ChannelList)));

const sendEvent = (team: SlackTeam, event: Record<string, unknown>, userId?: string) =>
  Effect.gen(function* () {
    const response = yield* team.fetchSlack(
      slackEventsPath,
      yield* signedEventRequest(slackEvents.channel(team.slack.teams.test.id, event, userId)),
    );
    assert.strictEqual(response.status, 200);
  });

/**
 * Refresh from Slack as Ada: the reads go on in the background, which the
 * test rooms run before the answer. Never the hourly sweep here: it reads
 * every due workspace in the database, other test files' too.
 */
const refresh = (team: SlackTeam) =>
  team
    .fetchSlack(
      workspaceSlackRefreshPath(team.workspaceId),
      jsonRequest("POST", team.ada.token, {}),
    )
    .pipe(Effect.flatMap((response) => expectJson(response, 200, SlackConnection)));

/** Connects the workspace as Ada and Linus's own account: both read the channels. */
const connectBoth = (team: SlackTeam) =>
  Effect.gen(function* () {
    addChannels(team);
    yield* connectWorkspace(team, team.ada);
    const linus = yield* connectUntilCode(team, team.linus, team.slack.people.linus, undefined, {
      purpose: "own",
    });
    yield* expectJson(yield* finish(team, team.linus, linus.finishCode), 200, SlackConnectFinished);
  });

describe("reading Slack's channels", () => {
  it.live(
    "on connect: the public ones, each connected person's private ones, never an archived one unlinked",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          addChannels(team);
          yield* connectWorkspace(team, team.ada);
          assert.deepStrictEqual(
            (yield* tab(team, team.ada)).map((row) => row.name),
            ["design", "general", "hiring", "northwind"],
          );
          const linus = yield* connectUntilCode(
            team,
            team.linus,
            team.slack.people.linus,
            undefined,
            { purpose: "own" },
          );
          yield* finish(team, team.linus, linus.finishCode);
          const rows = yield* tab(team, team.ada);
          // A private channel only for those in it in Slack: Ada's "hiring",
          // not Linus's "secret", though Ada owns the workspace.
          assert.deepStrictEqual(
            rows.map((row) => [row.name, row.isPrivate, row.isShared, row.memberCount]),
            [
              ["design", false, false, 1],
              ["general", false, false, 3],
              ["hiring", true, false, 1],
              ["northwind", false, true, 1],
            ],
          );
          assert.isTrue(rows.every((row) => row.link === null));
          // A member sees the public channels and their own private ones; a
          // guest and an outsider nothing.
          assert.deepStrictEqual(
            (yield* tab(team, team.linus)).map((row) => [row.name, row.memberCount]),
            [
              ["design", 1],
              ["general", 3],
              ["northwind", 1],
              ["secret", null],
            ],
          );
          yield* expectJson(yield* channelsOf(team, team.mary), 403, WorkspaceActionNotAllowed);
          yield* expectJson(yield* channelsOf(team, team.eve), 404, WorkspaceNotFound);
          const connection = yield* expectJson(
            yield* team.fetchSlack(workspaceSlackPath(team.workspaceId), {
              headers: bearer(team.ada.token),
            }),
            200,
            SlackConnection,
          );
          assert.deepStrictEqual(connection.channels, { count: 4 });
          const forGuest = yield* expectJson(
            yield* team.fetchSlack(workspaceSlackPath(team.workspaceId), {
              headers: bearer(team.mary.token),
            }),
            200,
            SlackConnection,
          );
          assert.deepStrictEqual(forGuest.channels, { count: null });
        }),
      ),
    timeout,
  );

  it.live(
    "pages and searches, and refuses a long search or a bad cursor",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* connectBoth(team);
            const searched = yield* expectJson(
              yield* channelsOf(team, team.ada, "SIGN"),
              200,
              SlackChannelsPage,
            );
            assert.deepStrictEqual(
              searched.channels.map((row) => row.name),
              ["design"],
            );
            yield* expectJson(
              yield* channelsOf(team, team.ada, "x".repeat(101)),
              400,
              InvalidWorkspaceRequest,
            );
            yield* expectJson(
              yield* channelsOf(team, team.ada, "", "not a cursor!"),
              400,
              InvalidWorkspaceRequest,
            );
            // A reload asks for every row shown (`limit`), within the reload's most.
            const limited = (limit: string) =>
              team.fetchSlack(
                `${workspaceSlackChannelsPath(team.workspaceId)}?${new URLSearchParams({ query: "", limit }).toString()}`,
                { headers: bearer(team.ada.token) },
              );
            const two = yield* expectJson(yield* limited("2"), 200, SlackChannelsPage);
            assert.deepStrictEqual(
              two.channels.map((row) => row.name),
              ["design", "general"],
            );
            assert.isNotNull(two.nextCursor);
            const all = yield* expectJson(yield* limited("4"), 200, SlackChannelsPage);
            assert.strictEqual(all.channels.length, 4);
            assert.isNull(all.nextCursor);
            for (const bad of ["0", String(slackChannelsReloadMaxSize + 1), "1.5", "-3", "lots"]) {
              yield* expectJson(yield* limited(bad), 400, InvalidWorkspaceRequest);
            }
          }),
        undefined,
        { pageSize: 2 },
      ),
    timeout,
  );

  it.live(
    "goes on from its place after Slack's rate limit, and Refresh reads them again",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          addChannels(team);
          // The first person's channels wait a minute for Slack.
          team.slack.rateLimitCall("users.conversations", 1, 60);
          yield* connectWorkspace(team, team.ada);
          // Ada's own channels are not read yet: her private "hiring" is
          // not hers to see until they are.
          assert.deepStrictEqual(
            (yield* tab(team, team.ada)).map((row) => row.name),
            ["design", "general", "northwind"],
          );
          // Paused: a Refresh meanwhile reads nothing.
          yield* refresh(team);
          assert.strictEqual(
            team.slack.calls.filter((call) => call === "users.conversations").length,
            1,
          );
          yield* onDatabase(team.database, endSlackChannelsReadPauseForTests(team.workspaceId));
          const before = slackChangedFor(team).length;
          yield* refresh(team);
          assert.isAbove(slackChangedFor(team).length, before);
          assert.include(
            (yield* tab(team, team.ada)).map((row) => row.name),
            "hiring",
          );
          // The read went on from the person it had reached, not from the list.
          assert.strictEqual(
            team.slack.calls.filter((call) => call === "conversations.list").length,
            1,
          );
          assert.strictEqual(
            team.slack.calls.filter((call) => call === "users.conversations").length,
            2,
          );

          team.slack.addChannel({
            id: "C0000NEW01",
            teamId: team.slack.teams.test.id,
            name: "launch",
            members: [],
          });
          const told = slackChangedFor(team).length;
          yield* refresh(team);
          assert.include(
            (yield* tab(team, team.ada)).map((row) => row.name),
            "launch",
          );
          assert.isAbove(slackChangedFor(team).length, told);
        }),
      ),
    timeout,
  );
});

describe("someone connecting their own account", () => {
  it.live(
    "reads their own channels alone, and never restarts a read under way",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const count = (method: string) =>
            team.slack.calls.filter((call) => call === method).length;
          addChannels(team);
          // The workspace's read stops at Ada's own channels, for Slack's limit.
          team.slack.rateLimitCall("users.conversations", 1, 60);
          yield* connectWorkspace(team, team.ada);
          assert.strictEqual(count("conversations.list"), 1);
          // Linus connects while that read is under way.
          const linus = yield* connectUntilCode(
            team,
            team.linus,
            team.slack.people.linus,
            undefined,
            { purpose: "own" },
          );
          yield* expectJson(
            yield* finish(team, team.linus, linus.finishCode),
            200,
            SlackConnectFinished,
          );
          yield* onDatabase(team.database, endSlackChannelsReadPauseForTests(team.workspaceId));
          yield* refresh(team);
          // The read went on from where it was: the list was not read again.
          assert.strictEqual(count("conversations.list"), 1);
          assert.include(
            (yield* tab(team, team.linus)).map((row) => row.name),
            "secret",
          );
          // Once no read is under way, another own connection reads only that
          // person's channels.
          const listed = count("conversations.list");
          const own = count("users.conversations");
          const again = yield* connectUntilCode(
            team,
            team.linus,
            team.slack.people.linus,
            undefined,
            { purpose: "own" },
          );
          yield* expectJson(
            yield* finish(team, team.linus, again.finishCode),
            200,
            SlackConnectFinished,
          );
          assert.strictEqual(count("conversations.list"), listed);
          assert.strictEqual(count("users.conversations"), own + 1);
        }),
      ),
    timeout,
  );
});

describe("a person read replaced while it runs", () => {
  it.live(
    "starts again from their first page, never goes on with the replaced read's next page",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            addChannels(team);
            yield* connectWorkspace(team, team.ada);
            const rows = yield* tab(team, team.ada);
            yield* expectJson(
              yield* link(team, team.ada, named(rows, "general").id, { kind: "new" }),
              200,
              SlackChannelLinked,
            );
            const own = () =>
              team.slack.calls.filter((call) => call === "users.conversations").length;
            const before = own();
            // While Slack answers Linus's first page, he joins a linked
            // channel: a newer read of his own channels replaces this one.
            team.slack.afterCall("users.conversations", before + 1, () =>
              Effect.runPromise(
                onDatabase(
                  team.database,
                  applySlackChannelEvent({
                    teamId: team.slack.teams.test.id,
                    event: {
                      kind: "memberJoined",
                      slackChannelId: ids.general,
                      slackUserId: team.slack.people.linus.id,
                    },
                    eventTime: Math.floor(Date.now() / 1000),
                  }),
                ),
              ),
            );
            const linus = yield* connectUntilCode(
              team,
              team.linus,
              team.slack.people.linus,
              undefined,
              { purpose: "own" },
            );
            yield* expectJson(
              yield* finish(team, team.linus, linus.finishCode),
              200,
              SlackConnectFinished,
            );
            // His three channels are two pages: the replaced first page,
            // then the newer read's two, and not the replaced read's second.
            assert.strictEqual(own(), before + 3);
            assert.include(
              (yield* tab(team, team.linus)).map((row) => row.name),
              "secret",
            );
          }),
        undefined,
        { pageSize: 2 },
      ),
    timeout,
  );
});

describe("a read whose save is refused", () => {
  it.live(
    "gives its lease back at once: the workspace was disconnected while it ran",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          addChannels(team);
          // While Slack answers Ada's own channels, an admin disconnects.
          team.slack.afterCall("users.conversations", 1, () =>
            Effect.runPromise(
              onDatabase(
                team.database,
                Effect.gen(function* () {
                  const member = yield* findWorkspaceMember({
                    workspaceId: team.workspaceId,
                    userId: team.ada.user.id,
                  });
                  yield* disconnectSlackWorkspace(member);
                }),
              ),
            ),
          );
          yield* connectWorkspace(team, team.ada);
          assert.include(team.slack.calls, "users.conversations");
          const state = yield* onDatabase(
            team.database,
            slackChannelsReadStateForTests(team.workspaceId),
          );
          // The save found the workspace disconnected, saved nothing, and
          // left no lease behind for the next connect to wait out.
          assert.deepStrictEqual(state, { leased: false, due: true });
        }),
      ),
    timeout,
  );
});

describe("linking", () => {
  it.live(
    "to an existing channel and to new ones, with the boundary, the channel list's mark and the people told",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          yield* connectBoth(team);
          const rows = yield* tab(team, team.ada);
          const zekeGeneral = (yield* channelList(team, team.ada)).channels.find(
            (channel) => channel.isGeneral,
          );
          const told = slackChangedFor(team).length;
          const general = yield* expectJson(
            yield* link(team, team.ada, named(rows, "general").id, {
              kind: "existing",
              channelId: zekeGeneral?.id ?? "",
            }),
            200,
            SlackChannelLinked,
          );
          assert.isFalse(general.created);
          assert.strictEqual(general.channelId, zekeGeneral?.id);
          // The answer carries the row as the tab shows it now.
          assert.deepStrictEqual(general.channel?.link?.channel?.id, zekeGeneral?.id);
          assert.strictEqual(general.channel?.id, named(rows, "general").id);
          assert.strictEqual(slackChangedFor(team).length, told + 1);
          assert.include(team.slack.calls, "conversations.history");

          const forLinus = (yield* channelList(team, team.linus)).channels.find(
            (channel) => channel.isGeneral,
          );
          // Its history copy is queued: no step has run yet.
          assert.deepStrictEqual(forLinus?.slack, {
            channelName: "general",
            shared: false,
            history: { state: "copying", percent: 0, since: null },
            synced: true,
          });

          // A public Slack channel to a new channel: Linus is in it in Slack.
          const design = yield* expectJson(
            yield* link(team, team.ada, named(rows, "design").id, { kind: "new" }),
            200,
            SlackChannelLinked,
          );
          assert.isTrue(design.created);
          const linusChannels = (yield* channelList(team, team.linus)).channels;
          const created = linusChannels.find((channel) => channel.id === design.channelId);
          assert.strictEqual(created?.name, "design");
          assert.strictEqual(created?.visibility, "public");
          // An empty Slack channel: the copy's band is reserved, and its first step ends it.
          assert.deepStrictEqual(created?.slack, {
            channelName: "design",
            shared: false,
            history: { state: "copying", percent: 0, since: null },
            synced: true,
          });
          const notes = team.recordedRooms.told.filter(
            (entry) => entry.command.kind === "NotesRefreshed",
          );
          assert.isAbove(notes.length, 0);

          // A private one to a new private channel, with Ada alone.
          const hiring = yield* expectJson(
            yield* link(team, team.ada, named(rows, "hiring").id, { kind: "new" }),
            200,
            SlackChannelLinked,
          );
          const adaChannels = (yield* channelList(team, team.ada)).channels;
          assert.strictEqual(
            adaChannels.find((channel) => channel.id === hiring.channelId)?.visibility,
            "private",
          );
          assert.isUndefined(
            (yield* channelList(team, team.linus)).channels.find(
              (channel) => channel.id === hiring.channelId,
            ),
          );

          const after = yield* tab(team, team.ada);
          assert.deepStrictEqual(named(after, "general").link, {
            id: general.linkId,
            channel: { id: zekeGeneral?.id ?? "", name: "general", visibility: "public" },
            attention: null,
            history: { state: "copying", percent: 0, since: null },
          });
          // Linus sees the private link's row nowhere, and the public one's channel.
          assert.deepStrictEqual(
            (yield* tab(team, team.linus)).map((row) => row.name),
            ["design", "general", "northwind", "secret"],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "refuses members, guests, outsiders, a second link, a public target for a private channel, and bad bodies",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          yield* connectBoth(team);
          const rows = yield* tab(team, team.ada);
          const zekeGeneral = (yield* channelList(team, team.ada)).channels.find(
            (channel) => channel.isGeneral,
          );
          const calls = team.slack.calls.length;
          yield* expectJson(
            yield* link(team, team.linus, named(rows, "design").id, { kind: "new" }),
            403,
            WorkspaceActionNotAllowed,
          );
          yield* expectJson(
            yield* link(team, team.mary, named(rows, "design").id, { kind: "new" }),
            403,
            WorkspaceActionNotAllowed,
          );
          yield* expectJson(
            yield* link(team, team.eve, named(rows, "design").id, { kind: "new" }),
            404,
            WorkspaceNotFound,
          );
          // Nobody refused made Zeke call Slack.
          assert.strictEqual(team.slack.calls.length, calls);

          yield* expectJson(
            yield* link(team, team.ada, named(rows, "hiring").id, {
              kind: "existing",
              channelId: zekeGeneral?.id ?? "",
            }),
            409,
            SlackLinkNotPrivate,
          );
          yield* expectJson(
            yield* link(team, team.ada, named(rows, "general").id, {
              kind: "existing",
              channelId: zekeGeneral?.id ?? "",
            }),
            200,
            SlackChannelLinked,
          );
          yield* expectJson(
            yield* link(team, team.ada, named(rows, "general").id, { kind: "new" }),
            409,
            SlackLinkTaken,
          );
          yield* expectJson(
            yield* link(team, team.ada, named(rows, "design").id, {
              kind: "existing",
              channelId: zekeGeneral?.id ?? "",
            }),
            409,
            SlackLinkTaken,
          );
          yield* expectJson(
            yield* link(team, team.ada, crypto.randomUUID(), { kind: "new" }),
            404,
            SlackChannelNotFound,
          );
          yield* expectJson(
            yield* team.fetchSlack(
              workspaceSlackLinksPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, { slackChannelId: "x", target: { kind: "odd" } }),
            ),
            400,
            InvalidWorkspaceRequest,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "answers a private Slack channel an owner is not in as one that does not exist, before calling Slack",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          yield* connectBoth(team);
          // Linus's own "secret": Ada, the owner, is not in it in Slack.
          const secret = named(yield* tab(team, team.linus), "secret");
          const calls = team.slack.calls.length;
          // The not-found answer, word for word: no refusal says it is there.
          const refused = yield* expectJson(
            yield* link(team, team.ada, secret.id, { kind: "new" }),
            404,
            SlackChannelNotFound,
          );
          const unknown = yield* expectJson(
            yield* link(team, team.ada, crypto.randomUUID(), { kind: "new" }),
            404,
            SlackChannelNotFound,
          );
          assert.deepStrictEqual(refused, unknown);
          assert.strictEqual(team.slack.calls.length, calls);
          assert.isUndefined(
            (yield* channelList(team, team.ada)).channels.find(
              (channel) => channel.name === "secret",
            ),
          );

          // Ada leaves "hiring" in Slack: it is no longer hers to link.
          const hiring = named(yield* tab(team, team.ada), "hiring");
          team.slack.changeChannel(ids.hiring, { members: [] });
          yield* sendEvent(team, {
            type: "member_left_channel",
            user: team.slack.people.ada.id,
            channel: ids.hiring,
            channel_type: "G",
            team: team.slack.teams.test.id,
          });
          assert.isUndefined((yield* tab(team, team.ada)).find((row) => row.name === "hiring"));
          yield* expectJson(
            yield* link(team, team.ada, hiring.id, { kind: "new" }),
            404,
            SlackChannelNotFound,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "reads the boundary after the link commits; a read Slack refuses needs attention until the sweep reads it",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          yield* connectBoth(team);
          const rows = yield* tab(team, team.ada);
          const teamId = team.slack.teams.test.id;
          // When Slack answers the boundary's read, the link is already
          // committed, with no boundary yet: a message posted meanwhile is
          // held by the message layer, never lost between the two.
          let seenAtRead: { readonly boundaryTs: string | null } | undefined;
          team.slack.afterCall(
            "conversations.history",
            team.slack.calls.filter((method) => method === "conversations.history").length + 1,
            () =>
              Effect.runPromise(
                onDatabase(
                  team.database,
                  findLinkedChannel({ teamId, slackChannelId: ids.general }),
                ),
              ).then((linked) => {
                seenAtRead = linked;
              }),
          );
          yield* expectJson(
            yield* link(team, team.ada, named(rows, "general").id, { kind: "new" }),
            200,
            SlackChannelLinked,
          );
          assert.deepStrictEqual(
            seenAtRead === undefined ? undefined : { boundaryTs: seenAtRead.boundaryTs },
            { boundaryTs: null },
          );
          const general = yield* onDatabase(
            team.database,
            findLinkedChannel({ teamId, slackChannelId: ids.general }),
          );
          assert.strictEqual(general?.boundaryTs, "1700000300.000200");

          // An empty channel's boundary is zero: every message is live.
          yield* expectJson(
            yield* link(team, team.ada, named(rows, "design").id, { kind: "new" }),
            200,
            SlackChannelLinked,
          );
          const design = yield* onDatabase(
            team.database,
            findLinkedChannel({ teamId, slackChannelId: ids.design }),
          );
          assert.strictEqual(design?.boundaryTs, "0.000000");

          // Slack asks Zeke to wait: the link stands, and says it needs attention.
          team.slack.rateLimitNext("conversations.history", 30);
          const hiring = yield* expectJson(
            yield* link(team, team.ada, named(rows, "hiring").id, { kind: "new" }),
            200,
            SlackChannelLinked,
          );
          assert.isTrue(hiring.created);
          assert.strictEqual(
            named(yield* tab(team, team.ada), "hiring").link?.attention,
            "not-read",
          );
          assert.isNull(
            (yield* onDatabase(
              team.database,
              findLinkedChannel({ teamId, slackChannelId: ids.hiring }),
            ))?.boundaryTs,
          );
          // Slack's wait holds for the whole workspace: a link made meanwhile
          // and the sweep call nothing until it is over.
          const historyCalls = () =>
            team.slack.calls.filter((method) => method === "conversations.history").length;
          const before = historyCalls();
          yield* expectJson(
            yield* link(team, team.ada, named(rows, "northwind").id, { kind: "new" }),
            200,
            SlackChannelLinked,
          );
          assert.strictEqual(
            named(yield* tab(team, team.ada), "northwind").link?.attention,
            "not-read",
          );
          yield* team.slackService.sweep;
          assert.strictEqual(historyCalls(), before);
          assert.strictEqual(
            named(yield* tab(team, team.ada), "hiring").link?.attention,
            "not-read",
          );
          // Once it is over, the hourly sweep reads it again.
          yield* onDatabase(team.database, endSlackChannelsReadPauseForTests(team.workspaceId));
          const swept = yield* team.slackService.sweep;
          assert.deepInclude(swept, { workspaceId: team.workspaceId, linksChanged: false });
          assert.isNull(named(yield* tab(team, team.ada), "hiring").link?.attention);
          assert.strictEqual(
            (yield* onDatabase(
              team.database,
              findLinkedChannel({ teamId, slackChannelId: ids.hiring }),
            ))?.boundaryTs,
            "1700000500.000300",
          );
        }),
      ),
    timeout,
  );
});

describe("the link dialog's choices", () => {
  it.live(
    "come from the server for an owner or admin, never for a member, and a Slack channel not theirs is not found",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          yield* connectBoth(team);
          const rows = yield* tab(team, team.ada);
          const choices = (session: TestSession, slackChannelId: string) =>
            team.fetchSlack(workspaceSlackLinkChoicesPath(team.workspaceId, slackChannelId), {
              headers: bearer(session.token),
            });
          const forDesign = yield* expectJson(
            yield* choices(team.ada, named(rows, "design").id),
            200,
            SlackLinkChoices,
          );
          assert.deepStrictEqual(
            forDesign.channels.map((channel) => [channel.name, channel.visibility]),
            [["general", "public"]],
          );
          assert.isAbove(forDesign.channels[0]?.memberCount ?? 0, 0);
          // A private Slack channel: none of Ada's channels is private.
          assert.deepStrictEqual(
            (yield* expectJson(
              yield* choices(team.ada, named(rows, "hiring").id),
              200,
              SlackLinkChoices,
            )).channels,
            [],
          );
          yield* expectJson(
            yield* choices(team.linus, named(rows, "design").id),
            403,
            WorkspaceActionNotAllowed,
          );
          // Linus's own private channel is not Ada's: the not-found answer.
          const secret = named(yield* tab(team, team.linus), "secret");
          yield* expectJson(yield* choices(team.ada, secret.id), 404, SlackChannelNotFound);
          yield* expectJson(yield* choices(team.ada, "not-an-id"), 404, SlackChannelNotFound);
        }),
      ),
    timeout,
  );
});

describe("unlinking", () => {
  it.live(
    "keeps the channel, takes the mark away, and linking the same two again reuses the link",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          yield* connectBoth(team);
          const rows = yield* tab(team, team.ada);
          const made = yield* expectJson(
            yield* link(team, team.ada, named(rows, "design").id, { kind: "new" }),
            200,
            SlackChannelLinked,
          );
          yield* expectJson(
            yield* unlink(team, team.linus, made.linkId),
            403,
            WorkspaceActionNotAllowed,
          );
          const told = slackChangedFor(team).length;
          const ended = yield* expectJson(
            yield* unlink(team, team.grace, made.linkId),
            200,
            SlackChannelUnlinked,
          );
          assert.strictEqual(ended.channelId, made.channelId);
          assert.isNull(ended.channel?.link);
          assert.strictEqual(slackChangedFor(team).length, told + 1);
          // A private channel the admin who unlinks is not in is not named.
          const hiring = yield* expectJson(
            yield* link(team, team.ada, named(rows, "hiring").id, { kind: "new" }),
            200,
            SlackChannelLinked,
          );
          const hidden = yield* expectJson(
            yield* unlink(team, team.grace, hiring.linkId),
            200,
            SlackChannelUnlinked,
          );
          assert.isNull(hidden.channelId);
          // Grace is not in "hiring" in Slack: the row is no longer hers to see.
          assert.isNull(hidden.channel);
          yield* expectJson(yield* unlink(team, team.ada, made.linkId), 404, SlackLinkNotFound);
          // Without the JSON content type, a page on another site could send it.
          const plain = yield* team.fetchSlack(
            workspaceSlackLinkPath(team.workspaceId, made.linkId),
            {
              method: "DELETE",
              headers: bearer(team.ada.token),
            },
          );
          assert.notStrictEqual(plain.status, 200);

          const kept = (yield* channelList(team, team.ada)).channels.find(
            (channel) => channel.id === made.channelId,
          );
          assert.strictEqual(kept?.name, "design");
          assert.isNull(kept?.slack);
          assert.isNull(named(yield* tab(team, team.ada), "design").link);

          const again = yield* expectJson(
            yield* link(team, team.ada, named(rows, "design").id, {
              kind: "existing",
              channelId: made.channelId,
            }),
            200,
            SlackChannelLinked,
          );
          assert.strictEqual(again.linkId, made.linkId);
        }),
      ),
    timeout,
  );
});

/** Whether the room's last `SlackChanged` said a link changed. */
const lastLinksChanged = (team: SlackTeam) => {
  const last = slackChangedFor(team).at(-1)?.command;
  return last?.kind === "SlackChanged" ? last.linksChanged : undefined;
};

/** Ada and Linus connected; "design" (Linus's, public) linked to a new public channel. */
const linkDesign = (team: SlackTeam) =>
  Effect.gen(function* () {
    yield* connectBoth(team);
    const made = yield* expectJson(
      yield* link(team, team.ada, named(yield* tab(team, team.ada), "design").id, {
        kind: "new",
      }),
      200,
      SlackChannelLinked,
    );
    assert.isTrue(lastLinksChanged(team));
    assert.deepStrictEqual(
      (yield* channelList(team, team.ada)).channels.find((channel) => channel.id === made.channelId)
        ?.slack,
      {
        channelName: "design",
        shared: false,
        history: { state: "copying", percent: 0, since: null },
        synced: true,
      },
    );
    return made;
  });

/** The link is off, its channel kept unmarked, and only Linus, in it in Slack, sees why. */
const assertUnlinked = (team: SlackTeam, channelId: string) =>
  Effect.gen(function* () {
    assert.isTrue(lastLinksChanged(team));
    const kept = (yield* channelList(team, team.ada)).channels.find(
      (channel) => channel.id === channelId,
    );
    assert.strictEqual(kept?.name, "design");
    assert.isNull(kept?.slack);
    assert.notInclude(
      (yield* tab(team, team.ada)).map((row) => row.name),
      "design",
    );
    const linus = named(yield* tab(team, team.linus), "design");
    assert.isTrue(linus.isPrivate);
    assert.isNull(linus.link);
    assert.strictEqual(linus.unlinkedReason, "now-private");
  });

/** Not even an owner in it in Slack can link it to that public channel again. */
const assertNotLinkablePublicly = (team: SlackTeam, channelId: string) =>
  Effect.gen(function* () {
    team.slack.changeChannel(ids.design, {
      members: [team.slack.people.linus.id, team.slack.people.ada.id],
    });
    yield* refresh(team);
    const ada = named(yield* tab(team, team.ada), "design");
    assert.isTrue(ada.isPrivate);
    yield* expectJson(
      yield* link(team, team.ada, ada.id, { kind: "existing", channelId }),
      409,
      SlackLinkNotPrivate,
    );
  });

describe("an archived channel and Slack", () => {
  it.live(
    "refuses archiving a synced channel, and linking an archived one, each saying why",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const made = yield* linkDesign(team);
          const archivePath = channelArchivePath(team.workspaceId, made.channelId);
          const synced = yield* expectJson(
            yield* team.fetchSlack(
              archivePath,
              jsonRequest("PUT", team.ada.token, { archived: true }),
            ),
            403,
            WorkspaceActionNotAllowed,
          );
          assert.strictEqual(synced.message, syncedChannelArchiveRefusal);

          yield* expectJson(yield* unlink(team, team.ada, made.linkId), 200, SlackChannelUnlinked);
          yield* expectJson(
            yield* team.fetchSlack(
              archivePath,
              jsonRequest("PUT", team.ada.token, { archived: true }),
            ),
            200,
            Channel,
          );
          const relinked = yield* expectJson(
            yield* link(team, team.ada, named(yield* tab(team, team.ada), "design").id, {
              kind: "existing",
              channelId: made.channelId,
            }),
            403,
            WorkspaceActionNotAllowed,
          );
          assert.strictEqual(relinked.message, archivedChannelNotLinked.message);
        }),
      ),
    timeout,
  );
});

describe("a linked Slack channel made private", () => {
  it.live("is unlinked by Slack's message that says so, and the apps reload their channels", () =>
    withSlackTeam((team) =>
      Effect.gen(function* () {
        const made = yield* linkDesign(team);
        // A member joining says nothing changed of the links.
        yield* sendEvent(team, {
          type: "member_joined_channel",
          user: team.slack.people.ada.id,
          channel: ids.design,
          channel_type: "C",
          team: team.slack.teams.test.id,
        });
        assert.isFalse(lastLinksChanged(team));
        yield* sendEvent(team, {
          type: "member_left_channel",
          user: team.slack.people.ada.id,
          channel: ids.design,
          channel_type: "C",
          team: team.slack.teams.test.id,
        });
        team.slack.changeChannel(ids.design, { isPrivate: true });
        yield* sendEvent(
          team,
          {
            type: "message",
            subtype: "channel_convert_to_private",
            channel: ids.design,
            channel_type: "group",
            user: team.slack.people.linus.id,
            text: "made this channel *private*.",
            ts: "1700000950.000100",
          },
          team.slack.people.linus.id,
        );
        yield* assertUnlinked(team, made.channelId);
        yield* assertNotLinkablePublicly(team, made.channelId);
      }),
    ),
  );

  it.live("is unlinked by the next read that finds it private", () =>
    withSlackTeam((team) =>
      Effect.gen(function* () {
        const made = yield* linkDesign(team);
        team.slack.changeChannel(ids.design, { isPrivate: true });
        yield* refresh(team);
        yield* assertUnlinked(team, made.channelId);
        yield* assertNotLinkablePublicly(team, made.channelId);
      }),
    ),
  );

  it.live("turns public again only once a read confirms Slack's message that it did", () =>
    withSlackTeam((team) =>
      Effect.gen(function* () {
        const made = yield* linkDesign(team);
        team.slack.changeChannel(ids.design, { isPrivate: true });
        yield* refresh(team);
        yield* assertUnlinked(team, made.channelId);
        const madePublic = {
          type: "message",
          subtype: "channel_convert_to_public",
          channel: ids.design,
          channel_type: "channel",
          user: team.slack.people.linus.id,
          text: "made this channel public.",
          ts: "1700000960.000100",
        };
        // The message alone shows Ada nothing: the read finds it still private.
        yield* sendEvent(team, madePublic, team.slack.people.linus.id);
        assert.notInclude(
          (yield* tab(team, team.ada)).map((row) => row.name),
          "design",
        );
        team.slack.changeChannel(ids.design, { isPrivate: false });
        yield* sendEvent(
          team,
          { ...madePublic, ts: "1700000961.000100" },
          team.slack.people.linus.id,
        );
        const shown = named(yield* tab(team, team.ada), "design");
        assert.isFalse(shown.isPrivate);
        assert.isNull(shown.link);
      }),
    ),
  );
});

describe("the boundary's read", () => {
  it("starts further along the accounts each hour, so the sweep's retry tries others", () => {
    const accounts = ["a", "b", "c", "d", "e"];
    assert.deepStrictEqual(boundaryReadersOf(accounts, 0), ["a", "b", "c"]);
    assert.deepStrictEqual(boundaryReadersOf(accounts, 1), ["d", "e", "a"]);
    assert.deepStrictEqual(boundaryReadersOf(accounts, 2), ["b", "c", "d"]);
    // A few accounts are all tried every time.
    assert.deepStrictEqual(boundaryReadersOf(["a", "b"], 7), ["b", "a"]);
    assert.deepStrictEqual(boundaryReadersOf([], 3), []);
  });

  it.live("tries a few connected accounts at most, and leaves the rest to the sweep", () =>
    withSlackTeam((team) =>
      Effect.gen(function* () {
        yield* connectBoth(team);
        const teamId = team.slack.teams.test.id;
        for (const [session, id] of [
          [team.grace, "U0000GRB01"],
          [team.mary, "U0000MAR01"],
        ] as const) {
          const own = yield* connectUntilCode(team, session, { id, teamId }, undefined, {
            purpose: "own",
          });
          yield* expectJson(
            yield* finish(team, session, own.finishCode),
            200,
            SlackConnectFinished,
          );
        }
        // Four connected accounts, none in "northwind", and Slack refuses each.
        team.slack.refuseCalls("conversations.history", "not_in_channel");
        const before = team.slack.calls.filter((call) => call === "conversations.history").length;
        yield* expectJson(
          yield* link(team, team.ada, named(yield* tab(team, team.ada), "northwind").id, {
            kind: "new",
          }),
          200,
          SlackChannelLinked,
        );
        assert.strictEqual(
          team.slack.calls.filter((call) => call === "conversations.history").length - before,
          boundaryReadersAtMost,
        );
        assert.strictEqual(
          named(yield* tab(team, team.ada), "northwind").link?.attention,
          "not-read",
        );
      }),
    ),
  );
});

/** A channel event in its envelope, for reading alone. */
const envelope = (event: Record<string, unknown>) =>
  slackEvents.channel("T0000TEST1", event, "U0000ADA01");

describe("Slack's channel events", () => {
  it.live(
    "keep the rows in step, and a link needs attention when nobody connected is in it, or it is archived or deleted",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          yield* connectBoth(team);
          const rows = yield* tab(team, team.ada);
          yield* link(team, team.ada, named(rows, "design").id, { kind: "new" });
          yield* link(team, team.ada, named(rows, "hiring").id, { kind: "new" });
          yield* link(team, team.ada, named(rows, "northwind").id, { kind: "new" });
          const attention = (name: string) =>
            tab(team, team.ada).pipe(Effect.map((list) => named(list, name).link?.attention));
          assert.isNull(yield* attention("design"));
          assert.strictEqual(yield* attention("northwind"), "no-member");

          // Linus, the only one connected in "design", leaves it. Slack's
          // own list says so too: the leave reads his channels again.
          const told = slackChangedFor(team).length;
          team.slack.changeChannel(ids.design, { members: [] });
          yield* sendEvent(team, {
            type: "member_left_channel",
            user: team.slack.people.linus.id,
            channel: ids.design,
            channel_type: "C",
            team: team.slack.teams.test.id,
          });
          assert.strictEqual(yield* attention("design"), "no-member");
          assert.strictEqual(slackChangedFor(team).length, told + 1);
          team.slack.changeChannel(ids.design, { members: [team.slack.people.linus.id] });
          yield* sendEvent(team, {
            type: "member_joined_channel",
            user: team.slack.people.linus.id,
            channel: ids.design,
            channel_type: "C",
            team: team.slack.teams.test.id,
          });
          assert.isNull(yield* attention("design"));
          // `channel_left` names nobody: it is the authorizing person who left.
          team.slack.changeChannel(ids.design, { members: [] });
          yield* sendEvent(
            team,
            { type: "channel_left", channel: ids.design },
            team.slack.people.linus.id,
          );
          assert.strictEqual(yield* attention("design"), "no-member");

          // A private channel's archive comes as a message subtype.
          team.slack.changeChannel(ids.hiring, { isArchived: true });
          yield* sendEvent(team, {
            type: "message",
            subtype: "group_archive",
            channel: ids.hiring,
            ts: "1700000900.000100",
            user: team.slack.people.ada.id,
          });
          assert.strictEqual(yield* attention("hiring"), "archived");
          // An unarchive starts a read, which Slack's own answer settles.
          team.slack.changeChannel(ids.hiring, { isArchived: false });
          yield* sendEvent(team, {
            type: "message",
            subtype: "group_unarchive",
            channel: ids.hiring,
            ts: "1700000901.000100",
            user: team.slack.people.ada.id,
          });
          assert.isNull(yield* attention("hiring"));
          team.slack.changeChannel(ids.hiring, { name: "recruiting" });
          yield* sendEvent(team, {
            type: "group_rename",
            channel: { id: ids.hiring, name: "recruiting", created: 1_360_782_804 },
          });
          const renamed = (yield* tab(team, team.ada)).find(
            (row) => row.link?.channel?.name === "hiring",
          );
          assert.strictEqual(renamed?.name, "recruiting");

          // Sharing a private channel gives it a new id; the link follows.
          team.slack.removeChannel(ids.hiring);
          team.slack.addChannel({
            id: "C0000HIR01",
            teamId: team.slack.teams.test.id,
            name: "recruiting",
            isPrivate: true,
            isShared: true,
            members: [team.slack.people.ada.id],
          });
          yield* sendEvent(team, {
            type: "channel_id_changed",
            old_channel_id: ids.hiring,
            new_channel_id: "C0000HIR01",
            event_ts: "1612206778.000000",
          });
          const shared = named(yield* tab(team, team.ada), "recruiting");
          assert.isTrue(shared.isShared);
          assert.isNull(shared.link?.attention);

          yield* sendEvent(team, { type: "channel_deleted", channel: ids.design });
          assert.strictEqual(yield* attention("design"), "deleted");
        }),
      ),
    timeout,
  );

  it.live("are read from the documented shapes, and anything else is none", () =>
    Effect.sync(() => {
      const unshared = channelEventOf(
        envelope({ type: "channel_unshared", channel: "C0000NOR01", is_ext_shared: false }),
      );
      assert.deepStrictEqual(Option.getOrUndefined(unshared), {
        kind: "shared",
        slackChannelId: "C0000NOR01",
        shared: false,
      });
      assert.isTrue(
        Option.isNone(channelEventOf(envelope({ type: "reaction_added", reaction: "thumbsup" }))),
      );
      // A private channel's events say so; a public channel's never do.
      const read = (event: Record<string, unknown>) =>
        Option.getOrUndefined(channelEventOf(envelope(event)));
      assert.deepStrictEqual(
        read({ type: "group_rename", channel: { id: "C0000DES01", name: "design-team" } }),
        { kind: "renamed", slackChannelId: "C0000DES01", name: "design-team", inPrivate: true },
      );
      assert.deepStrictEqual(
        read({ type: "channel_rename", channel: { id: "C0000DES01", name: "design-team" } }),
        { kind: "renamed", slackChannelId: "C0000DES01", name: "design-team", inPrivate: false },
      );
      assert.deepStrictEqual(read({ type: "group_deleted", channel: "C0000DES01" }), {
        kind: "deleted",
        slackChannelId: "C0000DES01",
        inPrivate: true,
      });
      assert.deepStrictEqual(read({ type: "group_left", channel: "C0000DES01" }), {
        kind: "memberLeft",
        slackChannelId: "C0000DES01",
        slackUserId: "U0000ADA01",
        inPrivate: true,
      });
      assert.deepStrictEqual(
        read({ type: "message", subtype: "group_archive", channel: "C0000DES01" }),
        { kind: "archived", slackChannelId: "C0000DES01", archived: true, inPrivate: true },
      );
      assert.deepStrictEqual(
        read({ type: "message", subtype: "channel_unarchive", channel: "C0000DES01" }),
        { kind: "archived", slackChannelId: "C0000DES01", archived: false, inPrivate: false },
      );
      const converted = channelEventOf(
        envelope({
          type: "message",
          subtype: "channel_convert_to_private",
          channel: "C0000DES01",
          channel_type: "group",
          user: "U0000ADA01",
          text: "made this channel *private*.",
          ts: "1700000950.000100",
        }),
      );
      assert.deepStrictEqual(Option.getOrUndefined(converted), {
        kind: "madePrivate",
        slackChannelId: "C0000DES01",
      });
      const madePublic = channelEventOf(
        envelope({
          type: "message",
          subtype: "channel_convert_to_public",
          channel: "C0000DES01",
          channel_type: "channel",
          user: "U0000ADA01",
          text: "made this channel public.",
          ts: "1700000960.000100",
        }),
      );
      assert.deepStrictEqual(Option.getOrUndefined(madePublic), {
        kind: "madePublic",
        slackChannelId: "C0000DES01",
      });
      assert.isTrue(
        Option.isNone(
          channelEventOf(envelope({ type: "message", text: "Hello", channel: "C0000GEN01" })),
        ),
      );
      assert.isTrue(Option.isNone(toChannelInput({ id: "D0000IM001", is_im: true })));
      const input = toChannelInput({
        id: "C0000NOR01",
        name: "northwind",
        is_private: false,
        is_shared: true,
        is_ext_shared: false,
        is_pending_ext_shared: true,
        num_members: 7,
        created: 1_800_000_000,
        creator: "U0000ADA01",
      });
      assert.deepStrictEqual(Option.getOrUndefined(input), {
        slackChannelId: "C0000NOR01",
        name: "northwind",
        isPrivate: false,
        isShared: true,
        isArchived: false,
        memberCount: 7,
        createdSeconds: 1_800_000_000,
        creatorSlackUserId: "U0000ADA01",
      });
    }),
  );
});

describe("the logs of the channels and links", () => {
  it.live("hold no channel name, Slack id, Zeke id or token", () =>
    withSlackTeam((team) =>
      Effect.gen(function* () {
        addChannels(team);
        team.slack.rateLimitCall("conversations.list", 1, 120);
        yield* connectWorkspace(team, team.ada);
        yield* onDatabase(team.database, endSlackChannelsReadPauseForTests(team.workspaceId));
        team.slack.failNext("users.conversations");
        yield* refresh(team);
        yield* refresh(team);
        const rows = yield* tab(team, team.ada);
        yield* link(team, team.ada, named(rows, "general").id, { kind: "new" });
        yield* sendEvent(team, { type: "channel_deleted", channel: ids.general });
        const logs = team.logLines.join("\n");
        assert.isAbove(team.logLines.length, 0);
        const secrets = [
          ...team.slack.issuedTokens(),
          ...Object.values(ids),
          "general",
          "hiring",
          "northwind",
          team.slack.teams.test.id,
          team.workspaceId,
          team.ada.user.id,
        ];
        for (const secret of secrets) {
          assert.notInclude(logs, secret);
        }
      }),
    ),
  );
});
