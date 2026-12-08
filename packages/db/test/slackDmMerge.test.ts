import { assert, describe, it } from "@effect/vitest";
import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import {
  continueSlackDmMerge,
  Database,
  findChannelAccess,
  findLinkedChannel,
  findSlackConnection,
  findWorkspaceMember,
  linkDiscoveredSlackDm,
  listConversationsOf,
  listSlackDmMerges,
  listWorkspacesWithPendingDmPromotion,
  matchSlackPerson,
  NoChannelAccess,
  promoteMatchedSlackPeople,
  saveSlackPersonFromEvent,
  sendMessage,
  startConversation,
  type WorkspaceMember,
} from "../src/index.ts";
import { drizzleOf } from "../src/Database.ts";
import {
  channelFavorites,
  channels,
  conversationPeople,
  messageFiles,
  messages,
  slackDmMerges,
  slackDmSyncLinks,
  slackFiles,
  slackHistoryCopies,
  slackLinks,
  slackMessages,
  slackOutbound,
  slackPeople,
  users,
} from "../src/schema.ts";
import { addWorkspaceMemberForTests } from "../src/testing.ts";
import {
  connectSlack,
  dmScopes,
  personRow,
  setupTeamWithDmSync,
  timeout,
} from "./slackDmTesting.ts";
import { atLocalDatabase, insertUser } from "./testDatabase.ts";

const slackPersonId = (workspaceId: string, slackUserId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({ id: slackPeople.id })
      .from(slackPeople)
      .where(
        and(eq(slackPeople.workspaceId, workspaceId), eq(slackPeople.slackUserId, slackUserId)),
      );
    assert.isDefined(row);
    return row.id;
  });

const matchTo = (
  admin: WorkspaceMember,
  workspaceId: string,
  slackUserId: string,
  userId: string,
) =>
  Effect.gen(function* () {
    const personId = yield* slackPersonId(workspaceId, slackUserId);
    yield* matchSlackPerson(admin, { personId, choice: { kind: "member", userId } });
  });

/** Slack tells Zeke the person's email, the member's verified one: the person is matched to them by email. */
const matchByEmail = (teamId: string, slackUserId: string, name: string, userId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [user] = yield* drizzle
      .select({ email: users.email })
      .from(users)
      .where(eq(users.id, userId));
    assert.isDefined(user);
    yield* saveSlackPersonFromEvent({
      teamId,
      person: {
        ...personRow({ slackUserId, slackTeamId: teamId, name }),
        email: user.email,
        emailTold: true,
      },
    });
  });

/** The copy is done: the merged conversation's deletion may start. */
const finishCopy = (copyId: string | null) =>
  Effect.gen(function* () {
    assert.isNotNull(copyId);
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(slackHistoryCopies)
      .set({ state: "done", doneAt: new Date() })
      .where(eq(slackHistoryCopies.id, copyId ?? ""));
  });

/** A ready file on message `messageId`, as a finished upload or file copy leaves it. */
const attachReadyFile = (input: {
  readonly workspaceId: string;
  readonly channelId: string;
  readonly messageId: string;
  readonly uploaderUserId: string;
}) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle.insert(messageFiles).values({
      workspaceId: input.workspaceId,
      channelId: input.channelId,
      messageId: input.messageId,
      uploaderUserId: input.uploaderUserId,
      name: "plan.pdf",
      size: 128,
      status: "ready",
      position: 0,
      attachedAt: new Date(),
    });
  });

/** The copy's row for a Slack file of message `messageId`: still to copy, or left in Slack as too big. */
const fileCopyRow = (input: {
  readonly workspaceId: string;
  readonly channelId: string;
  readonly messageId: string;
  readonly linkId: string;
  readonly state: "queued" | "in-slack";
}) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle.insert(slackFiles).values({
      workspaceId: input.workspaceId,
      channelId: input.channelId,
      messageId: input.messageId,
      position: 0,
      linkId: input.linkId,
      slackFileId: "F01PLAN",
      name: "plan.pdf",
      state: input.state,
      reason: input.state === "in-slack" ? "too-large" : null,
    });
  });

/** A message copied from Slack into `channelId`, with its row in the map, and optionally a file. */
const insertCopiedMessage = (input: {
  readonly workspaceId: string;
  readonly channelId: string;
  readonly slackChannelId: string;
  readonly slackTs: string;
  readonly sequence: number;
  readonly withFileBy?: string;
}) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .insert(messages)
      .values({
        workspaceId: input.workspaceId,
        channelId: input.channelId,
        sequence: input.sequence,
        position: input.sequence * 2,
        authorUserId: null,
        clientMessageId: crypto.randomUUID(),
        text: "From Slack",
        kind: "text",
        fileCount: input.withFileBy === undefined ? 0 : 1,
        copiedFromSlack: true,
      })
      .returning({ id: messages.id });
    assert.isDefined(row);
    yield* drizzle.insert(slackMessages).values({
      workspaceId: input.workspaceId,
      slackChannelId: input.slackChannelId,
      channelId: input.channelId,
      slackTs: input.slackTs,
      messageId: row.id,
      origin: "slack",
    });
    if (input.withFileBy !== undefined) {
      yield* attachReadyFile({ ...input, messageId: row.id, uploaderUserId: input.withFileBy });
    }
    return row.id;
  });

const linkedChannelOf = (teamId: string, slackChannelId: string) =>
  findLinkedChannel({ teamId, slackChannelId }).pipe(
    Effect.map((linked) => linked?.channelId ?? null),
  );

describe("Slack DM merge into the Zeke DM of the same people (db)", () => {
  it.live(
    "moves the Slack DM's link to the Zeke DM, reserves its history copy, and retires and deletes the Slack-only duplicate with its files once the copy is done",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { workspace, adaId, linusId, ada, teamId } = yield* setupTeamWithDmSync();
          const drizzle = drizzleOf(yield* Database);

          // Ada syncs her Slack DM with Linus while Linus is only in Slack.
          const slackOnly = yield* linkDiscoveredSlackDm({
            workspaceId: workspace.id,
            actorUserId: adaId,
            actorSlackUserId: "UADA1",
            slackTeamId: teamId,
            slackChannelId: "D01MERGE",
            kind: "im",
            isExternal: false,
            createdAt: new Date(),
            participantSlackUserIds: ["UADA1", "ULIN1"],
          });
          assert.isDefined(slackOnly);
          assert.isTrue(slackOnly.createdConversation);
          yield* insertCopiedMessage({
            workspaceId: workspace.id,
            channelId: slackOnly.channelId,
            slackChannelId: "D01MERGE",
            slackTs: "1700000001.000100",
            sequence: 1,
            withFileBy: adaId,
          });
          yield* drizzle
            .insert(channelFavorites)
            .values({ channelId: slackOnly.channelId, workspaceId: workspace.id, userId: adaId });

          // Linus joins Zeke and they talk in Zeke before his Slack account is matched.
          const zekeDm = (yield* startConversation(ada, [linusId])).conversation;
          yield* sendMessage(yield* findChannelAccess(ada, zekeDm.id), {
            clientMessageId: crypto.randomUUID(),
            text: "Written in Zeke",
            reply: null,
          });
          yield* matchByEmail(teamId, "ULIN1", "Linus", linusId);

          const result = yield* promoteMatchedSlackPeople(workspace.id);
          assert.deepStrictEqual(result.promotedConversations, []);
          assert.lengthOf(result.merged, 1);
          const merged = result.merged[0];
          assert.isDefined(merged);
          assert.strictEqual(merged.fromChannelId, slackOnly.channelId);
          assert.strictEqual(merged.intoChannelId, zekeDm.id);
          assert.isTrue(merged.link.needsBoundary);
          assert.isNotNull(merged.link.copyId);
          // The duplicate's link changed for Ada: she is told even though nothing is revealed to her.
          assert.include(merged.affectedUserIds, adaId);

          // The Slack DM now syncs into the Zeke DM, with a fresh copy and its line.
          assert.strictEqual(yield* linkedChannelOf(teamId, "D01MERGE"), zekeDm.id);
          const [oldLink] = yield* drizzle
            .select({ status: slackLinks.status })
            .from(slackLinks)
            .where(eq(slackLinks.id, slackOnly.linkId));
          assert.strictEqual(oldLink?.status, "unlinked");
          const [copy] = yield* drizzle
            .select({ channelId: slackHistoryCopies.channelId, linkId: slackHistoryCopies.linkId })
            .from(slackHistoryCopies)
            .where(eq(slackHistoryCopies.id, merged.link.copyId ?? ""));
          assert.deepStrictEqual(copy, { channelId: zekeDm.id, linkId: merged.link.linkId });
          const lines = yield* drizzle
            .select({ event: messages.event })
            .from(messages)
            .where(and(eq(messages.channelId, zekeDm.id), eq(messages.kind, "slack-linked")));
          assert.deepStrictEqual(lines, [{ event: { slackChannelName: "direct message" } }]);
          const syncers = yield* drizzle
            .select({ userId: slackDmSyncLinks.userId })
            .from(slackDmSyncLinks)
            .where(
              and(
                eq(slackDmSyncLinks.linkId, merged.link.linkId),
                eq(slackDmSyncLinks.state, "active"),
              ),
            );
          assert.deepStrictEqual(syncers, [{ userId: adaId }]);

          // Until the copy is done, the duplicate stays as an unlinked conversation.
          yield* findChannelAccess(ada, slackOnly.channelId);
          const conversationsOfAda = () =>
            listConversationsOf(ada).pipe(Effect.map((list) => list.map((c) => c.id)));
          assert.includeMembers(yield* conversationsOfAda(), [zekeDm.id, slackOnly.channelId]);

          // Deleting waits for the copy to bring its messages back from Slack.
          const listed = () => listSlackDmMerges({ limit: 10, onlyWorkspaceIds: [workspace.id] });
          const step = () =>
            continueSlackDmMerge({
              workspaceId: workspace.id,
              channelId: slackOnly.channelId,
              batches: 3,
            });
          assert.deepStrictEqual(yield* listed(), []);
          assert.deepStrictEqual(yield* step(), { done: false, files: [], retiredUserIds: [] });
          const fileStatus = () =>
            drizzle
              .select({ status: messageFiles.status })
              .from(messageFiles)
              .where(eq(messageFiles.channelId, slackOnly.channelId));
          assert.deepStrictEqual(yield* fileStatus(), [{ status: "ready" }]);
          // The copy brings the Slack message into the Zeke DM, its file still coming.
          const copiedId = yield* insertCopiedMessage({
            workspaceId: workspace.id,
            channelId: zekeDm.id,
            slackChannelId: "D01MERGE",
            slackTs: "1700000001.000100",
            sequence: 1000,
          });
          yield* fileCopyRow({
            workspaceId: workspace.id,
            channelId: zekeDm.id,
            messageId: copiedId,
            linkId: merged.link.linkId,
            state: "queued",
          });
          yield* finishCopy(merged.link.copyId);
          assert.deepStrictEqual(yield* listed(), [
            { workspaceId: workspace.id, channelId: slackOnly.channelId },
          ]);
          assert.deepStrictEqual(yield* step(), { done: false, files: [], retiredUserIds: [] });
          yield* findChannelAccess(ada, slackOnly.channelId);
          yield* attachReadyFile({
            workspaceId: workspace.id,
            channelId: zekeDm.id,
            messageId: copiedId,
            uploaderUserId: adaId,
          });

          // Then it leaves every list, its star moves to the Zeke DM, and its deletion
          // waits for the file's row to be forgotten after its bytes are gone.
          const waiting = yield* step();
          assert.deepStrictEqual(waiting.retiredUserIds, [adaId]);
          assert.isFalse(waiting.done);
          assert.lengthOf(waiting.files, 1);
          assert.instanceOf(
            yield* Effect.flip(findChannelAccess(ada, slackOnly.channelId)),
            NoChannelAccess,
          );
          assert.notInclude(yield* conversationsOfAda(), slackOnly.channelId);
          const stars = yield* drizzle
            .select({ channelId: channelFavorites.channelId })
            .from(channelFavorites)
            .where(eq(channelFavorites.userId, adaId));
          assert.deepStrictEqual(stars, [{ channelId: zekeDm.id }]);
          // Nothing is left to promote, so the sweep stops picking the workspace up.
          assert.deepStrictEqual(
            yield* listWorkspacesWithPendingDmPromotion({
              limit: 10,
              onlyWorkspaceIds: [workspace.id],
            }),
            [],
          );
          assert.deepStrictEqual(yield* fileStatus(), [{ status: "removing" }]);
          yield* drizzle
            .delete(messageFiles)
            .where(eq(messageFiles.channelId, slackOnly.channelId));
          assert.isTrue((yield* step()).done);
          const left = yield* drizzle
            .select({ id: channels.id })
            .from(channels)
            .where(eq(channels.id, slackOnly.channelId));
          assert.lengthOf(left, 0);
          const mergesLeft = yield* drizzle
            .select({ channelId: slackDmMerges.channelId })
            .from(slackDmMerges)
            .where(eq(slackDmMerges.workspaceId, workspace.id));
          assert.lengthOf(mergesLeft, 0);
          // The Zeke DM keeps its own message and the copied one.
          const zekeMessages = yield* drizzle
            .select({ text: messages.text })
            .from(messages)
            .where(and(eq(messages.channelId, zekeDm.id), eq(messages.kind, "text")));
          assert.sameDeepMembers(zekeMessages, [
            { text: "Written in Zeke" },
            { text: "From Slack" },
          ]);
        }),
      ),
    timeout,
  );

  it.live(
    "attaches a newly matched member whose DM sync is on to the merged Zeke DM's link",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { workspace, adaId, linusId, linus, teamId } = yield* setupTeamWithDmSync();
          const drizzle = drizzleOf(yield* Database);
          const slackOnly = yield* linkDiscoveredSlackDm({
            workspaceId: workspace.id,
            actorUserId: adaId,
            actorSlackUserId: "UADA1",
            slackTeamId: teamId,
            slackChannelId: "D02MERGE",
            kind: "im",
            isExternal: false,
            createdAt: new Date(),
            participantSlackUserIds: ["UADA1", "ULIN1"],
          });
          assert.isDefined(slackOnly);
          const zekeDm = (yield* startConversation(linus, [adaId])).conversation;

          // Linus connects his own Slack account with DM sync: that matches him by account.
          yield* connectSlack({
            workspaceId: workspace.id,
            userId: linusId,
            teamId,
            slackUserId: "ULIN1",
            purpose: "own",
            scopes: dmScopes,
            requestDms: true,
            tokenSeed: 3,
          });
          assert.strictEqual((yield* findSlackConnection(linus)).dmSync?.state, "active");

          const result = yield* promoteMatchedSlackPeople(workspace.id);
          assert.lengthOf(result.merged, 1);
          const merged = result.merged[0];
          assert.isDefined(merged);
          assert.strictEqual(merged.intoChannelId, zekeDm.id);
          const syncers = yield* drizzle
            .select({ userId: slackDmSyncLinks.userId })
            .from(slackDmSyncLinks)
            .where(
              and(
                eq(slackDmSyncLinks.linkId, merged.link.linkId),
                eq(slackDmSyncLinks.state, "active"),
              ),
            );
          assert.sameMembers(
            syncers.map((row) => row.userId),
            [adaId, linusId],
          );
          assert.strictEqual(yield* linkedChannelOf(teamId, "D02MERGE"), zekeDm.id);
        }),
      ),
    timeout,
  );

  it.live(
    "keeps skipping while a merge could lose a message, the Zeke DM is or was linked, or only an admin matched the person",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { workspace, adaId, linusId, ada, linus, teamId } = yield* setupTeamWithDmSync();
          const drizzle = drizzleOf(yield* Database);
          const slackOnly = yield* linkDiscoveredSlackDm({
            workspaceId: workspace.id,
            actorUserId: adaId,
            actorSlackUserId: "UADA1",
            slackTeamId: teamId,
            slackChannelId: "D03KEEP",
            kind: "im",
            isExternal: false,
            createdAt: new Date(),
            participantSlackUserIds: ["UADA1", "ULIN1"],
          });
          assert.isDefined(slackOnly);
          const zekeDm = (yield* startConversation(ada, [linusId])).conversation;
          const stillSkipped = Effect.gen(function* () {
            const result = yield* promoteMatchedSlackPeople(workspace.id);
            assert.deepStrictEqual(result.merged, []);
            assert.strictEqual(yield* linkedChannelOf(teamId, "D03KEEP"), slackOnly.channelId);
            yield* findChannelAccess(ada, slackOnly.channelId);
          });

          // 1. An admin's match alone: Linus has no DM sync, and the copy would show him the DM.
          yield* matchTo(ada, workspace.id, "ULIN1", linusId);
          yield* stillSkipped;

          // 2. Matched by his email, but a message Slack never got would be lost.
          yield* matchSlackPerson(ada, {
            personId: yield* slackPersonId(workspace.id, "ULIN1"),
            choice: { kind: "automatic" },
          });
          yield* matchByEmail(teamId, "ULIN1", "Linus", linusId);
          const [zekeOnly] = yield* drizzle
            .insert(messages)
            .values({
              workspaceId: workspace.id,
              channelId: slackOnly.channelId,
              sequence: 1,
              position: 2,
              authorUserId: adaId,
              clientMessageId: crypto.randomUUID(),
              text: "Never reached Slack",
              kind: "text",
            })
            .returning({ id: messages.id });
          assert.isDefined(zekeOnly);
          yield* stillSkipped;

          // 3. Slack holds it, but Zeke's delete of it failed: the copy would bring it back.
          yield* drizzle.insert(slackMessages).values({
            workspaceId: workspace.id,
            slackChannelId: "D03KEEP",
            channelId: slackOnly.channelId,
            slackTs: "1700000003.000100",
            messageId: zekeOnly.id,
            origin: "zeke",
          });
          yield* drizzle
            .update(messages)
            .set({ deletedAt: new Date() })
            .where(eq(messages.id, zekeOnly.id));
          yield* drizzle.insert(slackOutbound).values({
            workspaceId: workspace.id,
            channelId: slackOnly.channelId,
            linkId: slackOnly.linkId,
            messageId: zekeOnly.id,
            userId: adaId,
            slackUserId: "UADA1",
            kind: "delete",
            state: "failed",
            failure: "account",
          });
          yield* stillSkipped;

          // 4. Nothing left to lose, but the Zeke DM already syncs another Slack DM.
          yield* drizzle.delete(slackOutbound).where(eq(slackOutbound.messageId, zekeOnly.id));
          const otherLink = yield* linkDiscoveredSlackDm({
            workspaceId: workspace.id,
            actorUserId: adaId,
            actorSlackUserId: "UADA1",
            slackTeamId: teamId,
            slackChannelId: "D03OTHER",
            kind: "im",
            isExternal: false,
            createdAt: new Date(),
            participantSlackUserIds: ["UADA1", "ULIN1"],
          });
          assert.strictEqual(otherLink?.channelId, zekeDm.id);
          yield* stillSkipped;
          assert.strictEqual(yield* linkedChannelOf(teamId, "D03OTHER"), zekeDm.id);
          yield* findChannelAccess(linus, zekeDm.id);

          // 5. Unlinked again, but the Zeke DM once synced this same Slack DM: a
          // copy would start only where that link stopped.
          assert.isDefined(otherLink);
          yield* drizzle
            .update(slackLinks)
            .set({ status: "unlinked", unlinkedAt: new Date(), slackChannelId: "D03KEEP" })
            .where(eq(slackLinks.id, otherLink?.linkId ?? ""));
          yield* stillSkipped;
        }),
      ),
    timeout,
  );

  it.live(
    "drops the merge and keeps the Slack-only conversation when its copy fails, misses a message or file, or is unlinked, or someone wrote in it since",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { workspace, adaId, linusId, ada, teamId } = yield* setupTeamWithDmSync();
          const drizzle = drizzleOf(yield* Database);
          const addPeer = (name: string, slackUserId: string) =>
            Effect.gen(function* () {
              const userId = yield* insertUser(name);
              yield* addWorkspaceMemberForTests({
                workspaceId: workspace.id,
                userId,
                role: "member",
              });
              yield* saveSlackPersonFromEvent({
                teamId,
                person: personRow({ slackUserId, slackTeamId: teamId, name }),
              });
              return userId;
            });
          const coraId = yield* addPeer("Cora", "UCOR1");
          const bramId = yield* addPeer("Bram", "UBRA1");
          const eveId = yield* addPeer("Eve", "UEVE1");
          const finnId = yield* addPeer("Finn", "UFIN1");
          const mergeOf = (slackChannelId: string, peer: string) =>
            Effect.gen(function* () {
              const slackOnly = yield* linkDiscoveredSlackDm({
                workspaceId: workspace.id,
                actorUserId: adaId,
                actorSlackUserId: "UADA1",
                slackTeamId: teamId,
                slackChannelId,
                kind: "im",
                isExternal: false,
                createdAt: new Date(),
                participantSlackUserIds: ["UADA1", peer],
              });
              assert.isDefined(slackOnly);
              return slackOnly;
            });
          const first = yield* mergeOf("D05FAIL", "ULIN1");
          const second = yield* mergeOf("D05WROTE", "UCOR1");
          const third = yield* mergeOf("D05MISSED", "UBRA1");
          const fourth = yield* mergeOf("D05MOVED", "UEVE1");
          const fifth = yield* mergeOf("D05FILE", "UFIN1");
          yield* insertCopiedMessage({
            workspaceId: workspace.id,
            channelId: fifth.channelId,
            slackChannelId: "D05FILE",
            slackTs: "1700000006.000100",
            sequence: 1,
            withFileBy: adaId,
          });
          yield* insertCopiedMessage({
            workspaceId: workspace.id,
            channelId: third.channelId,
            slackChannelId: "D05MISSED",
            slackTs: "1700000005.000100",
            sequence: 1,
          });
          const zekeDmOf = new Map<string, string>();
          for (const peerId of [linusId, coraId, bramId, eveId, finnId]) {
            zekeDmOf.set(peerId, (yield* startConversation(ada, [peerId])).conversation.id);
          }
          yield* matchByEmail(teamId, "ULIN1", "Linus", linusId);
          yield* matchByEmail(teamId, "UCOR1", "Cora", coraId);
          yield* matchByEmail(teamId, "UBRA1", "Bram", bramId);
          yield* matchByEmail(teamId, "UEVE1", "Eve", eveId);
          yield* matchByEmail(teamId, "UFIN1", "Finn", finnId);
          const result = yield* promoteMatchedSlackPeople(workspace.id);
          assert.lengthOf(result.merged, 5);
          const mergedOf = (channelId: string) =>
            result.merged.find((entry) => entry.fromChannelId === channelId);
          const copyOf = (channelId: string) => mergedOf(channelId)?.link.copyId ?? null;

          // 1. The copy failed: Slack never gave the messages back, so the conversation stays.
          yield* drizzle
            .update(slackHistoryCopies)
            .set({ state: "failed", failure: "slack-channel-closed" })
            .where(eq(slackHistoryCopies.id, copyOf(first.channelId) ?? ""));
          // 2. Done, but Ada wrote in the old conversation since: that message is only in Zeke.
          yield* finishCopy(copyOf(second.channelId));
          yield* sendMessage(yield* findChannelAccess(ada, second.channelId), {
            clientMessageId: crypto.randomUUID(),
            text: "Written after the merge",
            reply: null,
          });
          // 3. Done, but the copy did not bring a Slack message the conversation shows.
          yield* finishCopy(copyOf(third.channelId));
          // 4. Done, but the Slack DM no longer syncs into the Zeke DM.
          yield* finishCopy(copyOf(fourth.channelId));
          yield* drizzle
            .update(slackLinks)
            .set({ status: "unlinked", unlinkedAt: new Date() })
            .where(eq(slackLinks.id, mergedOf(fourth.channelId)?.link.linkId ?? ""));
          // 5. Done, but the copied message's file stayed in Slack (too big, or no room).
          const finnDm = zekeDmOf.get(finnId) ?? "";
          const copiedId = yield* insertCopiedMessage({
            workspaceId: workspace.id,
            channelId: finnDm,
            slackChannelId: "D05FILE",
            slackTs: "1700000006.000100",
            sequence: 1000,
          });
          yield* fileCopyRow({
            workspaceId: workspace.id,
            channelId: finnDm,
            messageId: copiedId,
            linkId: mergedOf(fifth.channelId)?.link.linkId ?? "",
            state: "in-slack",
          });
          yield* finishCopy(copyOf(fifth.channelId));

          assert.sameMembers(
            (yield* listSlackDmMerges({ limit: 10, onlyWorkspaceIds: [workspace.id] })).map(
              (entry) => entry.channelId,
            ),
            [first, second, third, fourth, fifth].map((entry) => entry.channelId),
          );
          for (const { channelId } of [first, second, third, fourth, fifth]) {
            assert.deepStrictEqual(
              yield* continueSlackDmMerge({ workspaceId: workspace.id, channelId, batches: 3 }),
              { done: true, files: [], retiredUserIds: [] },
            );
            yield* findChannelAccess(ada, channelId);
          }
          assert.deepStrictEqual(
            yield* listSlackDmMerges({ limit: 10, onlyWorkspaceIds: [workspace.id] }),
            [],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "merges a Slack group DM into the Zeke group DM of the same people",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { workspace, adaId, linusId, ada, teamId } = yield* setupTeamWithDmSync();
          const drizzle = drizzleOf(yield* Database);
          const coraId = yield* insertUser("Cora");
          yield* addWorkspaceMemberForTests({
            workspaceId: workspace.id,
            userId: coraId,
            role: "member",
          });
          yield* saveSlackPersonFromEvent({
            teamId,
            person: personRow({ slackUserId: "UCOR1", slackTeamId: teamId, name: "Cora" }),
          });
          yield* matchByEmail(teamId, "UCOR1", "Cora", coraId);

          const slackOnly = yield* linkDiscoveredSlackDm({
            workspaceId: workspace.id,
            actorUserId: adaId,
            actorSlackUserId: "UADA1",
            slackTeamId: teamId,
            slackChannelId: "G04MERGE",
            kind: "mpim",
            isExternal: false,
            createdAt: new Date(),
            participantSlackUserIds: ["UADA1", "ULIN1", "UCOR1"],
          });
          assert.isDefined(slackOnly);
          assert.isTrue(slackOnly.createdConversation);
          yield* insertCopiedMessage({
            workspaceId: workspace.id,
            channelId: slackOnly.channelId,
            slackChannelId: "G04MERGE",
            slackTs: "1700000004.000100",
            sequence: 1,
          });
          const groupDm = (yield* startConversation(ada, [linusId, coraId])).conversation;
          yield* matchByEmail(teamId, "ULIN1", "Linus", linusId);

          const result = yield* promoteMatchedSlackPeople(workspace.id);
          assert.lengthOf(result.merged, 1);
          assert.strictEqual(result.merged[0]?.intoChannelId, groupDm.id);
          assert.strictEqual(yield* linkedChannelOf(teamId, "G04MERGE"), groupDm.id);
          const lines = yield* drizzle
            .select({ event: messages.event })
            .from(messages)
            .where(and(eq(messages.channelId, groupDm.id), eq(messages.kind, "slack-linked")));
          assert.deepStrictEqual(lines, [{ event: { slackChannelName: "group DM" } }]);

          // Someone who left the workspace still has a row in its list: it holds nothing up.
          const departedId = yield* insertUser("Gil");
          yield* drizzle.insert(conversationPeople).values({
            channelId: slackOnly.channelId,
            workspaceId: workspace.id,
            userId: departedId,
          });

          // Without files, retiring and deleting finish in one step once the copy is done.
          yield* insertCopiedMessage({
            workspaceId: workspace.id,
            channelId: groupDm.id,
            slackChannelId: "G04MERGE",
            slackTs: "1700000004.000100",
            sequence: 1000,
          });
          yield* finishCopy(result.merged[0]?.link.copyId ?? null);
          const step = yield* continueSlackDmMerge({
            workspaceId: workspace.id,
            channelId: slackOnly.channelId,
            batches: 3,
          });
          assert.isTrue(step.done);
          assert.deepStrictEqual(step.retiredUserIds, [adaId]);
          const cora = yield* findWorkspaceMember({ workspaceId: workspace.id, userId: coraId });
          const coraConversations = (yield* listConversationsOf(cora)).map((c) => c.id);
          assert.notInclude(coraConversations, slackOnly.channelId);
        }),
      ),
    timeout,
  );
});
