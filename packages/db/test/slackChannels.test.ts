import { assert, describe, it } from "@effect/vitest";
import { and, eq, isNull, type SQL, sql } from "drizzle-orm";
import { Deferred, Effect, Fiber } from "effect";
import { channelListQuery } from "../src/channels.ts";
import { Database, drizzleOf, inTransaction, toDatabaseError } from "../src/Database.ts";
import {
  addChannelMember,
  applySlackChannelEvent,
  ChannelArchived,
  ChannelSyncedWithSlack,
  claimSlackChannelsRead,
  countSlackChannels,
  createChannel,
  createWorkspace,
  disconnectOwnSlackAccount,
  disconnectSlackWorkspace,
  endSlackChannelsRead,
  findChannelAccess,
  findLinkedChannel,
  recordSkippedSlackMessage,
  findSlackChannelRow,
  findSlackLinkToRead,
  findWorkspaceMember,
  finishSlackConnect,
  holdSlackConnectResult,
  leaveWorkspace,
  linkSlackChannel,
  listChannelsOf,
  nextSlackChannelsPersonRead,
  releaseSlackChannelsRead,
  saveSlackChannelsPersonPage,
  listDueSlackChannelsReads,
  listPublicChannels,
  listSlackChannels,
  listSlackLinkChoices,
  listSlackLinksToRead,
  markSlackAccountDead,
  markSlackAppUninstalled,
  markSlackLinkBoundaryFailed,
  markSlackTokensRevoked,
  NoChannelAccess,
  pauseSlackChannelsRead,
  pauseSlackLinkBoundaryReads,
  requestSlackChannelsRefresh,
  saveSlackChannelsListPage,
  saveSlackChannelsMemberPage,
  saveSlackLinkBoundary,
  sendMessage,
  sendSlackMessage,
  setChannelArchived,
  skipSlackChannelsMember,
  SlackChannelMissing,
  type SlackChannelEvent,
  type SlackChannelInput,
  SlackLinkMissing,
  SlackLinkNotPrivate,
  SlackLinkTaken,
  spendSlackConnectState,
  startConversation,
  startSlackConnectAttempt,
  unlinkSlackChannel,
  WorkspaceRoleNotAllowed,
} from "../src/index.ts";
import {
  channels,
  messages,
  slackAccounts,
  slackChannelDepartures,
  slackChannelMembers,
  slackChannelPersonReads,
  slackChannelReads,
  slackChannels,
  slackLinks,
  type WorkspaceRole,
} from "../src/schema.ts";
import {
  countSlackChannelsStatement,
  markPersonReadDue,
  restartChannelsRead,
} from "../src/slack/slackChannels.ts";
import { lockSlackOf } from "../src/slack/slackLock.ts";
import {
  addWorkspaceMemberForTests,
  setChannelArchivedForTests,
  slackMessageMapForTests,
} from "../src/testing.ts";
import {
  atLocalDatabase,
  analyzePlanDatabase,
  atPlanDatabase,
  insertUser,
  planTestTimeout,
  timeout,
} from "./testDatabase.ts";

/**
 * The channels read from Slack and their links to Zeke's channels,
 * against the real local Postgres: the read's two phases and its end,
 * the Channels tab's pages and who sees which rows, linking to a new and
 * to an existing channel and their rules, unlinking and linking again,
 * what needs attention, the channel events, disconnecting, and
 * `findLinkedChannel`. Slack ids are invented, and each test makes its own
 * Slack team.
 */

const newTeamId = () => `T0TEST${crypto.randomUUID().slice(0, 8).toUpperCase()}`;

const fakeToken = {
  ciphertext: new Uint8Array([7, 7, 7]),
  iv: new Uint8Array(12).fill(7),
  keyVersion: 1,
};

/** A team (owner, admin, member, guest) whose workspace is connected to a new Slack team. */
const makeTeam = Effect.gen(function* () {
  const owner = yield* insertUser("Owner");
  const workspace = yield* createWorkspace({ name: "Team", userId: owner });
  const add = (name: string, role: WorkspaceRole) =>
    Effect.gen(function* () {
      const userId = yield* insertUser(name);
      yield* addWorkspaceMemberForTests({ workspaceId: workspace.id, userId, role });
      return userId;
    });
  const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
  const teamId = newTeamId();
  const connect = (userId: string, slackUserId: string, purpose: "workspace" | "own") =>
    Effect.gen(function* () {
      const stateHash = `state-${crypto.randomUUID()}`;
      yield* startSlackConnectAttempt(yield* memberOf(userId), {
        purpose,
        desktopBuild: "development",
        stateHash,
      });
      const spent = yield* spendSlackConnectState(stateHash);
      const finishCodeHash = `finish-${crypto.randomUUID()}`;
      yield* holdSlackConnectResult(spent?.attemptId ?? "", {
        slackTeamId: teamId,
        slackTeamName: "Example Team",
        slackUserId,
        scopes: "channels:read,groups:read",
        token: fakeToken,
        finishCodeHash,
      });
      return yield* finishSlackConnect(yield* memberOf(userId), finishCodeHash);
    });
  const admin = yield* add("Admin", "admin");
  const member = yield* add("Member", "member");
  const guest = yield* add("Guest", "guest");
  yield* connect(owner, "U0000OWN01", "workspace");
  return { owner, admin, member, guest, workspaceId: workspace.id, teamId, add, memberOf, connect };
});

type Team = Effect.Success<typeof makeTeam>;

const channel = (
  slackChannelId: string,
  name: string,
  fields: Partial<SlackChannelInput> = {},
): SlackChannelInput => ({
  slackChannelId,
  name,
  isPrivate: false,
  isShared: false,
  isArchived: false,
  memberCount: null,
  ...fields,
});

const claim = (team: Team) =>
  Effect.gen(function* () {
    const lease = yield* claimSlackChannelsRead({ workspaceId: team.workspaceId, seconds: 60 });
    assert.isDefined(lease);
    return lease;
  });

/**
 * A whole read: the `list` phase from `listed`, then each person's
 * channels from `members`, then its end.
 */
const read = (
  team: Team,
  listed: ReadonlyArray<SlackChannelInput>,
  members: ReadonlyArray<readonly [string, ReadonlyArray<SlackChannelInput>]>,
) =>
  Effect.gen(function* () {
    const lease = yield* claim(team);
    let linksChanged = false;
    const listPage = yield* saveSlackChannelsListPage({
      lease,
      channels: listed,
      nextCursor: null,
    });
    assert.isTrue(listPage.saved);
    linksChanged ||= listPage.linksChanged;
    for (const [slackUserId, own] of members) {
      const page = yield* saveSlackChannelsMemberPage({
        lease,
        slackUserId,
        channels: own,
        nextCursor: null,
      });
      assert.isTrue(page.saved);
      linksChanged ||= page.linksChanged;
    }
    assert.isTrue(yield* endSlackChannelsRead({ lease }));
    return { linksChanged };
  });

/** The link `linkId`'s activation now, which a boundary read names. */
const activationOf = (linkId: string) =>
  Effect.gen(function* () {
    const [row] = yield* drizzleOf(yield* Database)
      .select({ activation: slackLinks.activation })
      .from(slackLinks)
      .where(eq(slackLinks.id, linkId));
    assert.isDefined(row);
    return row.activation;
  });

/** `actor` adds `userId` to channel `channelId`. */
const addToChannel = (team: Team, actor: string, channelId: string, userId: string) =>
  Effect.gen(function* () {
    const access = yield* findChannelAccess(yield* team.memberOf(actor), channelId);
    yield* addChannelMember(access, userId);
  });

const tabOf = (team: Team, userId: string, query = "") =>
  Effect.gen(function* () {
    const page = yield* listSlackChannels(yield* team.memberOf(userId), {
      query,
      after: null,
      limit: 100,
    });
    return page.channels;
  });

const rowNamed = <Row extends { readonly name: string }>(
  rows: ReadonlyArray<Row>,
  name: string,
) => {
  const row = rows.find((entry) => entry.name === name);
  assert.isDefined(row, `no row ${name}`);
  return row as Row;
};

/** The usual Slack workspace: a public channel, a private one Ada is in, a shared one. */
const readUsual = (team: Team) =>
  read(
    team,
    [
      channel("C0000GEN01", "general", { memberCount: 12 }),
      channel("C0000DES01", "design", { memberCount: 4 }),
      channel("C0000NOR01", "northwind", { isShared: true, memberCount: 30 }),
    ],
    [
      [
        "U0000OWN01",
        [
          channel("C0000GEN01", "general"),
          channel("C0000DES01", "design"),
          channel("G0000HIR01", "hiring", { isPrivate: true }),
        ],
      ],
    ],
  );

describe("reading the channels", () => {
  it.live(
    "keeps the listed and the people's channels, private ones and who is in which",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* team.connect(team.member, "U0000MEM01", "own");
          yield* read(
            team,
            [channel("C0000GEN01", "general", { memberCount: 12 })],
            [
              ["U0000MEM01", [channel("G0000SEC01", "secret", { isPrivate: true })]],
              [
                "U0000OWN01",
                [
                  channel("C0000GEN01", "general"),
                  channel("G0000HIR01", "hiring", { isPrivate: true }),
                ],
              ],
            ],
          );
          const rows = yield* tabOf(team, team.owner);
          // A private channel is listed only for someone in it in Slack,
          // through their own account: the owner's "hiring", not the
          // member's "secret".
          assert.deepStrictEqual(
            rows.map((row) => [row.name, row.isPrivate, row.memberCount]),
            [
              ["general", false, 12],
              ["hiring", true, null],
            ],
          );
          assert.strictEqual(yield* countSlackChannels(yield* team.memberOf(team.owner)), 2);
          assert.deepStrictEqual(
            (yield* tabOf(team, team.member)).map((row) => row.name),
            ["general", "secret"],
          );
          assert.strictEqual(yield* countSlackChannels(yield* team.memberOf(team.member)), 2);
        }),
      ),
    timeout,
  );

  it.live(
    "marks what a complete read did not see as gone, and nothing when someone was skipped",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* readUsual(team);
          yield* requestSlackChannelsRefresh(yield* team.memberOf(team.owner));
          // A read that could not read the owner's channels hides nothing.
          const lease = yield* claim(team);
          yield* saveSlackChannelsListPage({
            lease,
            channels: [channel("C0000GEN01", "general")],
            nextCursor: null,
          });
          yield* skipSlackChannelsMember({ lease, slackUserId: "U0000OWN01" });
          yield* endSlackChannelsRead({ lease });
          assert.strictEqual((yield* tabOf(team, team.owner)).length, 4);

          yield* requestSlackChannelsRefresh(yield* team.memberOf(team.owner));
          yield* read(
            team,
            [channel("C0000GEN01", "general")],
            [["U0000OWN01", [channel("C0000GEN01", "general")]]],
          );
          assert.deepStrictEqual(
            (yield* tabOf(team, team.owner)).map((row) => row.name),
            ["general"],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "goes on from its place, saves nothing without its lease, and pauses for Slack",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const lease = yield* claim(team);
          assert.isUndefined(
            yield* claimSlackChannelsRead({ workspaceId: team.workspaceId, seconds: 60 }),
          );
          yield* saveSlackChannelsListPage({
            lease,
            channels: [channel("C0000GEN01", "general")],
            nextCursor: "page-2",
          });
          yield* pauseSlackChannelsRead({ lease, seconds: 120 });
          assert.isFalse(
            (yield* saveSlackChannelsListPage({ lease, channels: [], nextCursor: null })).saved,
          );
          assert.isUndefined(
            yield* claimSlackChannelsRead({ workspaceId: team.workspaceId, seconds: 60 }),
          );
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle
            .update(slackChannelReads)
            .set({ pausedUntil: null })
            .where(eq(slackChannelReads.workspaceId, team.workspaceId));
          const again = yield* claim(team);
          assert.strictEqual(again.phase, "list");
          assert.strictEqual(again.cursor, "page-2");
          assert.strictEqual(again.readId, lease.readId);
          const due = yield* listDueSlackChannelsReads({ limit: 1000 });
          assert.notInclude(due, team.workspaceId);
        }),
      ),
    timeout,
  );
});

describe("the Channels tab", () => {
  it.live(
    "pages by name, searches, and is not for guests",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* readUsual(team);
          const owner = yield* team.memberOf(team.owner);
          const first = yield* listSlackChannels(owner, { query: "", after: null, limit: 2 });
          assert.deepStrictEqual(
            first.channels.map((row) => row.name),
            ["design", "general"],
          );
          const second = yield* listSlackChannels(owner, {
            query: "",
            after: first.next,
            limit: 2,
          });
          assert.deepStrictEqual(
            second.channels.map((row) => row.name),
            ["hiring", "northwind"],
          );
          assert.isNull(second.next);
          assert.deepStrictEqual(
            (yield* tabOf(team, team.owner, "SIGN")).map((row) => row.name),
            ["design"],
          );
          assert.isTrue(rowNamed(second.channels, "northwind").isShared);
          const refused = yield* listSlackChannels(yield* team.memberOf(team.guest), {
            query: "",
            after: null,
            limit: 10,
          }).pipe(Effect.flip);
          assert.instanceOf(refused, WorkspaceRoleNotAllowed);
          assert.isNull(yield* countSlackChannels(yield* team.memberOf(team.guest)));
        }),
      ),
    timeout,
  );
});

describe("linking", () => {
  it.live(
    "to a new channel: named after Slack's, private for a private one, with the connected people in it",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* team.connect(team.member, "U0000MEM01", "own");
          yield* team.connect(team.guest, "U0000GUE01", "own");
          yield* read(
            team,
            [],
            [
              ["U0000GUE01", [channel("G0000HIR01", "Hiring Team", { isPrivate: true })]],
              ["U0000MEM01", [channel("G0000HIR01", "Hiring Team", { isPrivate: true })]],
              ["U0000OWN01", [channel("G0000HIR01", "Hiring Team", { isPrivate: true })]],
            ],
          );
          const owner = yield* team.memberOf(team.owner);
          const hiring = rowNamed(yield* tabOf(team, team.owner), "Hiring Team");
          const made = yield* linkSlackChannel(owner, {
            slackChannelRowId: hiring.id,
            target: { kind: "new" },
          });
          assert.isTrue(made.created);
          assert.strictEqual(made.visibility, "private");
          assert.sameMembers([...made.addedUserIds], [team.owner, team.member]);
          const listed = yield* listChannelsOf(owner);
          const created = listed.find((entry) => entry.id === made.channelId);
          assert.strictEqual(created?.name, "hiring-team");
          assert.strictEqual(created?.visibility, "private");
          // Its history copy waits for the boundary the server reads next.
          assert.deepStrictEqual(created?.slack, {
            channelName: "Hiring Team",
            shared: false,
            history: { state: "copying", percent: 0, since: null },
            synced: true,
          });
          assert.isNull(listed.find((entry) => entry.isGeneral)?.slack);

          // The link commits with no boundary: the server reads it next.
          const [link] = yield* drizzleOf(yield* Database)
            .select({ boundaryTs: slackLinks.boundaryTs, status: slackLinks.status })
            .from(slackLinks)
            .where(eq(slackLinks.id, made.linkId));
          assert.deepStrictEqual(link, { boundaryTs: null, status: "active" });
          const unread = yield* findLinkedChannel({
            teamId: team.teamId,
            slackChannelId: "G0000HIR01",
          });
          assert.isNull(unread?.boundaryTs);
          assert.isTrue(
            yield* saveSlackLinkBoundary({
              workspaceId: team.workspaceId,
              linkId: made.linkId,
              activation: yield* activationOf(made.linkId),
              boundaryTs: "1700000000.000100",
            }),
          );

          const linked = yield* findLinkedChannel({
            teamId: team.teamId,
            slackChannelId: "G0000HIR01",
          });
          assert.strictEqual(linked?.channelId, made.channelId);
          assert.strictEqual(linked?.boundaryTs, "1700000000.000100");
          assert.isUndefined(
            yield* findLinkedChannel({ teamId: newTeamId(), slackChannelId: "G0000HIR01" }),
          );
          const row = rowNamed(yield* tabOf(team, team.owner), "Hiring Team");
          assert.deepStrictEqual(row.link, {
            id: made.linkId,
            channel: { id: made.channelId, name: "hiring-team", visibility: "private" },
            attention: null,
            // Its copy is queued: its first step finds nothing to copy, the
            // boundary being older than 180 days.
            history: { state: "copying", percent: 0, since: null },
          });
          // The member is in the new channel, so the private row is theirs to see.
          assert.deepStrictEqual(
            (yield* tabOf(team, team.member)).map((entry) => entry.name),
            ["Hiring Team"],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "to a new channel takes the next free name",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* readUsual(team);
          const owner = yield* team.memberOf(team.owner);
          yield* createChannel(owner, { name: "design", visibility: "public" });
          const made = yield* linkSlackChannel(owner, {
            slackChannelRowId: rowNamed(yield* tabOf(team, team.owner), "design").id,
            target: { kind: "new" },
          });
          const listed = yield* listChannelsOf(owner);
          assert.strictEqual(listed.find((entry) => entry.id === made.channelId)?.name, "design-2");
        }),
      ),
    timeout,
  );

  it.live(
    "to an existing channel: general may be, a private Slack channel only to a private one, never a conversation",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* readUsual(team);
          const owner = yield* team.memberOf(team.owner);
          const rows = yield* tabOf(team, team.owner);
          const general = (yield* listChannelsOf(owner)).find((entry) => entry.isGeneral);
          const made = yield* linkSlackChannel(owner, {
            slackChannelRowId: rowNamed(rows, "general").id,
            target: { kind: "existing", channelId: general?.id ?? "" },
          });
          assert.isFalse(made.created);
          assert.deepStrictEqual(made.addedUserIds, []);

          const open = yield* createChannel(owner, { name: "open", visibility: "public" });
          const notPrivate = yield* linkSlackChannel(owner, {
            slackChannelRowId: rowNamed(rows, "hiring").id,
            target: { kind: "existing", channelId: open.id },
          }).pipe(Effect.flip);
          assert.instanceOf(notPrivate, SlackLinkNotPrivate);

          const closed = yield* createChannel(owner, { name: "closed", visibility: "private" });
          yield* linkSlackChannel(owner, {
            slackChannelRowId: rowNamed(rows, "hiring").id,
            target: { kind: "existing", channelId: closed.id },
          });

          const notes = yield* startConversation(owner, []);
          const conversation = yield* linkSlackChannel(owner, {
            slackChannelRowId: rowNamed(rows, "design").id,
            target: { kind: "existing", channelId: notes.conversation.id },
          }).pipe(Effect.flip);
          assert.instanceOf(conversation, NoChannelAccess);

          // A private channel the owner is not in is not theirs to link.
          const hidden = yield* createChannel(yield* team.memberOf(team.admin), {
            name: "hidden",
            visibility: "private",
          });
          const notSeen = yield* linkSlackChannel(owner, {
            slackChannelRowId: rowNamed(rows, "design").id,
            target: { kind: "existing", channelId: hidden.id },
          }).pipe(Effect.flip);
          assert.instanceOf(notSeen, NoChannelAccess);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses a second link of either side, members and guests, and a channel not linkable",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* readUsual(team);
          const owner = yield* team.memberOf(team.owner);
          const rows = yield* tabOf(team, team.owner);
          const general = (yield* listChannelsOf(owner)).find((entry) => entry.isGeneral);
          yield* linkSlackChannel(owner, {
            slackChannelRowId: rowNamed(rows, "general").id,
            target: { kind: "existing", channelId: general?.id ?? "" },
          });
          const sameSlack = yield* linkSlackChannel(owner, {
            slackChannelRowId: rowNamed(rows, "general").id,
            target: { kind: "new" },
          }).pipe(Effect.flip);
          assert.instanceOf(sameSlack, SlackLinkTaken);
          const sameZeke = yield* linkSlackChannel(owner, {
            slackChannelRowId: rowNamed(rows, "design").id,
            target: { kind: "existing", channelId: general?.id ?? "" },
          }).pipe(Effect.flip);
          assert.instanceOf(sameZeke, SlackLinkTaken);
          // Nothing was left behind by the refused new channel.
          assert.isUndefined(
            (yield* listChannelsOf(owner)).find((entry) => entry.name.startsWith("general-")),
          );

          for (const userId of [team.member, team.guest]) {
            const refused = yield* linkSlackChannel(yield* team.memberOf(userId), {
              slackChannelRowId: rowNamed(rows, "design").id,
              target: { kind: "new" },
            }).pipe(Effect.flip);
            assert.instanceOf(refused, WorkspaceRoleNotAllowed);
          }
          const unknown = yield* linkSlackChannel(owner, {
            slackChannelRowId: crypto.randomUUID(),
            target: { kind: "new" },
          }).pipe(Effect.flip);
          assert.instanceOf(unknown, SlackChannelMissing);
          yield* applySlackChannelEvent({
            teamId: team.teamId,
            event: { kind: "archived", slackChannelId: "C0000DES01", archived: true },
          });
          const archived = yield* linkSlackChannel(owner, {
            slackChannelRowId: rowNamed(rows, "design").id,
            target: { kind: "new" },
          }).pipe(Effect.flip);
          assert.instanceOf(archived, SlackChannelMissing);
        }),
      ),
    timeout,
  );
});

describe("an archived channel and Slack", () => {
  it.live(
    "a channel synced with Slack is never archived, and an archived one is never linked",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* readUsual(team);
          const owner = yield* team.memberOf(team.owner);
          const rows = yield* tabOf(team, team.owner);
          const design = yield* createChannel(owner, { name: "design", visibility: "public" });
          const made = yield* linkSlackChannel(owner, {
            slackChannelRowId: rowNamed(rows, "design").id,
            target: { kind: "existing", channelId: design.id },
          });
          const synced = yield* setChannelArchived(
            yield* findChannelAccess(owner, design.id),
            true,
          ).pipe(Effect.flip);
          assert.instanceOf(synced, ChannelSyncedWithSlack);

          // Once its sync stops it archives, and then no link takes it.
          yield* unlinkSlackChannel(owner, made.linkId);
          const archived = yield* setChannelArchived(
            yield* findChannelAccess(owner, design.id),
            true,
          );
          assert.isTrue(archived.changed);
          const relinked = yield* linkSlackChannel(owner, {
            slackChannelRowId: rowNamed(rows, "design").id,
            target: { kind: "existing", channelId: design.id },
          }).pipe(Effect.flip);
          assert.instanceOf(relinked, ChannelArchived);
        }),
      ),
    timeout,
  );

  it.live(
    "nothing from Slack lands in a linked channel archived behind the rules' back",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* readUsual(team);
          const owner = yield* team.memberOf(team.owner);
          const design = yield* createChannel(owner, { name: "design", visibility: "public" });
          yield* linkSlackChannel(owner, {
            slackChannelRowId: rowNamed(yield* tabOf(team, team.owner), "design").id,
            target: { kind: "existing", channelId: design.id },
          });
          const linked = yield* findLinkedChannel({
            teamId: team.teamId,
            slackChannelId: "C0000DES01",
          });
          assert.isDefined(linked);
          if (linked === undefined) return;
          yield* setChannelArchivedForTests({
            workspaceId: team.workspaceId,
            channelId: design.id,
            archivedAt: new Date(),
          });

          assert.isUndefined(
            yield* findLinkedChannel({ teamId: team.teamId, slackChannelId: "C0000DES01" }),
          );
          // Found before the archive: the write's lock reads it again. The
          // author is no one the workspace has, so only the archive answers.
          const sent = yield* sendSlackMessage(linked, {
            slackTs: "1700000000.000200",
            versionTs: "1700000000.000200",
            clientMessageId: crypto.randomUUID(),
            text: "Too late",
            author: { slackPersonId: crypto.randomUUID(), matchedUserId: null },
            threadTs: null,
            alsoInChannel: false,
            openInSlackUrl: null,
            onlineUserIds: [],
            files: [],
            linkPreviews: null,
          });
          assert.deepStrictEqual(sent, { kind: "unlinked" });
        }),
      ),
    timeout,
  );
});

describe("unlinking", () => {
  it.live(
    "keeps the channel and its messages, and linking the same two again reuses the row",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* readUsual(team);
          const owner = yield* team.memberOf(team.owner);
          const rows = yield* tabOf(team, team.owner);
          const made = yield* linkSlackChannel(owner, {
            slackChannelRowId: rowNamed(rows, "design").id,
            target: { kind: "new" },
          });
          const access = yield* findChannelAccess(owner, made.channelId);
          yield* sendMessage(access, {
            clientMessageId: crypto.randomUUID(),
            text: "Hello",
            reply: null,
          });
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle
            .update(slackLinks)
            .set({ lastSeenTs: "1700000500.000100" })
            .where(eq(slackLinks.id, made.linkId));

          const refused = yield* unlinkSlackChannel(
            yield* team.memberOf(team.member),
            made.linkId,
          ).pipe(Effect.flip);
          assert.instanceOf(refused, WorkspaceRoleNotAllowed);
          const ended = yield* unlinkSlackChannel(owner, made.linkId);
          assert.deepStrictEqual(ended, {
            channelId: made.channelId,
            visibility: "public",
            seenByActor: true,
            slackChannelRowId: rowNamed(rows, "design").id,
          });
          const missing = yield* unlinkSlackChannel(owner, made.linkId).pipe(Effect.flip);
          assert.instanceOf(missing, SlackLinkMissing);

          const listed = (yield* listChannelsOf(owner)).find(
            (entry) => entry.id === made.channelId,
          );
          assert.isNull(listed?.slack);
          const [kept] = yield* (
            drizzle
              .select({ count: sql<number>`count(*)::int` })
              .from(messages)
              // The history band's hidden row left out.
              .where(and(eq(messages.channelId, made.channelId), isNull(messages.deletedAt)))
          );
          assert.strictEqual(kept?.count, 1);
          assert.isUndefined(
            yield* findLinkedChannel({ teamId: team.teamId, slackChannelId: "C0000DES01" }),
          );
          assert.isNull(rowNamed(yield* tabOf(team, team.owner), "design").link);

          const again = yield* linkSlackChannel(owner, {
            slackChannelRowId: rowNamed(rows, "design").id,
            target: { kind: "existing", channelId: made.channelId },
          });
          assert.strictEqual(again.linkId, made.linkId);
          yield* saveSlackLinkBoundary({
            workspaceId: team.workspaceId,
            linkId: again.linkId,
            activation: yield* activationOf(again.linkId),
            boundaryTs: "1700000900.000100",
          });
          const [row] = yield* drizzle
            .select({
              status: slackLinks.status,
              lastSeenTs: slackLinks.lastSeenTs,
              boundaryTs: slackLinks.boundaryTs,
            })
            .from(slackLinks)
            .where(eq(slackLinks.id, made.linkId));
          assert.deepStrictEqual(row, {
            status: "active",
            lastSeenTs: "1700000500.000100",
            boundaryTs: "1700000900.000100",
          });
        }),
      ),
    timeout,
  );

  it.live(
    "every link when the workspace is disconnected, by an admin or by Slack",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* readUsual(team);
          const owner = yield* team.memberOf(team.owner);
          const made = yield* linkSlackChannel(owner, {
            slackChannelRowId: rowNamed(yield* tabOf(team, team.owner), "design").id,
            target: { kind: "new" },
          });
          yield* disconnectSlackWorkspace(owner);
          assert.isNull(
            (yield* listChannelsOf(owner)).find((entry) => entry.id === made.channelId)?.slack,
          );
          assert.isUndefined(
            yield* findLinkedChannel({ teamId: team.teamId, slackChannelId: "C0000DES01" }),
          );

          // Connected again and linked again: Slack's uninstall unlinks too.
          yield* team.connect(team.owner, "U0000OWN01", "workspace");
          yield* readUsual(team);
          yield* linkSlackChannel(owner, {
            slackChannelRowId: rowNamed(yield* tabOf(team, team.owner), "design").id,
            target: { kind: "existing", channelId: made.channelId },
          });
          assert.isDefined(
            yield* findLinkedChannel({ teamId: team.teamId, slackChannelId: "C0000DES01" }),
          );
          yield* markSlackAppUninstalled({ teamId: team.teamId });
          const [link] = yield* drizzleOf(yield* Database)
            .select({ status: slackLinks.status })
            .from(slackLinks)
            .where(eq(slackLinks.id, made.linkId));
          assert.strictEqual(link?.status, "unlinked");
        }),
      ),
    timeout,
  );

  it.live(
    "every link when Slack says the workspace's last token is dead, and none of another Slack workspace stays",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* readUsual(team);
          const owner = yield* team.memberOf(team.owner);
          const made = yield* linkSlackChannel(owner, {
            slackChannelRowId: rowNamed(yield* tabOf(team, team.owner), "design").id,
            target: { kind: "new" },
          });
          const dead = yield* markSlackAccountDead({
            workspaceId: team.workspaceId,
            userId: team.owner,
            tokenIv: fakeToken.iv,
            reason: "slack",
          });
          assert.isTrue(dead.workspaceDisconnected);
          assert.isNull(
            (yield* listChannelsOf(owner)).find((entry) => entry.id === made.channelId)?.slack,
          );
          assert.isUndefined(
            yield* findLinkedChannel({ teamId: team.teamId, slackChannelId: "C0000DES01" }),
          );

          // Connected to another Slack workspace: the old one's channels
          // leave the tab and their links are turned off (their rows stay,
          // unseen, so no map row cascades), the read starts afresh, and
          // the Zeke channel stays.
          const otherTeamId = newTeamId();
          const stateHash = `state-${crypto.randomUUID()}`;
          yield* startSlackConnectAttempt(owner, {
            purpose: "workspace",
            desktopBuild: "development",
            stateHash,
          });
          const spent = yield* spendSlackConnectState(stateHash);
          const finishCodeHash = `finish-${crypto.randomUUID()}`;
          yield* holdSlackConnectResult(spent?.attemptId ?? "", {
            slackTeamId: otherTeamId,
            slackTeamName: "Other Example",
            slackUserId: "U0000OTH01",
            scopes: "channels:read,groups:read",
            token: fakeToken,
            finishCodeHash,
          });
          yield* finishSlackConnect(yield* team.memberOf(team.owner), finishCodeHash);
          assert.deepStrictEqual(yield* tabOf(team, team.owner), []);
          const drizzle = drizzleOf(yield* Database);
          const links = yield* drizzle
            .select({ status: slackLinks.status })
            .from(slackLinks)
            .where(eq(slackLinks.workspaceId, team.workspaceId));
          assert.isTrue(links.every((link) => link.status === "unlinked"));
          const [nextRead] = yield* drizzle
            .select({ due: slackChannelReads.due, phase: slackChannelReads.phase })
            .from(slackChannelReads)
            .where(eq(slackChannelReads.workspaceId, team.workspaceId));
          assert.deepStrictEqual(nextRead, { due: true, phase: "list" });
          assert.isDefined(
            (yield* listChannelsOf(owner)).find((entry) => entry.id === made.channelId),
          );
        }),
      ),
    timeout,
  );
});

/** The usual team, with "design" linked to a new public channel the member joined. */
const linkDesignPublicly = Effect.gen(function* () {
  const team = yield* makeTeam;
  yield* readUsual(team);
  const owner = yield* team.memberOf(team.owner);
  const made = yield* linkSlackChannel(owner, {
    slackChannelRowId: rowNamed(yield* tabOf(team, team.owner), "design").id,
    target: { kind: "new" },
  });
  assert.strictEqual(made.visibility, "public");
  yield* addToChannel(team, team.owner, made.channelId, team.member);
  assert.isNotNull(rowNamed(yield* tabOf(team, team.member), "design").link);
  return { team, owner, made };
});

/** What the people who are not in the Slack channel see of it, and the link's row. */
const assertUnlinkedAsPrivate = (
  team: Team,
  made: { readonly linkId: string; readonly channelId: string },
) =>
  Effect.gen(function* () {
    const [row] = yield* drizzleOf(yield* Database)
      .select({ status: slackLinks.status, unlinkedReason: slackLinks.unlinkedReason })
      .from(slackLinks)
      .where(eq(slackLinks.id, made.linkId));
    assert.deepStrictEqual(row, { status: "unlinked", unlinkedReason: "now-private" });
    assert.isUndefined(
      yield* findLinkedChannel({ teamId: team.teamId, slackChannelId: "C0000DES01" }),
    );
    // The Zeke channel stays, as a normal public channel, for everyone.
    const member = yield* team.memberOf(team.member);
    const kept = (yield* listChannelsOf(member)).find((entry) => entry.id === made.channelId);
    assert.strictEqual(kept?.visibility, "public");
    assert.isNull(kept?.slack);
    const browsed = (yield* listPublicChannels(yield* team.memberOf(team.admin))).find(
      (entry) => entry.id === made.channelId,
    );
    assert.isNull(browsed?.slack);
    // Only the people in it in Slack still see it in the tab, with why.
    for (const userId of [team.member, team.admin]) {
      assert.notInclude(
        (yield* tabOf(team, userId)).map((entry) => entry.name),
        "design",
      );
    }
    const own = rowNamed(yield* tabOf(team, team.owner), "design");
    assert.isTrue(own.isPrivate);
    assert.isNull(own.link);
    assert.strictEqual(own.unlinkedReason, "now-private");
    // Nor can it be linked to that public channel again.
    const refused = yield* linkSlackChannel(yield* team.memberOf(team.owner), {
      slackChannelRowId: own.id,
      target: { kind: "existing", channelId: made.channelId },
    }).pipe(Effect.flip);
    assert.instanceOf(refused, SlackLinkNotPrivate);
  });

describe("a linked Slack channel made private", () => {
  it.live(
    "is unlinked by the read that finds it private, keeping its channel, and says why",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { team, owner, made } = yield* linkDesignPublicly;
          yield* requestSlackChannelsRefresh(owner);
          const again = yield* read(
            team,
            [channel("C0000GEN01", "general"), channel("C0000NOR01", "northwind")],
            [
              [
                "U0000OWN01",
                [
                  channel("C0000GEN01", "general"),
                  channel("C0000DES01", "design", { isPrivate: true }),
                ],
              ],
            ],
          );
          assert.isTrue(again.linksChanged);
          yield* assertUnlinkedAsPrivate(team, made);

          // Linked again, to a private channel, it syncs and the reason goes.
          const relinked = yield* linkSlackChannel(owner, {
            slackChannelRowId: rowNamed(yield* tabOf(team, team.owner), "design").id,
            target: { kind: "new" },
          });
          assert.strictEqual(relinked.visibility, "private");
          const shown = rowNamed(yield* tabOf(team, team.owner), "design");
          assert.isNotNull(shown.link);
          assert.isNull(shown.unlinkedReason);
          const [old] = yield* drizzleOf(yield* Database)
            .select({ unlinkedReason: slackLinks.unlinkedReason })
            .from(slackLinks)
            .where(eq(slackLinks.id, made.linkId));
          assert.isNull(old?.unlinkedReason);
          // A later read that changes nothing of a link says so.
          yield* requestSlackChannelsRefresh(owner);
          const quiet = yield* read(
            team,
            [channel("C0000GEN01", "general")],
            [["U0000OWN01", [channel("C0000DES01", "design", { isPrivate: true })]]],
          );
          assert.isFalse(quiet.linksChanged);
        }),
      ),
    timeout,
  );

  it.live("is unlinked by Slack's event, and a linked channel's rename says links changed", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const { team, owner, made } = yield* linkDesignPublicly;
        const outcome = yield* applySlackChannelEvent({
          teamId: team.teamId,
          event: { kind: "madePrivate", slackChannelId: "C0000DES01" },
        });
        // A read is due too: one under way may have fetched it public.
        assert.deepStrictEqual(outcome, {
          workspaceId: team.workspaceId,
          changed: true,
          readDue: true,
          linksChanged: true,
        });
        yield* assertUnlinkedAsPrivate(team, made);
        const unknown = yield* applySlackChannelEvent({
          teamId: team.teamId,
          event: { kind: "madePrivate", slackChannelId: "C0000NEW01" },
        });
        assert.deepStrictEqual(unknown, {
          workspaceId: team.workspaceId,
          changed: false,
          readDue: true,
          linksChanged: false,
        });

        yield* linkSlackChannel(owner, {
          slackChannelRowId: rowNamed(yield* tabOf(team, team.owner), "northwind").id,
          target: { kind: "new" },
        });
        const renamed = (slackChannelId: string) =>
          applySlackChannelEvent({
            teamId: team.teamId,
            event: { kind: "renamed", slackChannelId, name: "renamed" },
          }).pipe(Effect.map((result) => result?.linksChanged));
        assert.isTrue(yield* renamed("C0000NOR01"));
        assert.isFalse(yield* renamed("C0000GEN01"));
      }),
    ),
  );

  it.live(
    "is never made public again by a page of a read that started before Slack's message",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { team, owner, made } = yield* linkDesignPublicly;
          const drizzle = drizzleOf(yield* Database);
          yield* requestSlackChannelsRefresh(owner);
          const stale = yield* claim(team);
          // Slack's message arrives while the run's page, fetched before
          // the change and saying public, is on its way.
          yield* applySlackChannelEvent({
            teamId: team.teamId,
            event: { kind: "madePrivate", slackChannelId: "C0000DES01" },
          });
          const publicPage = [channel("C0000GEN01", "general"), channel("C0000DES01", "design")];
          const lost = yield* saveSlackChannelsListPage({
            lease: stale,
            channels: publicPage,
            nextCursor: null,
          });
          assert.isFalse(lost.saved);
          yield* assertUnlinkedAsPrivate(team, made);

          // Even a run that kept its lease, its read started before the
          // message, saves the row private.
          const next = yield* claim(team);
          const setStart = (startedAt: SQL) =>
            drizzle
              .update(slackChannelReads)
              .set({ startedAt })
              .where(eq(slackChannelReads.workspaceId, team.workspaceId));
          yield* setStart(sql`now() - interval '1 minute'`);
          const late = yield* saveSlackChannelsListPage({
            lease: next,
            channels: publicPage,
            nextCursor: "page-2",
          });
          assert.isTrue(late.saved);
          yield* assertUnlinkedAsPrivate(team, made);

          // A read that started after it makes it public again.
          yield* setStart(sql`now()`);
          assert.isTrue(
            (yield* saveSlackChannelsListPage({
              lease: next,
              channels: publicPage,
              nextCursor: null,
            })).saved,
          );
          assert.isFalse(rowNamed(yield* tabOf(team, team.admin), "design").isPrivate);
        }),
      ),
    timeout,
  );

  it.live(
    "never shows its name on the public channel, nor in the tab through that channel, before it is unlinked",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { team, made } = yield* linkDesignPublicly;
          // As if Zeke had stored the change without unlinking it.
          yield* drizzleOf(yield* Database)
            .update(slackChannels)
            .set({ isPrivate: true })
            .where(
              and(
                eq(slackChannels.workspaceId, team.workspaceId),
                eq(slackChannels.slackChannelId, "C0000DES01"),
              ),
            );
          const member = yield* team.memberOf(team.member);
          const listed = (yield* listChannelsOf(member)).find(
            (entry) => entry.id === made.channelId,
          );
          assert.isNull(listed?.slack);
          const browsed = (yield* listPublicChannels(member)).find(
            (entry) => entry.id === made.channelId,
          );
          assert.isNull(browsed?.slack);
          assert.notInclude(
            (yield* tabOf(team, team.member)).map((entry) => entry.name),
            "design",
          );
          // The owner is in it in Slack: theirs to see.
          assert.isNotNull(rowNamed(yield* tabOf(team, team.owner), "design").link);
        }),
      ),
    timeout,
  );
});

describe("needing attention", () => {
  it.live(
    "when nobody connected is in it, it is archived, deleted, or the last read did not see it",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* readUsual(team);
          const owner = yield* team.memberOf(team.owner);
          const rows = yield* tabOf(team, team.owner);
          const link = (name: string) =>
            linkSlackChannel(owner, {
              slackChannelRowId: rowNamed(rows, name).id,
              target: { kind: "new" },
            });
          yield* link("design");
          yield* link("general");
          // Nobody connected is in the shared channel.
          yield* link("northwind");
          const attentionOf = (name: string) =>
            tabOf(team, team.owner).pipe(
              Effect.map((list) => rowNamed(list, name).link?.attention),
            );
          assert.isNull(yield* attentionOf("design"));
          assert.strictEqual(yield* attentionOf("northwind"), "no-member");

          // The only connected person leaves the channel in Slack.
          const left = yield* applySlackChannelEvent({
            teamId: team.teamId,
            event: { kind: "memberLeft", slackChannelId: "C0000DES01", slackUserId: "U0000OWN01" },
            eventTime: 1_700_000_000,
          });
          // A page put them in, and a page's time is not Slack's: the leave
          // wins, and their own channels are read.
          assert.deepStrictEqual(left, {
            workspaceId: team.workspaceId,
            changed: true,
            readDue: true,
            linksChanged: false,
          });
          assert.strictEqual(yield* attentionOf("design"), "no-member");
          yield* applySlackChannelEvent({
            teamId: team.teamId,
            event: {
              kind: "memberJoined",
              slackChannelId: "C0000DES01",
              slackUserId: "U0000OWN01",
            },
            // Dispatched after the leave.
            eventTime: 1_700_000_010,
          });
          assert.isNull(yield* attentionOf("design"));
          // Someone who did not connect changes nothing.
          const stranger = yield* applySlackChannelEvent({
            teamId: team.teamId,
            event: { kind: "memberLeft", slackChannelId: "C0000DES01", slackUserId: "U0000XYZ01" },
          });
          assert.isFalse(stranger?.changed);

          yield* applySlackChannelEvent({
            teamId: team.teamId,
            event: { kind: "archived", slackChannelId: "C0000DES01", archived: true },
          });
          assert.strictEqual(yield* attentionOf("design"), "archived");
          yield* applySlackChannelEvent({
            teamId: team.teamId,
            event: { kind: "deleted", slackChannelId: "C0000DES01" },
          });
          assert.strictEqual(yield* attentionOf("design"), "deleted");

          // A complete read that no longer sees "general".
          yield* requestSlackChannelsRefresh(owner);
          yield* read(team, [], [["U0000OWN01", []]]);
          assert.strictEqual(yield* attentionOf("general"), "unreadable");

          // The owner's account revoked: nobody connected is left anywhere.
          yield* drizzleOf(yield* Database).execute(
            sql`update slack_accounts set status = 'revoked', revoked_at = now(), token_ciphertext = null, token_iv = null, token_key_version = null where workspace_id = ${team.workspaceId}::uuid`,
          );
          yield* requestSlackChannelsRefresh(owner);
          yield* read(team, [channel("C0000NOR01", "northwind", { isShared: true })], []);
          assert.strictEqual(yield* attentionOf("northwind"), "no-member");
        }),
      ),
    timeout,
  );
});

describe("channel events", () => {
  it.live(
    "rename, share, and a channel id that changes take the link along",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* readUsual(team);
          const owner = yield* team.memberOf(team.owner);
          const made = yield* linkSlackChannel(owner, {
            slackChannelRowId: rowNamed(yield* tabOf(team, team.owner), "hiring").id,
            target: { kind: "new" },
          });
          yield* applySlackChannelEvent({
            teamId: team.teamId,
            event: { kind: "renamed", slackChannelId: "G0000HIR01", name: "recruiting" },
          });
          const moved = yield* applySlackChannelEvent({
            teamId: team.teamId,
            event: { kind: "idChanged", oldChannelId: "G0000HIR01", newChannelId: "C0000HIR01" },
          });
          assert.isTrue(moved?.changed);
          const linked = yield* findLinkedChannel({
            teamId: team.teamId,
            slackChannelId: "C0000HIR01",
          });
          assert.strictEqual(linked?.channelId, made.channelId);
          const row = rowNamed(yield* tabOf(team, team.owner), "recruiting");
          assert.isTrue(row.isShared);
          assert.isNull(row.link?.attention);
          assert.deepStrictEqual(
            (yield* listChannelsOf(owner)).find((entry) => entry.id === made.channelId)?.slack,
            // Linked with no boundary yet: its copy waits for one.
            {
              channelName: "recruiting",
              shared: true,
              history: { state: "copying", percent: 0, since: null },
              synced: true,
            },
          );

          const unknown = yield* applySlackChannelEvent({
            teamId: team.teamId,
            event: { kind: "renamed", slackChannelId: "C0000NEW01", name: "brand-new" },
          });
          assert.deepStrictEqual(unknown, {
            workspaceId: team.workspaceId,
            changed: false,
            readDue: true,
            linksChanged: false,
          });
          const unknownId = yield* applySlackChannelEvent({
            teamId: team.teamId,
            event: { kind: "idChanged", oldChannelId: "G0000OLD01", newChannelId: "C0000OLD01" },
          });
          assert.deepStrictEqual(unknownId, {
            workspaceId: team.workspaceId,
            changed: false,
            readDue: true,
            linksChanged: false,
          });
          assert.isUndefined(
            yield* applySlackChannelEvent({
              teamId: newTeamId(),
              event: { kind: "deleted", slackChannelId: "C0000GEN01" },
            }),
          );
          assert.isUndefined(
            yield* applySlackChannelEvent({
              teamId: team.teamId,
              event: { kind: "deleted", slackChannelId: "not an id" },
            }),
          );
        }),
      ),
    timeout,
  );

  it.live("a channel made public changes nothing itself, and starts a fresh read", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        yield* readUsual(team);
        yield* requestSlackChannelsRefresh(yield* team.memberOf(team.owner));
        const underWay = yield* claim(team);
        const outcome = yield* applySlackChannelEvent({
          teamId: team.teamId,
          event: { kind: "madePublic", slackChannelId: "G0000HIR01" },
        });
        assert.deepStrictEqual(outcome, {
          workspaceId: team.workspaceId,
          changed: false,
          readDue: true,
          linksChanged: false,
        });
        // Still private, and only for the people in it, until a read says otherwise.
        assert.isTrue(rowNamed(yield* tabOf(team, team.owner), "hiring").isPrivate);
        assert.notInclude(
          (yield* tabOf(team, team.admin)).map((entry) => entry.name),
          "hiring",
        );
        // The read under way, which may have fetched it private, saves nothing more.
        assert.isFalse(
          (yield* saveSlackChannelsListPage({ lease: underWay, channels: [], nextCursor: null }))
            .saved,
        );
        const fresh = yield* claim(team);
        assert.notStrictEqual(fresh.readId, underWay.readId);
      }),
    ),
  );
});

describe("a private Slack channel", () => {
  it.live(
    "is listed and linkable for an admin only through their own account in it, and seen by those in its Zeke channel",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* team.connect(team.member, "U0000MEM01", "own");
          // "secret" holds the member alone; "board" the member and the admin.
          yield* read(
            team,
            [channel("C0000GEN01", "general")],
            [
              [
                "U0000MEM01",
                [
                  channel("G0000SEC01", "secret", { isPrivate: true }),
                  channel("G0000BRD01", "board", { isPrivate: true }),
                ],
              ],
              ["U0000OWN01", [channel("C0000GEN01", "general")]],
            ],
          );
          const admin = yield* team.memberOf(team.admin);
          // The admin connected no Slack account: no private channel is theirs.
          assert.deepStrictEqual(
            (yield* tabOf(team, team.admin)).map((row) => row.name),
            ["general"],
          );
          assert.strictEqual(yield* countSlackChannels(admin), 1);
          const secret = rowNamed(yield* tabOf(team, team.member), "secret");
          const refused = yield* linkSlackChannel(admin, {
            slackChannelRowId: secret.id,
            target: { kind: "new" },
          }).pipe(Effect.flip);
          // The answer for a channel that does not exist: no refusal says it is there.
          assert.instanceOf(refused, SlackChannelMissing);
          // Nothing was made by the refused link.
          assert.isUndefined(
            (yield* listChannelsOf(admin)).find((entry) => entry.name === "secret"),
          );

          // Once the admin's own account is in "board" in Slack, it is theirs.
          yield* team.connect(team.admin, "U0000ADM01", "own");
          yield* read(
            team,
            [channel("C0000GEN01", "general")],
            [
              ["U0000ADM01", [channel("G0000BRD01", "board", { isPrivate: true })]],
              [
                "U0000MEM01",
                [
                  channel("G0000SEC01", "secret", { isPrivate: true }),
                  channel("G0000BRD01", "board", { isPrivate: true }),
                ],
              ],
              ["U0000OWN01", [channel("C0000GEN01", "general")]],
            ],
          );
          const adminRows = yield* tabOf(team, team.admin);
          assert.deepStrictEqual(
            adminRows.map((row) => row.name),
            ["board", "general"],
          );
          const made = yield* linkSlackChannel(yield* team.memberOf(team.admin), {
            slackChannelRowId: rowNamed(adminRows, "board").id,
            target: { kind: "new" },
          });
          assert.strictEqual(made.visibility, "private");
          // The owner is in neither in Slack: still not listed, even linked,
          // until they are in its Zeke channel.
          assert.deepStrictEqual(
            (yield* tabOf(team, team.owner)).map((row) => row.name),
            ["general"],
          );
          yield* addToChannel(team, team.admin, made.channelId, team.owner);
          const ownerRow = rowNamed(yield* tabOf(team, team.owner), "board");
          assert.deepStrictEqual(ownerRow.link?.channel, {
            id: made.channelId,
            name: "board",
            visibility: "private",
          });
          assert.strictEqual(yield* countSlackChannels(yield* team.memberOf(team.owner)), 2);
          // Seen through its Zeke channel: linking it again says it is linked.
          const seen = yield* linkSlackChannel(yield* team.memberOf(team.owner), {
            slackChannelRowId: ownerRow.id,
            target: { kind: "new" },
          }).pipe(Effect.flip);
          assert.instanceOf(seen, SlackLinkTaken);
          // But only someone in it in Slack links it: once unlinked, it is not theirs to see.
          yield* unlinkSlackChannel(yield* team.memberOf(team.owner), made.linkId);
          const again = yield* linkSlackChannel(yield* team.memberOf(team.owner), {
            slackChannelRowId: rowNamed(adminRows, "board").id,
            target: { kind: "existing", channelId: made.channelId },
          }).pipe(Effect.flip);
          assert.instanceOf(again, SlackChannelMissing);
        }),
      ),
    timeout,
  );

  it.live(
    "unlinked by an admin not in its Zeke channel answers that the channel is not theirs to see",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* readUsual(team);
          const owner = yield* team.memberOf(team.owner);
          const closed = yield* createChannel(owner, { name: "closed", visibility: "private" });
          const hiring = rowNamed(yield* tabOf(team, team.owner), "hiring");
          const made = yield* linkSlackChannel(owner, {
            slackChannelRowId: hiring.id,
            target: { kind: "existing", channelId: closed.id },
          });
          const ended = yield* unlinkSlackChannel(yield* team.memberOf(team.admin), made.linkId);
          assert.deepStrictEqual(ended, {
            channelId: closed.id,
            visibility: "private",
            seenByActor: false,
            slackChannelRowId: hiring.id,
          });
        }),
      ),
    timeout,
  );
});

describe("the boundary between history and live messages", () => {
  it.live(
    "is read after the link commits, saved once, an empty channel's at zero, and a failed read needs attention until the sweep",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* readUsual(team);
          const owner = yield* team.memberOf(team.owner);
          const rows = yield* tabOf(team, team.owner);
          const made = yield* linkSlackChannel(owner, {
            slackChannelRowId: rowNamed(rows, "design").id,
            target: { kind: "new" },
          });
          const ids = { workspaceId: team.workspaceId, linkId: made.linkId };
          const toRead = yield* findSlackLinkToRead(ids);
          const activation = yield* activationOf(made.linkId);
          assert.deepStrictEqual(toRead, {
            ...ids,
            activation,
            slackChannelId: "C0000DES01",
            isPrivate: false,
            isDm: false,
            teamId: team.teamId,
            memberSlackUserIds: ["U0000OWN01"],
            paused: false,
          });
          // Not read yet, not failed yet: no attention for a moment's gap.
          const attention = () =>
            tabOf(team, team.owner).pipe(
              Effect.map((list) => rowNamed(list, "design").link?.attention),
            );
          assert.isNull(yield* attention());

          yield* markSlackLinkBoundaryFailed({ ...ids, activation });
          assert.strictEqual(yield* attention(), "not-read");
          const due = yield* listSlackLinksToRead({
            limit: 10,
            onlyWorkspaceIds: [team.workspaceId],
          });
          assert.deepStrictEqual(
            due.map((link) => link.linkId),
            [made.linkId],
          );

          assert.isFalse(
            yield* saveSlackLinkBoundary({ ...ids, activation, boundaryTs: "not a ts" }),
          );
          assert.isTrue(yield* saveSlackLinkBoundary({ ...ids, activation, boundaryTs: null }));
          // A boundary is never moved.
          assert.isFalse(
            yield* saveSlackLinkBoundary({ ...ids, activation, boundaryTs: "1700000000.000100" }),
          );
          const linked = yield* findLinkedChannel({
            teamId: team.teamId,
            slackChannelId: "C0000DES01",
          });
          assert.strictEqual(linked?.boundaryTs, "0.000000");
          assert.isNull(yield* attention());
          assert.isUndefined(yield* findSlackLinkToRead(ids));
          assert.deepStrictEqual(
            yield* listSlackLinksToRead({ limit: 10, onlyWorkspaceIds: [team.workspaceId] }),
            [],
          );

          // Linking the same two again reads it again.
          yield* unlinkSlackChannel(owner, made.linkId);
          yield* linkSlackChannel(owner, {
            slackChannelRowId: rowNamed(rows, "design").id,
            target: { kind: "existing", channelId: made.channelId },
          });
          assert.isNull(
            (yield* findLinkedChannel({ teamId: team.teamId, slackChannelId: "C0000DES01" }))
              ?.boundaryTs,
          );
          const relinked = yield* findSlackLinkToRead(ids);
          assert.isDefined(relinked);
          assert.notStrictEqual(relinked.activation, activation);
          // A read made before the unlink saves nothing on the pair linked again.
          yield* markSlackLinkBoundaryFailed({ ...ids, activation });
          assert.isNull(yield* attention());
          assert.isFalse(
            yield* saveSlackLinkBoundary({ ...ids, activation, boundaryTs: "1700000500.000100" }),
          );
          assert.isNull(
            (yield* findLinkedChannel({ teamId: team.teamId, slackChannelId: "C0000DES01" }))
              ?.boundaryTs,
          );
          // The new activation's own read saves.
          assert.isTrue(
            yield* saveSlackLinkBoundary({
              ...ids,
              activation: relinked.activation,
              boundaryTs: "1700000600.000100",
            }),
          );
          assert.strictEqual(
            (yield* findLinkedChannel({ teamId: team.teamId, slackChannelId: "C0000DES01" }))
              ?.boundaryTs,
            "1700000600.000100",
          );
          yield* unlinkSlackChannel(owner, made.linkId);
          yield* linkSlackChannel(owner, {
            slackChannelRowId: rowNamed(rows, "design").id,
            target: { kind: "existing", channelId: made.channelId },
          });
          // A disconnected workspace's links are not read.
          yield* disconnectSlackWorkspace(owner);
          yield* team.connect(team.owner, "U0000OWN01", "workspace");
          assert.isUndefined(yield* findSlackLinkToRead(ids));
        }),
      ),
    timeout,
  );
});

describe("revoked tokens", () => {
  it.live(
    "of the workspace's last connected account disconnect it and unlink every channel",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* team.connect(team.member, "U0000MEM01", "own");
          yield* readUsual(team);
          const owner = yield* team.memberOf(team.owner);
          const made = yield* linkSlackChannel(owner, {
            slackChannelRowId: rowNamed(yield* tabOf(team, team.owner), "design").id,
            target: { kind: "new" },
          });
          // One of two accounts: the workspace stays connected and linked.
          const first = yield* markSlackTokensRevoked({
            teamId: team.teamId,
            slackUserIds: ["U0000MEM01"],
          });
          assert.deepStrictEqual(first, {
            workspaceIds: [team.workspaceId],
            disconnected: false,
            queued: [],
          });
          assert.isDefined(
            yield* findLinkedChannel({ teamId: team.teamId, slackChannelId: "C0000DES01" }),
          );
          // The last one: disconnected by Slack, every link off.
          const last = yield* markSlackTokensRevoked({
            teamId: team.teamId,
            slackUserIds: ["U0000OWN01"],
          });
          assert.deepStrictEqual(last, {
            workspaceIds: [team.workspaceId],
            disconnected: true,
            queued: [],
          });
          assert.isUndefined(
            yield* findLinkedChannel({ teamId: team.teamId, slackChannelId: "C0000DES01" }),
          );
          const [link] = yield* drizzleOf(yield* Database)
            .select({ status: slackLinks.status })
            .from(slackLinks)
            .where(eq(slackLinks.id, made.linkId));
          assert.strictEqual(link?.status, "unlinked");
          // The workspace is no longer connected to that team: nothing more changes.
          assert.deepStrictEqual(
            yield* markSlackTokensRevoked({ teamId: team.teamId, slackUserIds: ["U0000OWN01"] }),
            { workspaceIds: [], disconnected: false, queued: [] },
          );
        }),
      ),
    timeout,
  );
});

/** Each table a JSON plan reads, with the index that reads it ("seq" for none). */
const indexScansOf = (plan: unknown) => {
  const scans = new Map<string, string>();
  const walk = (node: unknown) => {
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (typeof node !== "object" || node === null) {
      return;
    }
    const relation: unknown = Reflect.get(node, "Relation Name");
    if (typeof relation === "string") {
      const index: unknown = Reflect.get(node, "Index Name");
      scans.set(relation, typeof index === "string" ? index : "seq");
    }
    Object.values(node).forEach(walk);
  };
  walk(plan);
  return scans;
};

describe("the channel list", () => {
  it.live(
    "reads each channel's link and Slack name through indexes, in its one statement",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const member = yield* team.memberOf(team.owner);
          const drizzle = drizzleOf(yield* Database);
          yield* analyzePlanDatabase;
          // With the bot off, and with it on (`botPosts`, which reads the
          // connected row once more by its key).
          for (const options of [{}, { slackBot: true }]) {
            const plan = yield* inTransaction(drizzle, (tx) =>
              Effect.gen(function* () {
                yield* tx.execute(sql`set local enable_seqscan = off`);
                yield* tx.execute(sql`set local enable_bitmapscan = off`);
                const result = yield* tx.execute(
                  sql`explain (format json) ${channelListQuery(tx, member.workspaceId, member.userId, and(eq(channels.workspaceId, member.workspaceId)), options).getSQL()}`,
                );
                return JSON.stringify(result.rows);
              }).pipe(Effect.mapError(toDatabaseError)),
            );
            // Both tables are read through an index, never scanned whole.
            // Which index depends on the statistics of tables this near empty;
            // each bounds the read to this workspace's rows (an active link
            // per channel at most, a Slack channel by its unique key or the
            // workspace's listing).
            const scans = indexScansOf(JSON.parse(plan));
            assert.oneOf(scans.get("slack_links"), [
              "slack_links_active_channel_idx",
              "slack_links_active_slack_channel_idx",
              "slack_links_pair_key",
            ]);
            assert.oneOf(scans.get("slack_channels"), [
              "slack_channels_workspace_slack_channel_key",
              "slack_channels_listed_idx",
            ]);
            assert.notStrictEqual(scans.get("slack_workspaces") ?? "none", "seq");
          }
        }),
      ),
    planTestTimeout,
  );
});

/** Whether `slackUserId` has a membership row of Slack channel `slackChannelId`. */
const isMemberRow = (team: Team, slackChannelId: string, slackUserId: string) =>
  Effect.gen(function* () {
    const rows = yield* drizzleOf(yield* Database)
      .select({ slackUserId: slackChannelMembers.slackUserId })
      .from(slackChannelMembers)
      .where(
        and(
          eq(slackChannelMembers.workspaceId, team.workspaceId),
          eq(slackChannelMembers.slackChannelId, slackChannelId),
          eq(slackChannelMembers.slackUserId, slackUserId),
        ),
      );
    return rows.length > 0;
  });

/** The Slack ids whose own channels are due to be read. */
const personReadsDue = (team: Team) =>
  Effect.gen(function* () {
    const rows = yield* drizzleOf(yield* Database)
      .select({ slackUserId: slackChannelPersonReads.slackUserId })
      .from(slackChannelPersonReads)
      .where(eq(slackChannelPersonReads.workspaceId, team.workspaceId));
    return rows.map((row) => row.slackUserId).toSorted();
  });

/** The Slack channel row `slackChannelId` as stored. */
const storedChannel = (team: Team, slackChannelId: string) =>
  Effect.gen(function* () {
    const [row] = yield* drizzleOf(yield* Database)
      .select({
        isPrivate: slackChannels.isPrivate,
        isArchived: slackChannels.isArchived,
        isDeleted: slackChannels.isDeleted,
        gone: slackChannels.gone,
      })
      .from(slackChannels)
      .where(
        and(
          eq(slackChannels.workspaceId, team.workspaceId),
          eq(slackChannels.slackChannelId, slackChannelId),
        ),
      );
    assert.isDefined(row);
    return row;
  });

/** The link `linkId` as stored. */
const storedLink = (linkId: string) =>
  Effect.gen(function* () {
    const [row] = yield* drizzleOf(yield* Database)
      .select({
        status: slackLinks.status,
        unlinkedReason: slackLinks.unlinkedReason,
        slackChannelId: slackLinks.slackChannelId,
      })
      .from(slackLinks)
      .where(eq(slackLinks.id, linkId));
    assert.isDefined(row);
    return row;
  });

/** Reads every person's own channels that are due, each from `pages`, under one lease. */
const readPeople = (team: Team, pages: ReadonlyMap<string, ReadonlyArray<SlackChannelInput>>) =>
  Effect.gen(function* () {
    const lease = yield* claim(team);
    assert.isFalse(lease.due);
    let linksChanged = false;
    while (true) {
      const person = yield* nextSlackChannelsPersonRead({ lease, slackUserIds: [...pages.keys()] });
      if (person === undefined) {
        break;
      }
      const saved = yield* saveSlackChannelsPersonPage({
        lease,
        person,
        channels: pages.get(person.slackUserId) ?? [],
        nextCursor: null,
      });
      assert.isTrue(saved.saved);
      linksChanged ||= saved.linksChanged;
    }
    yield* releaseSlackChannelsRead({ lease, stillDue: true });
    return { linksChanged };
  });

/** A full read restarted and its lease claimed, with its `list` phase saved. */
const startFullRead = (team: Team, listed: ReadonlyArray<SlackChannelInput>) =>
  Effect.gen(function* () {
    yield* requestSlackChannelsRefresh(yield* team.memberOf(team.owner));
    const lease = yield* claim(team);
    assert.isTrue(lease.due);
    assert.isTrue(
      (yield* saveSlackChannelsListPage({ lease, channels: listed, nextCursor: null })).saved,
    );
    return lease;
  });

describe("who left a private channel", () => {
  it.live("is never put back by a page fetched before they left", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        yield* team.connect(team.member, "U0000MEM01", "own");
        const secret = channel("G0000SEC01", "secret", { isPrivate: true });
        yield* read(team, [], [["U0000MEM01", [secret]]]);
        assert.isTrue(yield* isMemberRow(team, "G0000SEC01", "U0000MEM01"));
        // A read starts; its page of the member's channels is fetched while
        // they are still in "secret", and saved after their leave.
        const lease = yield* startFullRead(team, []);
        yield* applySlackChannelEvent({
          teamId: team.teamId,
          event: { kind: "memberLeft", slackChannelId: "G0000SEC01", slackUserId: "U0000MEM01" },
          eventTime: 1_700_000_100,
        });
        assert.isTrue(
          (yield* saveSlackChannelsMemberPage({
            lease,
            slackUserId: "U0000MEM01",
            channels: [secret],
            nextCursor: null,
          })).saved,
        );
        assert.isTrue(yield* endSlackChannelsRead({ lease }));
        assert.isFalse(yield* isMemberRow(team, "G0000SEC01", "U0000MEM01"));
        assert.notInclude(
          (yield* tabOf(team, team.member)).map((row) => row.name),
          "secret",
        );
        // A read that starts after the leave puts them back, if Slack says so.
        yield* requestSlackChannelsRefresh(yield* team.memberOf(team.owner));
        yield* read(team, [], [["U0000MEM01", [secret]]]);
        assert.isTrue(yield* isMemberRow(team, "G0000SEC01", "U0000MEM01"));
      }),
    ),
  );

  it.live(
    "is not put back by a join Slack dispatched before the leave, whose own channels are read instead",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* team.connect(team.member, "U0000MEM01", "own");
          const secret = channel("G0000SEC01", "secret", { isPrivate: true });
          yield* read(team, [], [["U0000MEM01", [secret]]]);
          yield* readPeople(team, new Map([["U0000MEM01", [secret]]]));
          assert.deepStrictEqual(yield* personReadsDue(team), []);
          yield* applySlackChannelEvent({
            teamId: team.teamId,
            event: { kind: "memberLeft", slackChannelId: "G0000SEC01", slackUserId: "U0000MEM01" },
            eventTime: 1_700_000_100,
          });
          // The join came first in Slack, and reaches Zeke late.
          const late = yield* applySlackChannelEvent({
            teamId: team.teamId,
            event: {
              kind: "memberJoined",
              slackChannelId: "G0000SEC01",
              slackUserId: "U0000MEM01",
            },
            eventTime: 1_700_000_050,
          });
          assert.deepStrictEqual(late, {
            workspaceId: team.workspaceId,
            changed: false,
            readDue: true,
            linksChanged: false,
          });
          assert.isFalse(yield* isMemberRow(team, "G0000SEC01", "U0000MEM01"));
          assert.deepStrictEqual(yield* personReadsDue(team), ["U0000MEM01"]);
          // A join dispatched after the leave counts.
          yield* applySlackChannelEvent({
            teamId: team.teamId,
            event: {
              kind: "memberJoined",
              slackChannelId: "G0000SEC01",
              slackUserId: "U0000MEM01",
            },
            eventTime: 1_700_000_200,
          });
          assert.isTrue(yield* isMemberRow(team, "G0000SEC01", "U0000MEM01"));
        }),
      ),
  );

  it.live(
    "is not put in a new channel by a link whose first read of who is in it came before the leave",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* team.connect(team.member, "U0000MEM01", "own");
          yield* read(
            team,
            [channel("C0000DES01", "design")],
            [
              ["U0000MEM01", [channel("C0000DES01", "design")]],
              ["U0000OWN01", [channel("C0000DES01", "design")]],
            ],
          );
          const row = rowNamed(yield* tabOf(team, team.owner), "design");
          const drizzle = drizzleOf(yield* Database);
          const holding = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          // Another Slack write holds the lock while the link starts.
          const holder = yield* inTransaction(drizzle, (tx) =>
            Effect.gen(function* () {
              yield* lockSlackOf(tx, team.workspaceId);
              yield* Deferred.succeed(holding, undefined);
              yield* Deferred.await(release);
              yield* tx
                .delete(slackChannelMembers)
                .where(
                  and(
                    eq(slackChannelMembers.workspaceId, team.workspaceId),
                    eq(slackChannelMembers.slackUserId, "U0000MEM01"),
                  ),
                );
            }).pipe(Effect.mapError(toDatabaseError)),
          ).pipe(Effect.forkChild);
          yield* Deferred.await(holding);
          const linking = yield* linkSlackChannel(yield* team.memberOf(team.owner), {
            slackChannelRowId: row.id,
            target: { kind: "new" },
          }).pipe(Effect.forkChild);
          // The link has read who is in it, and waits for the lock.
          yield* Effect.sleep("300 millis");
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(holder);
          const made = yield* Fiber.join(linking);
          assert.deepStrictEqual(made.addedUserIds, [team.owner]);
        }),
      ),
    timeout,
  );
});

describe("a stale page", () => {
  it.live("never undoes a delete or an archive Slack's event said since its read started", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        yield* readUsual(team);
        const lease = yield* startFullRead(team, []);
        yield* applySlackChannelEvent({
          teamId: team.teamId,
          event: { kind: "deleted", slackChannelId: "C0000DES01" },
        });
        yield* applySlackChannelEvent({
          teamId: team.teamId,
          event: { kind: "archived", slackChannelId: "C0000GEN01", archived: true },
          eventTime: 1_700_000_100,
        });
        // Fetched before both events.
        yield* saveSlackChannelsMemberPage({
          lease,
          slackUserId: "U0000OWN01",
          channels: [channel("C0000GEN01", "general"), channel("C0000DES01", "design")],
          nextCursor: null,
        });
        assert.isTrue(yield* endSlackChannelsRead({ lease }));
        assert.isTrue((yield* storedChannel(team, "C0000DES01")).isDeleted);
        assert.isTrue((yield* storedChannel(team, "C0000GEN01")).isArchived);
        // A read started after the archive takes Slack's word again.
        yield* requestSlackChannelsRefresh(yield* team.memberOf(team.owner));
        yield* read(team, [channel("C0000GEN01", "general")], []);
        assert.isFalse((yield* storedChannel(team, "C0000GEN01")).isArchived);
      }),
    ),
  );
});

describe("a channel made private unseen", () => {
  it.live(
    "is made private by any private channel's event about a row held as public, unlinking its public link",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* readUsual(team);
          const made = yield* linkSlackChannel(yield* team.memberOf(team.owner), {
            slackChannelRowId: rowNamed(yield* tabOf(team, team.owner), "design").id,
            target: { kind: "new" },
          });
          const outcome = yield* applySlackChannelEvent({
            teamId: team.teamId,
            event: {
              kind: "renamed",
              slackChannelId: "C0000DES01",
              name: "design-team",
              inPrivate: true,
            },
          });
          assert.deepStrictEqual(outcome, {
            workspaceId: team.workspaceId,
            changed: true,
            readDue: true,
            linksChanged: true,
          });
          assert.isTrue((yield* storedChannel(team, "C0000DES01")).isPrivate);
          assert.deepStrictEqual(yield* storedLink(made.linkId), {
            status: "unlinked",
            unlinkedReason: "now-private",
            slackChannelId: "C0000DES01",
          });
          // The read starts afresh.
          const [state] = yield* drizzleOf(yield* Database)
            .select({ due: slackChannelReads.due })
            .from(slackChannelReads)
            .where(eq(slackChannelReads.workspaceId, team.workspaceId));
          assert.isTrue(state?.due);
        }),
      ),
  );

  it.live(
    "is looked at again when someone joins it linked, or after a read did not see it, through their own channels",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* readUsual(team);
          yield* team.connect(team.member, "U0000MEM01", "own");
          yield* readPeople(team, new Map([["U0000MEM01", []]]));
          const made = yield* linkSlackChannel(yield* team.memberOf(team.owner), {
            slackChannelRowId: rowNamed(yield* tabOf(team, team.owner), "design").id,
            target: { kind: "new" },
          });
          const joined = yield* applySlackChannelEvent({
            teamId: team.teamId,
            event: {
              kind: "memberJoined",
              slackChannelId: "C0000DES01",
              slackUserId: "U0000MEM01",
            },
            eventTime: 1_700_000_000,
          });
          assert.deepStrictEqual(joined, {
            workspaceId: team.workspaceId,
            changed: true,
            readDue: true,
            linksChanged: false,
          });
          assert.deepStrictEqual(yield* personReadsDue(team), ["U0000MEM01"]);
          // Their own channels say it is private now: the public link goes.
          const people = yield* readPeople(
            team,
            new Map([["U0000MEM01", [channel("C0000DES01", "design", { isPrivate: true })]]]),
          );
          assert.isTrue(people.linksChanged);
          assert.strictEqual((yield* storedLink(made.linkId)).unlinkedReason, "now-private");

          // A channel the last read did not see: a join reads the joiner's channels too.
          yield* requestSlackChannelsRefresh(yield* team.memberOf(team.owner));
          yield* read(team, [], [["U0000OWN01", []]]);
          assert.isTrue((yield* storedChannel(team, "C0000NOR01")).gone);
          const intoGone = yield* applySlackChannelEvent({
            teamId: team.teamId,
            event: {
              kind: "memberJoined",
              slackChannelId: "C0000NOR01",
              slackUserId: "U0000MEM01",
            },
            eventTime: 1_700_000_000,
          });
          assert.isTrue(intoGone?.readDue);
          assert.deepStrictEqual(yield* personReadsDue(team), ["U0000MEM01"]);
        }),
      ),
  );

  it.live("receives no message while its Slack channel is gone, deleted or archived", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        yield* readUsual(team);
        const made = yield* linkSlackChannel(yield* team.memberOf(team.owner), {
          slackChannelRowId: rowNamed(yield* tabOf(team, team.owner), "design").id,
          target: { kind: "new" },
        });
        const find = findLinkedChannel({ teamId: team.teamId, slackChannelId: "C0000DES01" });
        const linked = yield* find;
        assert.strictEqual(linked?.channelId, made.channelId);
        assert.strictEqual(linked?.channelVisibility, "public");
        const archive = (archived: boolean) =>
          applySlackChannelEvent({
            teamId: team.teamId,
            event: { kind: "archived", slackChannelId: "C0000DES01", archived },
          });
        yield* archive(true);
        assert.isUndefined(yield* find);
        // An unarchive alone never makes it linkable again: the read it
        // starts does, once Slack confirms it.
        assert.isTrue((yield* archive(false))?.readDue);
        assert.isUndefined(yield* find);
        yield* read(team, [channel("C0000GEN01", "general"), channel("C0000DES01", "design")], []);
        assert.isDefined(yield* find);
        // A complete read that does not see it.
        yield* requestSlackChannelsRefresh(yield* team.memberOf(team.owner));
        yield* read(team, [channel("C0000GEN01", "general")], [["U0000OWN01", []]]);
        assert.isUndefined(yield* find);
        yield* requestSlackChannelsRefresh(yield* team.memberOf(team.owner));
        yield* read(team, [channel("C0000DES01", "design")], [["U0000OWN01", []]]);
        assert.isDefined(yield* find);
        yield* applySlackChannelEvent({
          teamId: team.teamId,
          event: { kind: "deleted", slackChannelId: "C0000DES01" },
        });
        assert.isUndefined(yield* find);
      }),
    ),
  );
});

describe("someone connecting their own account", () => {
  it.live(
    "never restarts a read under way, and their own channels are read once it ends",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const lease = yield* claim(team);
          assert.isTrue(
            (yield* saveSlackChannelsListPage({
              lease,
              channels: [channel("C0000GEN01", "general")],
              nextCursor: "page-2",
            })).saved,
          );
          yield* team.connect(team.member, "U0000MEM01", "own");
          yield* team.connect(team.admin, "U0000ADM01", "own");
          // The run goes on where it was.
          assert.isTrue(
            (yield* saveSlackChannelsListPage({ lease, channels: [], nextCursor: null })).saved,
          );
          assert.isTrue(
            (yield* saveSlackChannelsMemberPage({
              lease,
              slackUserId: "U0000OWN01",
              channels: [channel("C0000GEN01", "general")],
              nextCursor: null,
            })).saved,
          );
          assert.isTrue(yield* endSlackChannelsRead({ lease }));
          assert.deepStrictEqual(yield* personReadsDue(team), ["U0000ADM01", "U0000MEM01"]);
          // Then their own channels, private ones included, without the list.
          yield* readPeople(
            team,
            new Map([
              ["U0000ADM01", []],
              ["U0000MEM01", [channel("G0000SEC01", "secret", { isPrivate: true })]],
            ]),
          );
          assert.deepStrictEqual(yield* personReadsDue(team), []);
          assert.include(
            (yield* tabOf(team, team.member)).map((row) => row.name),
            "secret",
          );
          assert.notInclude(
            (yield* tabOf(team, team.admin)).map((row) => row.name),
            "secret",
          );
        }),
      ),
    timeout,
  );

  it.live("a person read replaced by a newer one saves nothing of the older", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        yield* readUsual(team);
        yield* team.connect(team.member, "U0000MEM01", "own");
        const lease = yield* claim(team);
        const person = yield* nextSlackChannelsPersonRead({ lease, slackUserIds: ["U0000MEM01"] });
        assert.isDefined(person);
        // A join to a linked channel starts their read again meanwhile.
        yield* linkSlackChannel(yield* team.memberOf(team.owner), {
          slackChannelRowId: rowNamed(yield* tabOf(team, team.owner), "design").id,
          target: { kind: "new" },
        });
        yield* applySlackChannelEvent({
          teamId: team.teamId,
          event: { kind: "memberJoined", slackChannelId: "C0000DES01", slackUserId: "U0000MEM01" },
          eventTime: 1_700_000_000,
        });
        yield* saveSlackChannelsPersonPage({
          lease,
          person,
          channels: [channel("G0000SEC01", "secret", { isPrivate: true })],
          nextCursor: null,
        });
        assert.isFalse(yield* isMemberRow(team, "G0000SEC01", "U0000MEM01"));
        assert.deepStrictEqual(yield* personReadsDue(team), ["U0000MEM01"]);
      }),
    ),
  );
});

describe("a channel id that changes onto one with a link", () => {
  it.live(
    "keeps the older active link and turns the other off",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          for (const olderOnOld of [true, false]) {
            const team = yield* makeTeam;
            // Only a private channel's id changes: a read stored the new id already.
            const hiring = channel("G0000HIR01", "hiring", { isPrivate: true });
            const budget = channel("G0000BUD01", "budget", { isPrivate: true });
            yield* read(team, [], [["U0000OWN01", [hiring, budget]]]);
            const owner = yield* team.memberOf(team.owner);
            const rows = yield* tabOf(team, team.owner);
            const link = (name: string) =>
              linkSlackChannel(owner, {
                slackChannelRowId: rowNamed(rows, name).id,
                target: { kind: "new" },
              });
            const first = yield* link(olderOnOld ? "hiring" : "budget");
            // Linked a moment later, so the order is plain.
            yield* Effect.sleep("20 millis");
            const second = yield* link(olderOnOld ? "budget" : "hiring");
            // A message of each id in the map, and one `ts` both ids map.
            for (const [slackChannelId, slackTs] of [
              ["G0000HIR01", "1700000001.000100"],
              ["G0000HIR01", "1700000002.000100"],
              ["G0000BUD01", "1700000002.000100"],
            ] as const) {
              const linkedNow = yield* findLinkedChannel({ teamId: team.teamId, slackChannelId });
              assert.isDefined(linkedNow);
              if (linkedNow !== undefined) {
                yield* recordSkippedSlackMessage(linkedNow, { slackTs });
              }
            }
            const outcome = yield* applySlackChannelEvent({
              teamId: team.teamId,
              event: { kind: "idChanged", oldChannelId: "G0000HIR01", newChannelId: "G0000BUD01" },
            });
            // A fresh read, and a read of who was in either, say what is true now.
            assert.deepStrictEqual(outcome, {
              workspaceId: team.workspaceId,
              changed: true,
              readDue: true,
              linksChanged: true,
            });
            assert.deepStrictEqual(yield* personReadsDue(team), ["U0000OWN01"]);
            assert.deepStrictEqual(yield* storedLink(first.linkId), {
              status: "active",
              unlinkedReason: null,
              slackChannelId: "G0000BUD01",
            });
            assert.deepStrictEqual(yield* storedLink(second.linkId), {
              status: "unlinked",
              unlinkedReason: null,
              slackChannelId: olderOnOld ? "G0000BUD01" : "G0000HIR01",
            });
            const linked = yield* findLinkedChannel({
              teamId: team.teamId,
              slackChannelId: "G0000BUD01",
            });
            assert.strictEqual(linked?.channelId, first.channelId);
            assert.isTrue((yield* storedChannel(team, "G0000HIR01")).gone);
            // Who was in the old one is in the new one.
            assert.isTrue(yield* isMemberRow(team, "G0000BUD01", "U0000OWN01"));
            // The old id's messages are the new id's, so none is copied again;
            // each keeps its Zeke channel, so one `ts` mapped in both links'
            // channels is two rows, one per Zeke channel.
            const map = yield* slackMessageMapForTests(team.workspaceId);
            assert.deepStrictEqual(
              map.map(([slackChannelId, , slackTs]) => [slackChannelId, slackTs]),
              [
                ["G0000BUD01", "1700000001.000100"],
                ["G0000BUD01", "1700000002.000100"],
                ["G0000BUD01", "1700000002.000100"],
              ],
            );
          }
        }),
      ),
    timeout,
  );
});

describe("the Channels tab's count", () => {
  it.live(
    "is read through indexes, never a check per channel row, and matches the tab",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* team.connect(team.member, "U0000MEM01", "own");
          yield* readUsual(team);
          yield* readPeople(
            team,
            new Map([["U0000MEM01", [channel("G0000SEC01", "secret", { isPrivate: true })]]]),
          );
          const owner = yield* team.memberOf(team.owner);
          // A linked public channel that is archived still counts.
          yield* linkSlackChannel(owner, {
            slackChannelRowId: rowNamed(yield* tabOf(team, team.owner), "design").id,
            target: { kind: "new" },
          });
          yield* applySlackChannelEvent({
            teamId: team.teamId,
            event: { kind: "archived", slackChannelId: "C0000DES01", archived: true },
          });
          for (const userId of [team.owner, team.admin, team.member]) {
            assert.strictEqual(
              yield* countSlackChannels(yield* team.memberOf(userId)),
              (yield* tabOf(team, userId)).length,
            );
          }
          const drizzle = drizzleOf(yield* Database);
          yield* analyzePlanDatabase;
          const plan = yield* inTransaction(drizzle, (tx) =>
            Effect.gen(function* () {
              // Sequential scans off only: the planner still prefers the
              // index to a bitmap scan.
              yield* tx.execute(sql`set local enable_seqscan = off`);
              const result = yield* tx.execute(
                sql`explain (format json) ${countSlackChannelsStatement(owner)}`,
              );
              return JSON.stringify(result.rows);
            }).pipe(Effect.mapError(toDatabaseError)),
          );
          assert.include(plan, `"Index Name":"slack_channels_listed_public_idx"`);
          assert.include(plan, `"Node Type":"Index Only Scan"`);
          assert.notInclude(plan, `"Node Type":"Seq Scan"`);
          // No subplan runs per channel row.
          assert.notInclude(plan, `"Parent Relationship":"SubPlan"`);
        }),
      ),
    planTestTimeout,
  );
});

describe("Slack's rate limit on boundary reads", () => {
  it.live("pauses every boundary read of the workspace until it is over", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        yield* readUsual(team);
        const made = yield* linkSlackChannel(yield* team.memberOf(team.owner), {
          slackChannelRowId: rowNamed(yield* tabOf(team, team.owner), "design").id,
          target: { kind: "new" },
        });
        const ids = { workspaceId: team.workspaceId, linkId: made.linkId };
        const listed = () =>
          listSlackLinksToRead({ limit: 10, onlyWorkspaceIds: [team.workspaceId] });
        assert.isFalse((yield* findSlackLinkToRead(ids))?.paused);
        assert.lengthOf(yield* listed(), 1);
        yield* pauseSlackLinkBoundaryReads({ workspaceId: team.workspaceId, seconds: 30 });
        assert.isTrue((yield* findSlackLinkToRead(ids))?.paused);
        assert.lengthOf(yield* listed(), 0);
        // Over: read again.
        yield* drizzleOf(yield* Database).execute(
          sql`update slack_channel_reads set boundary_paused_until = now() - interval '1 second' where workspace_id = ${team.workspaceId}::uuid`,
        );
        assert.lengthOf(yield* listed(), 1);
      }),
    ),
  );
});

const names = (choices: ReadonlyArray<{ readonly name: string }>) =>
  choices.map((choice) => choice.name);

describe("the link dialog's choices and a row after a change", () => {
  it.live(
    "offer the person's channels in no link, private ones for a private Slack channel, with their counts",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* readUsual(team);
          const owner = yield* team.memberOf(team.owner);
          const launch = yield* createChannel(owner, { name: "launch", visibility: "public" });
          yield* addToChannel(team, team.owner, launch.id, team.member);
          yield* createChannel(owner, { name: "board", visibility: "private" });
          // Another admin's private channel: not the owner's to offer.
          const admin = yield* team.memberOf(team.admin);
          yield* createChannel(admin, { name: "admins", visibility: "private" });
          const rows = yield* tabOf(team, team.owner);
          const forDesign = yield* listSlackLinkChoices(owner, rowNamed(rows, "design").id);
          assert.deepStrictEqual(names(forDesign), ["board", "general", "launch"]);
          assert.strictEqual(forDesign.find((choice) => choice.name === "launch")?.memberCount, 2);
          // A private Slack channel: private channels only.
          assert.deepStrictEqual(
            names(yield* listSlackLinkChoices(owner, rowNamed(rows, "hiring").id)),
            ["board"],
          );
          // A linked channel is offered no more, and a linked Slack channel has no choices.
          const made = yield* linkSlackChannel(owner, {
            slackChannelRowId: rowNamed(rows, "general").id,
            target: { kind: "existing", channelId: launch.id },
          });
          assert.deepStrictEqual(
            names(yield* listSlackLinkChoices(owner, rowNamed(rows, "design").id)),
            ["board", "general"],
          );
          assert.instanceOf(
            yield* listSlackLinkChoices(owner, rowNamed(rows, "general").id).pipe(Effect.flip),
            SlackChannelMissing,
          );
          // The row as the tab shows it now.
          const row = yield* findSlackChannelRow(owner, rowNamed(rows, "general").id);
          assert.strictEqual(row?.link?.id, made.linkId);
          assert.strictEqual(row?.link?.channel?.name, "launch");
          // A private Slack channel the person is not in is no row of theirs.
          assert.isUndefined(yield* findSlackChannelRow(admin, rowNamed(rows, "hiring").id));
          assert.instanceOf(
            yield* listSlackLinkChoices(admin, rowNamed(rows, "hiring").id).pipe(Effect.flip),
            SlackChannelMissing,
          );
          // A member chooses nothing.
          assert.instanceOf(
            yield* listSlackLinkChoices(
              yield* team.memberOf(team.member),
              rowNamed(rows, "design").id,
            ).pipe(Effect.flip),
            WorkspaceRoleNotAllowed,
          );
        }),
      ),
  );
});

/** The departure of `slackUserId` from Slack channel `slackChannelId`, as stored. */
const departureOf = (team: Team, slackChannelId: string, slackUserId: string) =>
  Effect.gen(function* () {
    const [row] = yield* drizzleOf(yield* Database)
      .select({
        leftAt: sql<string>`${slackChannelDepartures.leftAt}::text`,
        leftEventTime: sql<string | null>`${slackChannelDepartures.leftEventTime}::text`,
      })
      .from(slackChannelDepartures)
      .where(
        and(
          eq(slackChannelDepartures.workspaceId, team.workspaceId),
          eq(slackChannelDepartures.slackChannelId, slackChannelId),
          eq(slackChannelDepartures.slackUserId, slackUserId),
        ),
      );
    return row;
  });

/** The name and share of Slack channel row `slackChannelId`, as stored. */
const namedChannel = (team: Team, slackChannelId: string) =>
  Effect.gen(function* () {
    const [row] = yield* drizzleOf(yield* Database)
      .select({ name: slackChannels.name, isShared: slackChannels.isShared })
      .from(slackChannels)
      .where(
        and(
          eq(slackChannels.workspaceId, team.workspaceId),
          eq(slackChannels.slackChannelId, slackChannelId),
        ),
      );
    assert.isDefined(row);
    return row;
  });

/** The read of `slackUserId`'s own channels, as stored. */
const personReadOf = (team: Team, slackUserId: string) =>
  Effect.gen(function* () {
    const [row] = yield* drizzleOf(yield* Database)
      .select({
        cursor: slackChannelPersonReads.cursor,
        startedAt: sql<string>`${slackChannelPersonReads.startedAt}::text`,
        dueAgain: slackChannelPersonReads.dueAgain,
      })
      .from(slackChannelPersonReads)
      .where(
        and(
          eq(slackChannelPersonReads.workspaceId, team.workspaceId),
          eq(slackChannelPersonReads.slackUserId, slackUserId),
        ),
      );
    assert.isDefined(row);
    return row;
  });

/** Slack's `event_time` `seconds` from now. */
const eventTimeIn = (seconds: number) => Math.floor(Date.now() / 1000) + seconds;

describe("a leave Slack dispatched before the person was back in", () => {
  it.live("never takes them out again, and leaves the leave noted as it was", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        yield* team.connect(team.member, "U0000MEM01", "own");
        const design = channel("C0000DES01", "design");
        yield* read(
          team,
          [design],
          [
            ["U0000MEM01", []],
            ["U0000OWN01", [design]],
          ],
        );
        const event = (kind: "memberJoined" | "memberLeft", eventTime: number) =>
          applySlackChannelEvent({
            teamId: team.teamId,
            event: { kind, slackChannelId: "C0000DES01", slackUserId: "U0000MEM01" },
            eventTime,
          });
        const isIn = isMemberRow(team, "C0000DES01", "U0000MEM01");
        yield* event("memberJoined", 1_700_000_200);
        assert.isTrue(yield* isIn);
        // A leave from before that join, delivered late: their own channels
        // are read, which say whether they are in.
        const late = yield* event("memberLeft", 1_700_000_150);
        assert.deepStrictEqual(late, {
          workspaceId: team.workspaceId,
          changed: false,
          readDue: true,
          linksChanged: false,
        });
        assert.deepStrictEqual(yield* personReadsDue(team), ["U0000MEM01"]);
        assert.isTrue(yield* isIn);
        assert.isUndefined(yield* departureOf(team, "C0000DES01", "U0000MEM01"));
        // They leave, and join again.
        yield* event("memberLeft", 1_700_000_300);
        assert.isFalse(yield* isIn);
        const noted = yield* departureOf(team, "C0000DES01", "U0000MEM01");
        assert.isDefined(noted);
        yield* event("memberJoined", 1_700_000_400);
        assert.isTrue(yield* isIn);
        // Slack sends that leave again.
        assert.isFalse((yield* event("memberLeft", 1_700_000_300))?.changed);
        assert.isTrue(yield* isIn);
        assert.deepStrictEqual(yield* departureOf(team, "C0000DES01", "U0000MEM01"), noted);
        // A leave after the join counts.
        assert.isTrue((yield* event("memberLeft", 1_700_000_500))?.changed);
        assert.isFalse(yield* isIn);
      }),
    ),
  );
});

describe("a private channel's event dispatched before the channel was made public", () => {
  it.live("never makes it private again nor unlinks it; a later one does", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const hiring = channel("G0000HIR01", "hiring", { isPrivate: true });
        yield* read(team, [], [["U0000OWN01", [hiring]]]);
        yield* applySlackChannelEvent({
          teamId: team.teamId,
          event: { kind: "madePublic", slackChannelId: "G0000HIR01" },
          eventTime: eventTimeIn(-100),
        });
        // The read Slack's message started confirms it.
        const madePublic = channel("G0000HIR01", "hiring");
        yield* read(team, [madePublic], [["U0000OWN01", [madePublic]]]);
        assert.isFalse((yield* storedChannel(team, "G0000HIR01")).isPrivate);
        const made = yield* linkSlackChannel(yield* team.memberOf(team.owner), {
          slackChannelRowId: rowNamed(yield* tabOf(team, team.owner), "hiring").id,
          target: { kind: "new" },
        });
        const privateEvent = (eventTime: number) =>
          applySlackChannelEvent({
            teamId: team.teamId,
            event: {
              kind: "archived",
              slackChannelId: "G0000HIR01",
              archived: false,
              inPrivate: true,
            },
            eventTime,
          });
        // `group_unarchive` from while it was private, delivered late: an
        // unarchive only starts a read, and it does not make the row private.
        const stale = yield* privateEvent(eventTimeIn(-200));
        assert.isFalse(stale?.changed);
        assert.isFalse(stale?.linksChanged);
        assert.isFalse((yield* storedChannel(team, "G0000HIR01")).isPrivate);
        assert.strictEqual((yield* storedLink(made.linkId)).status, "active");
        // One dispatched since: it is private again.
        const fresh = yield* privateEvent(eventTimeIn(60));
        assert.isTrue(fresh?.linksChanged);
        assert.isTrue((yield* storedChannel(team, "G0000HIR01")).isPrivate);
        assert.strictEqual((yield* storedLink(made.linkId)).unlinkedReason, "now-private");
      }),
    ),
  );
});

describe("a stale page and an event's rename or share", () => {
  it.live(
    "never undoes either, nor says a linked channel was renamed, until a read started after them",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* readUsual(team);
          yield* linkSlackChannel(yield* team.memberOf(team.owner), {
            slackChannelRowId: rowNamed(yield* tabOf(team, team.owner), "design").id,
            target: { kind: "new" },
          });
          const lease = yield* startFullRead(team, []);
          yield* applySlackChannelEvent({
            teamId: team.teamId,
            event: { kind: "renamed", slackChannelId: "C0000DES01", name: "design-team" },
            eventTime: eventTimeIn(0),
          });
          yield* applySlackChannelEvent({
            teamId: team.teamId,
            event: { kind: "shared", slackChannelId: "C0000GEN01", shared: true },
            eventTime: eventTimeIn(0),
          });
          // Fetched before both events.
          const page = yield* saveSlackChannelsMemberPage({
            lease,
            slackUserId: "U0000OWN01",
            channels: [channel("C0000GEN01", "general"), channel("C0000DES01", "design")],
            nextCursor: null,
          });
          assert.isTrue(page.saved);
          assert.isFalse(page.linksChanged);
          assert.isTrue(yield* endSlackChannelsRead({ lease }));
          assert.strictEqual((yield* namedChannel(team, "C0000DES01")).name, "design-team");
          assert.isTrue((yield* namedChannel(team, "C0000GEN01")).isShared);
          // A read started after them takes Slack's word again.
          yield* requestSlackChannelsRefresh(yield* team.memberOf(team.owner));
          const again = yield* read(
            team,
            [channel("C0000GEN01", "general"), channel("C0000DES01", "design")],
            [],
          );
          assert.isTrue(again.linksChanged);
          assert.strictEqual((yield* namedChannel(team, "C0000DES01")).name, "design");
          assert.isFalse((yield* namedChannel(team, "C0000GEN01")).isShared);
        }),
      ),
  );
});

describe("a channel id that changes on a row held as public", () => {
  it.live("makes it private, as only a private channel's id changes, unlinking its link", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        yield* readUsual(team);
        const made = yield* linkSlackChannel(yield* team.memberOf(team.owner), {
          slackChannelRowId: rowNamed(yield* tabOf(team, team.owner), "design").id,
          target: { kind: "new" },
        });
        const outcome = yield* applySlackChannelEvent({
          teamId: team.teamId,
          event: { kind: "idChanged", oldChannelId: "C0000DES01", newChannelId: "C0000DES02" },
        });
        assert.deepStrictEqual(outcome, {
          workspaceId: team.workspaceId,
          changed: true,
          readDue: true,
          linksChanged: true,
        });
        assert.isTrue((yield* storedChannel(team, "C0000DES02")).isPrivate);
        assert.deepStrictEqual(yield* storedLink(made.linkId), {
          status: "unlinked",
          unlinkedReason: "now-private",
          slackChannelId: "C0000DES02",
        });
        const [state] = yield* drizzleOf(yield* Database)
          .select({ due: slackChannelReads.due })
          .from(slackChannelReads)
          .where(eq(slackChannelReads.workspaceId, team.workspaceId));
        assert.isTrue(state?.due);
      }),
    ),
  );
});

describe("a person read made due again", () => {
  it.live(
    "goes on past its first page and starts afresh after its last; before its first page saved, it is replaced",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* readUsual(team);
          yield* team.connect(team.member, "U0000MEM01", "own");
          yield* linkSlackChannel(yield* team.memberOf(team.owner), {
            slackChannelRowId: rowNamed(yield* tabOf(team, team.owner), "design").id,
            target: { kind: "new" },
          });
          // A join to a linked channel makes their own channels due again.
          const joinDesign = (eventTime: number) =>
            applySlackChannelEvent({
              teamId: team.teamId,
              event: {
                kind: "memberJoined",
                slackChannelId: "C0000DES01",
                slackUserId: "U0000MEM01",
              },
              eventTime,
            });
          const secret = channel("G0000SEC01", "secret", { isPrivate: true });
          const lease = yield* claim(team);
          const next = nextSlackChannelsPersonRead({ lease, slackUserIds: ["U0000MEM01"] });
          const person = yield* next;
          assert.isDefined(person);
          const first = yield* saveSlackChannelsPersonPage({
            lease,
            person,
            channels: [secret],
            nextCursor: "page-2",
          });
          assert.deepStrictEqual(first, { saved: true, linksChanged: false, replaced: false });
          yield* joinDesign(1_700_000_000);
          // Past its first page: it goes on, due again.
          assert.deepStrictEqual(yield* personReadOf(team, "U0000MEM01"), {
            cursor: "page-2",
            startedAt: person.startedAt,
            dueAgain: true,
          });
          const last = yield* saveSlackChannelsPersonPage({
            lease,
            person,
            channels: [],
            nextCursor: null,
          });
          assert.isFalse(last.replaced);
          assert.isTrue(yield* isMemberRow(team, "G0000SEC01", "U0000MEM01"));
          // Its last page starts a fresh read of them.
          const fresh = yield* personReadOf(team, "U0000MEM01");
          assert.strictEqual(fresh.cursor, null);
          assert.isFalse(fresh.dueAgain);
          assert.notStrictEqual(fresh.startedAt, person.startedAt);
          // Made due again before its first page is saved: it is replaced.
          const again = yield* next;
          assert.isDefined(again);
          yield* joinDesign(1_700_000_100);
          const replaced = yield* saveSlackChannelsPersonPage({
            lease,
            person: again,
            channels: [],
            nextCursor: null,
          });
          assert.deepStrictEqual(replaced, { saved: true, linksChanged: false, replaced: true });
          assert.isTrue(yield* isMemberRow(team, "G0000SEC01", "U0000MEM01"));
          const newest = yield* next;
          assert.isDefined(newest);
          assert.notStrictEqual(newest.startedAt, again.startedAt);
          const done = yield* saveSlackChannelsPersonPage({
            lease,
            person: newest,
            channels: [secret, channel("C0000DES01", "design")],
            nextCursor: null,
          });
          assert.isFalse(done.replaced);
          assert.deepStrictEqual(yield* personReadsDue(team), []);
        }),
      ),
  );

  it.live("is the same read whatever text names when it started", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        yield* readUsual(team);
        yield* team.connect(team.member, "U0000MEM01", "own");
        const lease = yield* claim(team);
        const person = yield* nextSlackChannelsPersonRead({ lease, slackUserIds: ["U0000MEM01"] });
        assert.isDefined(person);
        // The same instant, to the microsecond, in another zone's words.
        const result = yield* drizzleOf(yield* Database).execute<{ text: string }>(
          sql`select to_char(${person.startedAt}::timestamptz at time zone 'Asia/Kolkata',
            'YYYY-MM-DD"T"HH24:MI:SS.US') || '+05:30' as text`,
        );
        const elsewhere = result.rows[0]?.text;
        assert.isDefined(elsewhere);
        assert.notStrictEqual(elsewhere, person.startedAt);
        const saved = yield* saveSlackChannelsPersonPage({
          lease,
          person: { ...person, startedAt: elsewhere },
          channels: [channel("G0000SEC01", "secret", { isPrivate: true })],
          nextCursor: null,
        });
        assert.isFalse(saved.replaced);
        assert.isTrue(yield* isMemberRow(team, "G0000SEC01", "U0000MEM01"));
        assert.deepStrictEqual(yield* personReadsDue(team), []);
      }),
    ),
  );
});

describe("the end of a read", () => {
  it.live("keeps a leave newer than a person read under way, however old", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        yield* team.connect(team.member, "U0000MEM01", "own");
        const drizzle = drizzleOf(yield* Database);
        // Their read started three days ago and is still under way.
        yield* drizzle
          .update(slackChannelPersonReads)
          .set({ startedAt: sql`now() - interval '3 days'`, cursor: "page-2" })
          .where(eq(slackChannelPersonReads.workspaceId, team.workspaceId));
        yield* drizzle.insert(slackChannelDepartures).values([
          {
            workspaceId: team.workspaceId,
            slackChannelId: "G0000SEC01",
            slackUserId: "U0000MEM01",
            leftAt: sql`now() - interval '2 days'`,
          },
          {
            workspaceId: team.workspaceId,
            slackChannelId: "G0000OLD01",
            slackUserId: "U0000MEM01",
            leftAt: sql`now() - interval '4 days'`,
          },
        ]);
        yield* read(team, [], [["U0000OWN01", []]]);
        assert.isDefined(yield* departureOf(team, "G0000SEC01", "U0000MEM01"));
        assert.isUndefined(yield* departureOf(team, "G0000OLD01", "U0000MEM01"));
        // With no person read under way, a day is enough.
        yield* drizzle
          .delete(slackChannelPersonReads)
          .where(eq(slackChannelPersonReads.workspaceId, team.workspaceId));
        yield* requestSlackChannelsRefresh(yield* team.memberOf(team.owner));
        yield* read(team, [], [["U0000OWN01", []]]);
        assert.isUndefined(yield* departureOf(team, "G0000SEC01", "U0000MEM01"));
      }),
    ),
  );
});

describe("a join and a leave in the same second", () => {
  it.live("leave the person out, whichever comes first, and read their own channels", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        for (const leaveFirst of [false, true]) {
          const team = yield* makeTeam;
          yield* team.connect(team.member, "U0000MEM01", "own");
          const design = channel("C0000DES01", "design");
          yield* read(
            team,
            [design],
            [
              ["U0000MEM01", []],
              ["U0000OWN01", [design]],
            ],
          );
          yield* readPeople(team, new Map([["U0000MEM01", []]]));
          const event = (kind: "memberJoined" | "memberLeft") =>
            applySlackChannelEvent({
              teamId: team.teamId,
              event: { kind, slackChannelId: "C0000DES01", slackUserId: "U0000MEM01" },
              eventTime: 1_700_000_100,
            });
          const kinds = ["memberJoined", "memberLeft"] as const;
          const outcomes = [];
          for (const kind of leaveFirst ? kinds.toReversed() : kinds) {
            outcomes.push(yield* event(kind));
          }
          assert.isFalse(yield* isMemberRow(team, "C0000DES01", "U0000MEM01"));
          assert.isTrue(outcomes.at(-1)?.readDue);
          assert.deepStrictEqual(yield* personReadsDue(team), ["U0000MEM01"]);
          // Their own channels say they are in: the read Zeke started counts.
          yield* readPeople(team, new Map([["U0000MEM01", [design]]]));
          assert.isTrue(yield* isMemberRow(team, "C0000DES01", "U0000MEM01"));
        }
      }),
    ),
  );

  it.live("an undated join never puts back someone who left, nor a join a leave undated", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        yield* team.connect(team.member, "U0000MEM01", "own");
        const design = channel("C0000DES01", "design");
        yield* read(
          team,
          [design],
          [
            ["U0000MEM01", []],
            ["U0000OWN01", [design]],
          ],
        );
        yield* readPeople(team, new Map([["U0000MEM01", []]]));
        const event = (kind: "memberJoined" | "memberLeft", eventTime: number | null) =>
          applySlackChannelEvent({
            teamId: team.teamId,
            event: { kind, slackChannelId: "C0000DES01", slackUserId: "U0000MEM01" },
            eventTime,
          });
        yield* event("memberLeft", null);
        const dated = yield* event("memberJoined", 1_700_000_100);
        assert.isTrue(dated?.readDue);
        assert.isFalse(yield* isMemberRow(team, "C0000DES01", "U0000MEM01"));
        yield* event("memberLeft", 1_700_000_200);
        const undated = yield* event("memberJoined", null);
        assert.isTrue(undated?.readDue);
        assert.isFalse(yield* isMemberRow(team, "C0000DES01", "U0000MEM01"));
      }),
    ),
  );

  it.live("a join notes when it saw them, so the end of their read keeps them", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        yield* team.connect(team.member, "U0000MEM01", "own");
        const design = channel("C0000DES01", "design");
        yield* read(
          team,
          [design],
          [
            ["U0000MEM01", [design]],
            ["U0000OWN01", [design]],
          ],
        );
        const seenAt = drizzleOf(yield* Database)
          .select({ seenAt: sql<string>`${slackChannelMembers.seenAt}::text` })
          .from(slackChannelMembers)
          .where(
            and(
              eq(slackChannelMembers.workspaceId, team.workspaceId),
              eq(slackChannelMembers.slackUserId, "U0000MEM01"),
            ),
          );
        const before = (yield* seenAt)[0]?.seenAt;
        yield* Effect.sleep("5 millis");
        yield* applySlackChannelEvent({
          teamId: team.teamId,
          event: { kind: "memberJoined", slackChannelId: "C0000DES01", slackUserId: "U0000MEM01" },
          eventTime: 1_700_000_100,
        });
        const after = (yield* seenAt)[0]?.seenAt;
        assert.isDefined(before);
        assert.isDefined(after);
        assert.notStrictEqual(after, before);
      }),
    ),
  );
});

describe("a private mark an event set wrongly", () => {
  it.live("is corrected by the read the event started", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        yield* readUsual(team);
        // A private channel's event, from before a conversion to public Zeke never heard of.
        const outcome = yield* applySlackChannelEvent({
          teamId: team.teamId,
          event: { kind: "renamed", slackChannelId: "C0000DES01", name: "design", inPrivate: true },
          eventTime: 1_700_000_100,
        });
        assert.isTrue(outcome?.readDue);
        assert.isTrue((yield* storedChannel(team, "C0000DES01")).isPrivate);
        // The read it started begins after the mark: its page says public, and counts.
        const lease = yield* claim(team);
        assert.isTrue(lease.due);
        const design = channel("C0000DES01", "design");
        assert.isTrue(
          (yield* saveSlackChannelsListPage({ lease, channels: [design], nextCursor: null })).saved,
        );
        assert.isFalse((yield* storedChannel(team, "C0000DES01")).isPrivate);
      }),
    ),
  );

  it.live(
    "a conversion to private older than the conversion to public changes nothing; in the same second it counts",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* readUsual(team);
          yield* applySlackChannelEvent({
            teamId: team.teamId,
            event: { kind: "madePublic", slackChannelId: "C0000DES01" },
            eventTime: 1_700_000_200,
          });
          const older = yield* applySlackChannelEvent({
            teamId: team.teamId,
            event: { kind: "madePrivate", slackChannelId: "C0000DES01" },
            eventTime: 1_700_000_100,
          });
          assert.isFalse(older?.changed);
          assert.isFalse((yield* storedChannel(team, "C0000DES01")).isPrivate);
          const tied = yield* applySlackChannelEvent({
            teamId: team.teamId,
            event: { kind: "madePrivate", slackChannelId: "C0000DES01" },
            eventTime: 1_700_000_200,
          });
          assert.isTrue(tied?.changed);
          assert.isTrue((yield* storedChannel(team, "C0000DES01")).isPrivate);
        }),
      ),
  );
});

/** The by-Slack-clock cases' events. */
const archive = (archived: boolean): SlackChannelEvent => ({
  kind: "archived",
  slackChannelId: "C0000DES01",
  archived,
});
const rename = (name: string): SlackChannelEvent => ({
  kind: "renamed",
  slackChannelId: "C0000GEN01",
  name,
});
const share = (shared: boolean): SlackChannelEvent => ({
  kind: "shared",
  slackChannelId: "C0000GEN01",
  shared,
});
describe("archives, renames and shares by Slack's own clock", () => {
  type Event = SlackChannelEvent;
  const cases: ReadonlyArray<{
    readonly name: string;
    /** Applied first, at second 200. */
    readonly before: Event;
    readonly event: Event;
    readonly at: number;
    readonly changed: boolean;
    readonly readDue: boolean;
    readonly stored: (team: Team) => Effect.Effect<unknown, unknown, Database>;
    readonly expected: unknown;
  }> = [
    {
      name: "an archive older than an unarchive changes nothing",
      before: archive(false),
      event: archive(true),
      at: 100,
      changed: false,
      readDue: false,
      stored: (team) => storedChannel(team, "C0000DES01").pipe(Effect.map((row) => row.isArchived)),
      expected: false,
    },
    {
      name: "an archive in the same second as an unarchive archives and starts a read",
      before: archive(false),
      event: archive(true),
      at: 200,
      changed: true,
      readDue: true,
      stored: (team) => storedChannel(team, "C0000DES01").pipe(Effect.map((row) => row.isArchived)),
      expected: true,
    },
    {
      name: "a rename older than the newest changes nothing",
      before: rename("everyone"),
      event: rename("lobby"),
      at: 100,
      changed: false,
      readDue: false,
      stored: (team) => namedChannel(team, "C0000GEN01").pipe(Effect.map((row) => row.name)),
      expected: "everyone",
    },
    {
      name: "a rename in the same second renames and starts a read",
      before: rename("everyone"),
      event: rename("hall"),
      at: 200,
      changed: true,
      readDue: true,
      stored: (team) => namedChannel(team, "C0000GEN01").pipe(Effect.map((row) => row.name)),
      expected: "hall",
    },
    {
      name: "an unshare older than the share changes nothing",
      before: share(true),
      event: share(false),
      at: 100,
      changed: false,
      readDue: false,
      stored: (team) => namedChannel(team, "C0000GEN01").pipe(Effect.map((row) => row.isShared)),
      expected: true,
    },
    {
      name: "an unshare in the same second keeps it shared and starts a read",
      before: share(true),
      event: share(false),
      at: 200,
      changed: true,
      readDue: true,
      stored: (team) => namedChannel(team, "C0000GEN01").pipe(Effect.map((row) => row.isShared)),
      expected: true,
    },
    {
      name: "an unshare after the share unshares",
      before: share(true),
      event: share(false),
      at: 300,
      changed: true,
      readDue: false,
      stored: (team) => namedChannel(team, "C0000GEN01").pipe(Effect.map((row) => row.isShared)),
      expected: false,
    },
  ];
  for (const each of cases) {
    it.live(each.name, () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* readUsual(team);
          yield* applySlackChannelEvent({
            teamId: team.teamId,
            event: each.before,
            eventTime: 1_700_000_200,
          });
          yield* endAnyRead(team);
          const outcome = yield* applySlackChannelEvent({
            teamId: team.teamId,
            event: each.event,
            eventTime: 1_700_000_000 + each.at,
          });
          assert.strictEqual(outcome?.changed, each.changed);
          assert.strictEqual(outcome?.readDue, each.readDue);
          assert.strictEqual(yield* each.stored(team), each.expected);
        }),
      ),
    );
  }
});

describe("a private channel's event about a row held private", () => {
  it.live("changes nothing shown: an unarchive, a leave of someone not in it", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        yield* team.connect(team.member, "U0000MEM01", "own");
        yield* readUsual(team);
        assert.isTrue((yield* storedChannel(team, "G0000HIR01")).isPrivate);
        const unarchive = yield* applySlackChannelEvent({
          teamId: team.teamId,
          event: {
            kind: "archived",
            slackChannelId: "G0000HIR01",
            archived: false,
            inPrivate: true,
          },
          eventTime: 1_700_000_100,
        });
        assert.isFalse(unarchive?.changed);
        assert.isFalse(unarchive?.linksChanged);
        const leave = yield* applySlackChannelEvent({
          teamId: team.teamId,
          event: {
            kind: "memberLeft",
            slackChannelId: "G0000HIR01",
            slackUserId: "U0000MEM01",
            inPrivate: true,
          },
          eventTime: 1_700_000_100,
        });
        assert.isFalse(leave?.changed);
      }),
    ),
  );
});

describe("a read started by a transaction that began before another's mark", () => {
  it.live("starts after that mark all the same, so its pages can correct it", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        yield* team.connect(team.member, "U0000MEM01", "own");
        yield* readUsual(team);
        const design = channel("C0000DES01", "design");
        yield* readPeople(team, new Map([["U0000MEM01", [design]]]));
        assert.isTrue(yield* isMemberRow(team, "C0000DES01", "U0000MEM01"));
        const drizzle = drizzleOf(yield* Database);
        const begun = yield* Deferred.make<void>();
        const go = yield* Deferred.make<void>();
        // The early transaction begins first: its `now()` is fixed here.
        const early = yield* inTransaction(drizzle, (tx) =>
          Effect.gen(function* () {
            yield* tx.execute(sql`select 1`);
            yield* Deferred.succeed(begun, undefined);
            yield* Deferred.await(go);
            yield* lockSlackOf(tx, team.workspaceId);
            yield* restartChannelsRead(tx, team.workspaceId);
            yield* markPersonReadDue(tx, team.workspaceId, "U0000MEM01");
          }).pipe(Effect.mapError(toDatabaseError)),
        ).pipe(Effect.forkChild);
        yield* Deferred.await(begun);
        yield* Effect.sleep("20 millis");
        // A later transaction takes the Slack lock first, and marks.
        yield* applySlackChannelEvent({
          teamId: team.teamId,
          event: { kind: "madePrivate", slackChannelId: "C0000DES01" },
          eventTime: 1_700_000_100,
        });
        yield* applySlackChannelEvent({
          teamId: team.teamId,
          event: { kind: "memberLeft", slackChannelId: "C0000DES01", slackUserId: "U0000MEM01" },
          eventTime: 1_700_000_100,
        });
        yield* Deferred.succeed(go, undefined);
        yield* Fiber.join(early);
        const result = yield* drizzle.execute<{ read_after: boolean; person_after: boolean }>(
          sql`select
            (select r.started_at > c.marked_private_at
              from ${slackChannelReads} r, ${slackChannels} c
              where r.workspace_id = ${team.workspaceId}
                and c.workspace_id = r.workspace_id and c.slack_channel_id = 'C0000DES01')
              as read_after,
            (select p.started_at > d.left_at
              from ${slackChannelPersonReads} p, ${slackChannelDepartures} d
              where p.workspace_id = ${team.workspaceId} and p.slack_user_id = 'U0000MEM01'
                and d.workspace_id = p.workspace_id and d.slack_user_id = p.slack_user_id
                and d.slack_channel_id = 'C0000DES01')
              as person_after`,
        );
        assert.deepStrictEqual(result.rows[0], { read_after: true, person_after: true });
        // So the restarted read's page says what is true, and counts.
        const lease = yield* claim(team);
        assert.isTrue(
          (yield* saveSlackChannelsListPage({ lease, channels: [design], nextCursor: null })).saved,
        );
        assert.isFalse((yield* storedChannel(team, "C0000DES01")).isPrivate);
      }),
    ),
  );
});

describe("a page fetched before its person disconnected", () => {
  it.live("never puts their memberships back", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        yield* team.connect(team.member, "U0000MEM01", "own");
        const design = channel("C0000DES01", "design");
        const lease = yield* startFullRead(team, [design]);
        yield* disconnectOwnSlackAccount(yield* team.memberOf(team.member));
        assert.isTrue(
          (yield* saveSlackChannelsMemberPage({
            lease,
            slackUserId: "U0000MEM01",
            channels: [design],
            nextCursor: null,
          })).saved,
        );
        assert.isFalse(yield* isMemberRow(team, "C0000DES01", "U0000MEM01"));
      }),
    ),
  );
});

describe("a channel id that changes", () => {
  it.live("never puts back someone who left either id, and reads who was in either", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        for (const newIdLinked of [false, true]) {
          const team = yield* makeTeam;
          yield* team.connect(team.member, "U0000MEM01", "own");
          const hiring = channel("G0000HIR01", "hiring", { isPrivate: true });
          const budget = channel("G0000BUD01", "budget", { isPrivate: true });
          yield* read(
            team,
            [],
            [
              ["U0000MEM01", [hiring]],
              ["U0000OWN01", [hiring, budget]],
            ],
          );
          yield* readPeople(team, new Map([["U0000MEM01", [hiring]]]));
          if (newIdLinked) {
            yield* linkSlackChannel(yield* team.memberOf(team.owner), {
              slackChannelRowId: rowNamed(yield* tabOf(team, team.owner), "budget").id,
              target: { kind: "new" },
            });
          }
          // They leave the channel under its new id first: the leave reaches Zeke before the id change.
          yield* applySlackChannelEvent({
            teamId: team.teamId,
            event: { kind: "memberLeft", slackChannelId: "G0000BUD01", slackUserId: "U0000MEM01" },
            eventTime: 1_700_000_100,
          });
          const outcome = yield* applySlackChannelEvent({
            teamId: team.teamId,
            event: { kind: "idChanged", oldChannelId: "G0000HIR01", newChannelId: "G0000BUD01" },
            eventTime: 1_700_000_050,
          });
          assert.isTrue(outcome?.readDue);
          assert.isFalse(yield* isMemberRow(team, "G0000BUD01", "U0000MEM01"));
          assert.isTrue(yield* isMemberRow(team, "G0000BUD01", "U0000OWN01"));
          assert.deepStrictEqual(yield* personReadsDue(team), ["U0000MEM01", "U0000OWN01"]);
          assert.isDefined(yield* departureOf(team, "G0000BUD01", "U0000MEM01"));
        }
      }),
    ),
  );

  it.live("from one Zeke does not know keeps a leave noted under the old id", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        yield* team.connect(team.member, "U0000MEM01", "own");
        yield* read(
          team,
          [],
          [
            ["U0000MEM01", []],
            ["U0000OWN01", []],
          ],
        );
        yield* applySlackChannelEvent({
          teamId: team.teamId,
          event: { kind: "memberLeft", slackChannelId: "G0000OLD01", slackUserId: "U0000MEM01" },
          eventTime: 1_700_000_100,
        });
        yield* applySlackChannelEvent({
          teamId: team.teamId,
          event: { kind: "idChanged", oldChannelId: "G0000OLD01", newChannelId: "C0000OLD01" },
          eventTime: 1_700_000_200,
        });
        assert.isUndefined(yield* departureOf(team, "G0000OLD01", "U0000MEM01"));
        assert.isDefined(yield* departureOf(team, "C0000OLD01", "U0000MEM01"));
      }),
    ),
  );
});

describe("an account that ends", () => {
  it.live("takes its membership rows with it: a disconnect, a dead token, a revocation", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        yield* team.connect(team.member, "U0000MEM01", "own");
        yield* team.connect(team.admin, "U0000ADM01", "own");
        const design = channel("C0000DES01", "design");
        yield* read(
          team,
          [design],
          [
            ["U0000ADM01", [design]],
            ["U0000MEM01", [design]],
            ["U0000OWN01", [design]],
          ],
        );
        const isIn = (slackUserId: string) => isMemberRow(team, "C0000DES01", slackUserId);
        yield* disconnectOwnSlackAccount(yield* team.memberOf(team.member));
        assert.isFalse(yield* isIn("U0000MEM01"));
        assert.isTrue(yield* isIn("U0000ADM01"));
        yield* markSlackAccountDead({
          workspaceId: team.workspaceId,
          userId: team.admin,
          tokenIv: fakeToken.iv,
          reason: "slack",
        });
        assert.isFalse(yield* isIn("U0000ADM01"));
        yield* markSlackTokensRevoked({ teamId: team.teamId, slackUserIds: ["U0000OWN01"] });
        assert.isFalse(yield* isIn("U0000OWN01"));
      }),
    ),
  );

  it.live("and a member who leaves the workspace takes theirs", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        yield* team.connect(team.member, "U0000MEM01", "own");
        const design = channel("C0000DES01", "design");
        yield* read(
          team,
          [design],
          [
            ["U0000MEM01", [design]],
            ["U0000OWN01", [design]],
          ],
        );
        yield* leaveWorkspace(yield* team.memberOf(team.member));
        assert.isFalse(yield* isMemberRow(team, "C0000DES01", "U0000MEM01"));
        assert.isTrue(yield* isMemberRow(team, "C0000DES01", "U0000OWN01"));
      }),
    ),
  );
});

/** When the workspace's read started (Postgres' text of it). */
const readStartOf = (team: Team) =>
  Effect.gen(function* () {
    const [row] = yield* drizzleOf(yield* Database)
      .select({ startedAt: sql<string>`${slackChannelReads.startedAt}::text` })
      .from(slackChannelReads)
      .where(eq(slackChannelReads.workspaceId, team.workspaceId));
    assert.isDefined(row);
    return row.startedAt;
  });

/** Ends whatever read is due, so a test can tell whether an event makes one due again. */
const endAnyRead = (team: Team) =>
  Effect.gen(function* () {
    yield* drizzleOf(yield* Database)
      .update(slackChannelReads)
      .set({ due: false, leaseId: null, leaseUntil: null })
      .where(eq(slackChannelReads.workspaceId, team.workspaceId));
    yield* drizzleOf(yield* Database)
      .delete(slackChannelPersonReads)
      .where(eq(slackChannelPersonReads.workspaceId, team.workspaceId));
  });

/**
 * The invariant of every event and page, over interleavings: whatever
 * order Slack's events and a stale page arrive in (in order, reversed,
 * each twice, all in the same second), nobody who left is recorded as in,
 * a private channel is never stored public or linked to a public Zeke
 * channel, and an archived or deleted one is never linkable. Then a fresh
 * read of what is true in Slack corrects whatever the safe side took.
 */
describe("the invariant over interleavings of events and pages", () => {
  interface Truth {
    readonly memberIn: boolean;
    readonly isPrivate: boolean;
    readonly isArchived: boolean;
    readonly isDeleted: boolean;
  }
  type Change =
    | "join"
    | "leave"
    | "madePrivate"
    | "madePublic"
    | "groupRename"
    | "archive"
    | "unarchive"
    | "delete";
  interface Scenario {
    readonly name: string;
    readonly initial: Truth;
    /** In Slack's order, one second apart. */
    readonly changes: ReadonlyArray<Change>;
    /** What is true in Slack after the first change: what a mid-way page says. */
    readonly middle: Truth;
    readonly final: Truth;
  }
  const start: Truth = { memberIn: false, isPrivate: false, isArchived: false, isDeleted: false };
  const scenarios: ReadonlyArray<Scenario> = [
    {
      name: "joins, then leaves",
      initial: start,
      changes: ["join", "leave"],
      middle: { ...start, memberIn: true },
      final: start,
    },
    {
      name: "leaves, then joins",
      initial: { ...start, memberIn: true },
      changes: ["leave", "join"],
      middle: start,
      final: { ...start, memberIn: true },
    },
    {
      name: "made public, then private",
      initial: start,
      changes: ["madePublic", "madePrivate"],
      middle: start,
      final: { ...start, isPrivate: true },
    },
    {
      name: "made private, then public",
      initial: start,
      changes: ["madePrivate", "madePublic"],
      middle: { ...start, isPrivate: true },
      final: start,
    },
    {
      name: "a private channel's event, then made public",
      initial: start,
      changes: ["groupRename", "madePublic"],
      middle: { ...start, isPrivate: true },
      final: start,
    },
    {
      name: "unarchived, then archived",
      initial: start,
      changes: ["unarchive", "archive"],
      middle: start,
      final: { ...start, isArchived: true },
    },
    {
      name: "archived, then unarchived",
      initial: start,
      changes: ["archive", "unarchive"],
      middle: { ...start, isArchived: true },
      final: start,
    },
    {
      name: "renamed while private, then deleted",
      initial: start,
      changes: ["groupRename", "delete"],
      middle: { ...start, isPrivate: true },
      final: { ...start, isPrivate: true, isDeleted: true },
    },
  ];
  /** What the safe side says when every change came in one second: each doubt taken safely. */
  const safeOf = (scenario: Scenario): Truth => ({
    memberIn: scenario.final.memberIn && !scenario.changes.includes("leave"),
    isPrivate:
      scenario.final.isPrivate ||
      scenario.changes.includes("madePrivate") ||
      scenario.changes.includes("groupRename"),
    isArchived: scenario.final.isArchived || scenario.changes.includes("archive"),
    isDeleted: scenario.final.isDeleted,
  });
  type Order = "in order" | "reversed" | "each twice" | "same second";
  const orders: ReadonlyArray<Order> = ["in order", "reversed", "each twice", "same second"];
  const timed = (scenario: Scenario, order: Order) => {
    const inOrder = scenario.changes.map((change, index) => ({
      change,
      at: order === "same second" ? 1_700_000_100 : 1_700_000_100 + index,
    }));
    if (order === "reversed") return inOrder.toReversed();
    if (order === "each twice") return [...inOrder, ...inOrder];
    return inOrder;
  };
  const eventOf = (change: Change): SlackChannelEvent => {
    const slackChannelId = "C0000INV01";
    switch (change) {
      case "join":
        return { kind: "memberJoined", slackChannelId, slackUserId: "U0000MEM01" };
      case "leave":
        return { kind: "memberLeft", slackChannelId, slackUserId: "U0000MEM01" };
      case "madePrivate":
        return { kind: "madePrivate", slackChannelId };
      case "madePublic":
        return { kind: "madePublic", slackChannelId };
      case "groupRename":
        return { kind: "renamed", slackChannelId, name: "inventory", inPrivate: true };
      case "archive":
        return { kind: "archived", slackChannelId, archived: true };
      case "unarchive":
        return { kind: "archived", slackChannelId, archived: false };
      default:
        return { kind: "deleted", slackChannelId };
    }
  };
  const pageOf = (truth: Truth) =>
    channel("C0000INV01", "inventory", {
      isPrivate: truth.isPrivate,
      isArchived: truth.isArchived,
    });

  for (const scenario of scenarios) {
    for (const order of orders) {
      for (const page of ["none", "stale", "mid-way"] as const) {
        // A mid-way page is fetched after the first change in Slack's order.
        if (page === "mid-way" && order !== "in order") continue;
        const pageName = page === "none" ? "" : `, with a ${page} page`;
        it.live(`${scenario.name}, ${order}${pageName}`, () =>
          atLocalDatabase(
            Effect.gen(function* () {
              const team = yield* makeTeam;
              yield* team.connect(team.member, "U0000MEM01", "own");
              const initialPage = pageOf(scenario.initial);
              yield* read(
                team,
                [initialPage],
                [
                  ["U0000MEM01", scenario.initial.memberIn ? [initialPage] : []],
                  ["U0000OWN01", [initialPage]],
                ],
              );
              yield* readPeople(
                team,
                new Map([["U0000MEM01", scenario.initial.memberIn ? [initialPage] : []]]),
              );
              yield* linkSlackChannel(yield* team.memberOf(team.owner), {
                slackChannelRowId: rowNamed(yield* tabOf(team, team.owner), "inventory").id,
                target: { kind: "new" },
              });
              const changes = timed(scenario, order);
              const apply = (change: Change, at: number) =>
                applySlackChannelEvent({
                  teamId: team.teamId,
                  event: eventOf(change),
                  eventTime: at,
                });
              // A read whose pages Slack answered before any change (stale)
              // or after the first (mid-way).
              const before = page === "mid-way" ? changes.slice(0, 1) : [];
              for (const { change, at } of before) {
                yield* apply(change, at);
              }
              const stale = page === "none" ? undefined : yield* startFullRead(team, []);
              const staleStart = stale === undefined ? undefined : yield* readStartOf(team);
              const pageTruth = page === "mid-way" ? scenario.middle : scenario.initial;
              const pagePage = pageOf(pageTruth);
              for (const { change, at } of changes.slice(before.length)) {
                yield* apply(change, at);
              }
              if (stale !== undefined && staleStart !== undefined) {
                // When an event fenced that run out, the restarted read's run
                // stands in for it, its start set back to when the stale read began.
                const probe = yield* saveSlackChannelsMemberPage({
                  lease: stale,
                  slackUserId: "U0000MEM01",
                  channels: pageTruth.memberIn ? [pagePage] : [],
                  nextCursor: null,
                });
                let lease = stale;
                if (!probe.saved) {
                  lease = yield* claim(team);
                  yield* drizzleOf(yield* Database)
                    .update(slackChannelReads)
                    .set({ startedAt: sql`${staleStart}::timestamptz` })
                    .where(eq(slackChannelReads.workspaceId, team.workspaceId));
                  assert.isTrue(
                    (yield* saveSlackChannelsMemberPage({
                      lease,
                      slackUserId: "U0000MEM01",
                      channels: pageTruth.memberIn ? [pagePage] : [],
                      nextCursor: null,
                    })).saved,
                  );
                }
                assert.isTrue(
                  (yield* saveSlackChannelsMemberPage({
                    lease,
                    slackUserId: "U0000OWN01",
                    channels: [pagePage],
                    nextCursor: null,
                  })).saved,
                );
                assert.isTrue(yield* endSlackChannelsRead({ lease }));
              }

              const expected = order === "same second" ? safeOf(scenario) : scenario.final;
              const holds = Effect.gen(function* () {
                const stored = yield* storedChannel(team, "C0000INV01");
                const linked = yield* findLinkedChannel({
                  teamId: team.teamId,
                  slackChannelId: "C0000INV01",
                });
                const rows = yield* tabOf(team, team.owner);
                const row = rows.find((entry) => entry.name === "inventory");
                return { stored, linked, row };
              });
              const now = yield* holds;
              if (!expected.memberIn) {
                assert.isFalse(
                  yield* isMemberRow(team, "C0000INV01", "U0000MEM01"),
                  "someone who left is recorded as in",
                );
              }
              if (expected.isPrivate) {
                assert.isTrue(now.stored.isPrivate, "a private channel is stored public");
                assert.notStrictEqual(
                  now.linked?.channelVisibility,
                  "public",
                  "a private channel is linked to a public channel",
                );
              }
              if (expected.isArchived || expected.isDeleted) {
                assert.isTrue(
                  now.stored.isArchived || now.stored.isDeleted,
                  "an archived or deleted channel is stored live",
                );
                assert.isUndefined(now.linked, "an archived or deleted channel receives messages");
                if (now.row !== undefined && now.row.link === null) {
                  const refused = yield* linkSlackChannel(yield* team.memberOf(team.owner), {
                    slackChannelRowId: now.row.id,
                    target: { kind: "new" },
                  }).pipe(Effect.flip);
                  assert.instanceOf(refused, SlackChannelMissing);
                }
              }

              // What is true in Slack, read afresh, corrects the safe side's doubts.
              const truth = scenario.final;
              const finalPage = pageOf(truth);
              // A deleted channel is in no page at all.
              const ownPages = truth.isDeleted ? [] : [finalPage];
              const memberPages = truth.memberIn && !truth.isDeleted ? [finalPage] : [];
              yield* requestSlackChannelsRefresh(yield* team.memberOf(team.owner));
              yield* read(
                team,
                truth.isPrivate || truth.isArchived || truth.isDeleted ? [] : [finalPage],
                [
                  ["U0000MEM01", memberPages],
                  ["U0000OWN01", ownPages],
                ],
              );
              if ((yield* personReadsDue(team)).length > 0) {
                yield* readPeople(
                  team,
                  new Map([
                    ["U0000MEM01", memberPages],
                    ["U0000OWN01", ownPages],
                  ]),
                );
              }
              const after = yield* storedChannel(team, "C0000INV01");
              const memberIn = yield* isMemberRow(team, "C0000INV01", "U0000MEM01");
              if (truth.isDeleted) {
                assert.isTrue(after.isDeleted || after.gone, "a deleted channel came back");
                assert.isUndefined(
                  yield* findLinkedChannel({ teamId: team.teamId, slackChannelId: "C0000INV01" }),
                );
                assert.isFalse(memberIn);
                return;
              }
              if (truth.memberIn) {
                assert.isTrue(memberIn, "the read did not put back someone who is in");
              } else {
                assert.isFalse(memberIn);
              }
              if (truth.isPrivate) {
                assert.isTrue(after.isPrivate);
              } else {
                assert.isFalse(after.isPrivate, "the read did not make a public channel public");
              }
              assert.strictEqual(after.isArchived, truth.isArchived);
            }),
          ),
        );
      }
    }
  }
});

describe("a read the hourly sweep starts", () => {
  it.live("starts after a mark committed while its statement waited", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        yield* readUsual(team);
        const drizzle = drizzleOf(yield* Database);
        // The last read finished two days ago: the sweep starts another.
        yield* drizzle
          .update(slackChannelReads)
          .set({ due: false, completedAt: sql`now() - interval '2 days'` })
          .where(eq(slackChannelReads.workspaceId, team.workspaceId));
        const holding = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        // Something holds the read's row, so the sweep's statement waits.
        const holder = yield* inTransaction(drizzle, (tx) =>
          Effect.gen(function* () {
            yield* tx
              .select({ due: slackChannelReads.due })
              .from(slackChannelReads)
              .where(eq(slackChannelReads.workspaceId, team.workspaceId))
              .for("update");
            yield* Deferred.succeed(holding, undefined);
            yield* Deferred.await(release);
          }).pipe(Effect.mapError(toDatabaseError)),
        ).pipe(Effect.forkChild);
        yield* Deferred.await(holding);
        const sweep = yield* listDueSlackChannelsReads({
          limit: 10,
          onlyWorkspaceIds: [team.workspaceId],
        }).pipe(Effect.forkChild);
        yield* Effect.sleep("100 millis");
        // An archive is marked and committed while the sweep waits.
        yield* applySlackChannelEvent({
          teamId: team.teamId,
          event: { kind: "archived", slackChannelId: "C0000DES01", archived: true },
          eventTime: 1_700_000_100,
        });
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(holder);
        assert.include(yield* Fiber.join(sweep), team.workspaceId);
        const result = yield* drizzle.execute<{ after: boolean }>(
          sql`select r.started_at > c.archive_marked_at as after
            from ${slackChannelReads} r, ${slackChannels} c
            where r.workspace_id = ${team.workspaceId}
              and c.workspace_id = r.workspace_id and c.slack_channel_id = 'C0000DES01'`,
        );
        assert.deepStrictEqual(result.rows[0], { after: true });
      }),
    ),
  );
});

describe("a page of a person whose account is being ended", () => {
  it.live(
    "waits for that write, then puts none of their memberships back",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* team.connect(team.member, "U0000MEM01", "own");
          const design = channel("C0000DES01", "design");
          const lease = yield* startFullRead(team, [design]);
          const drizzle = drizzleOf(yield* Database);
          const holding = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          // A write that ends the account without the Slack lock, as
          // `markSlackAccountDead` does: the account row first, its
          // memberships after.
          const ending = yield* inTransaction(drizzle, (tx) =>
            Effect.gen(function* () {
              yield* tx
                .select({ status: slackAccounts.status })
                .from(slackAccounts)
                .where(
                  and(
                    eq(slackAccounts.workspaceId, team.workspaceId),
                    eq(slackAccounts.slackUserId, "U0000MEM01"),
                  ),
                )
                .for("update");
              yield* Deferred.succeed(holding, undefined);
              yield* Deferred.await(release);
              yield* tx
                .update(slackAccounts)
                .set({
                  status: "revoked",
                  revokedAt: sql`now()`,
                  tokenCiphertext: null,
                  tokenIv: null,
                  tokenKeyVersion: null,
                })
                .where(
                  and(
                    eq(slackAccounts.workspaceId, team.workspaceId),
                    eq(slackAccounts.slackUserId, "U0000MEM01"),
                  ),
                );
              yield* tx
                .delete(slackChannelMembers)
                .where(
                  and(
                    eq(slackChannelMembers.workspaceId, team.workspaceId),
                    eq(slackChannelMembers.slackUserId, "U0000MEM01"),
                  ),
                );
            }).pipe(Effect.mapError(toDatabaseError)),
          ).pipe(Effect.forkChild);
          yield* Deferred.await(holding);
          // The read's row is held too, so a page that read the account
          // before the end committed would write after it.
          const readHeld = yield* Deferred.make<void>();
          const releaseRead = yield* Deferred.make<void>();
          const readHolder = yield* inTransaction(drizzle, (tx) =>
            Effect.gen(function* () {
              yield* tx
                .select({ due: slackChannelReads.due })
                .from(slackChannelReads)
                .where(eq(slackChannelReads.workspaceId, team.workspaceId))
                .for("update");
              yield* Deferred.succeed(readHeld, undefined);
              yield* Deferred.await(releaseRead);
            }).pipe(Effect.mapError(toDatabaseError)),
          ).pipe(Effect.forkChild);
          yield* Deferred.await(readHeld);
          const page = yield* saveSlackChannelsMemberPage({
            lease,
            slackUserId: "U0000MEM01",
            channels: [design],
            nextCursor: null,
          }).pipe(Effect.forkChild);
          yield* Effect.sleep("100 millis");
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(ending);
          yield* Effect.sleep("50 millis");
          yield* Deferred.succeed(releaseRead, undefined);
          yield* Fiber.join(readHolder);
          assert.isTrue((yield* Fiber.join(page)).saved);
          assert.isFalse(yield* isMemberRow(team, "C0000DES01", "U0000MEM01"));
        }),
      ),
    timeout,
  );
});

describe("a private channel's event in the same second as a conversion to public", () => {
  it.live(
    "on a row still held private, starts a read after its mark, which can make it public",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* readUsual(team);
          assert.isTrue((yield* storedChannel(team, "G0000HIR01")).isPrivate);
          yield* applySlackChannelEvent({
            teamId: team.teamId,
            event: { kind: "madePublic", slackChannelId: "G0000HIR01" },
            eventTime: 1_700_000_200,
          });
          yield* endAnyRead(team);
          const newer = yield* applySlackChannelEvent({
            teamId: team.teamId,
            event: {
              kind: "renamed",
              slackChannelId: "G0000HIR01",
              name: "hiring",
              inPrivate: true,
            },
            eventTime: 1_700_000_300,
          });
          // A newer one is evidence: it marks the row again, and starts no read.
          assert.isFalse(newer?.readDue);
          yield* endAnyRead(team);
          const tied = yield* applySlackChannelEvent({
            teamId: team.teamId,
            event: {
              kind: "renamed",
              slackChannelId: "G0000HIR01",
              name: "hiring",
              inPrivate: true,
            },
            eventTime: 1_700_000_200,
          });
          assert.isTrue(tied?.readDue);
          assert.isFalse(tied?.changed);
          // The read it started says public, and counts over the fresh mark.
          const lease = yield* claim(team);
          assert.isTrue(lease.due);
          const hiring = channel("G0000HIR01", "hiring");
          assert.isTrue(
            (yield* saveSlackChannelsListPage({ lease, channels: [hiring], nextCursor: null }))
              .saved,
          );
          assert.isFalse((yield* storedChannel(team, "G0000HIR01")).isPrivate);
        }),
      ),
  );
});

describe("an event time past any real one", () => {
  it.live("counts as undated, never fails the event, and takes the safe side", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        yield* team.connect(team.member, "U0000MEM01", "own");
        const design = channel("C0000DES01", "design");
        yield* read(
          team,
          [design],
          [
            ["U0000MEM01", []],
            ["U0000OWN01", [design]],
          ],
        );
        yield* applySlackChannelEvent({
          teamId: team.teamId,
          event: { kind: "memberLeft", slackChannelId: "C0000DES01", slackUserId: "U0000MEM01" },
          eventTime: 1_700_000_100,
        });
        const absurd = yield* applySlackChannelEvent({
          teamId: team.teamId,
          event: { kind: "memberJoined", slackChannelId: "C0000DES01", slackUserId: "U0000MEM01" },
          eventTime: 1_000_000_000_000_000,
        });
        assert.isTrue(absurd?.readDue);
        assert.isFalse(yield* isMemberRow(team, "C0000DES01", "U0000MEM01"));
        const renamed = yield* applySlackChannelEvent({
          teamId: team.teamId,
          event: { kind: "renamed", slackChannelId: "C0000DES01", name: "design-team" },
          eventTime: 1_000_000_000_000_000,
        });
        assert.isTrue(renamed?.readDue);
        assert.strictEqual((yield* namedChannel(team, "C0000DES01")).name, "design-team");
      }),
    ),
  );
});

describe("a page fetched while the channel was public, saved after a newer private event", () => {
  it.live("keeps the row private", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        yield* readUsual(team);
        assert.isTrue((yield* storedChannel(team, "G0000HIR01")).isPrivate);
        // Made public: the read starts again.
        yield* applySlackChannelEvent({
          teamId: team.teamId,
          event: { kind: "madePublic", slackChannelId: "G0000HIR01" },
          eventTime: 1_700_000_200,
        });
        const lease = yield* claim(team);
        assert.isTrue(lease.due);
        // Its page is fetched while the channel is public. Then the channel
        // turns private again in Slack with no convert message Zeke hears,
        // and a private channel's event, newer than the conversion, comes.
        const outcome = yield* applySlackChannelEvent({
          teamId: team.teamId,
          event: {
            kind: "memberJoined",
            slackChannelId: "G0000HIR01",
            slackUserId: "U0000OWN01",
            inPrivate: true,
          },
          eventTime: 1_700_000_300,
        });
        assert.isFalse(outcome?.readDue);
        const saved = yield* saveSlackChannelsListPage({
          lease,
          channels: [channel("G0000HIR01", "hiring")],
          nextCursor: null,
        });
        assert.isTrue(saved.saved);
        assert.isTrue((yield* storedChannel(team, "G0000HIR01")).isPrivate);
      }),
    ),
  );
});
