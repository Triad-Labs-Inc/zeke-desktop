import { assert, describe, it } from "@effect/vitest";
import { slackDmReadScopes } from "@zeke/shared";
import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import {
  claimSlackDmDiscovery,
  continueSlackDmRemoval,
  createWorkspace,
  Database,
  findChannelAccess,
  findLinkedChannel,
  findSlackConnection,
  findSlackLinkToRead,
  findWorkspaceMember,
  finishSlackConnect,
  holdSlackConnectResult,
  linkDiscoveredSlackDm,
  listConversationsOf,
  listMessagesBefore,
  listMessagesChangedAfter,
  listSlackChannelReaders,
  markChannelRead,
  markSlackDmPermissionRevoked,
  matchSlackPerson,
  NoChannelAccess,
  promoteMatchedSlackPeople,
  saveSlackPersonFromEvent,
  sendMessage,
  spendSlackConnectState,
  startConversation,
  startSlackConnectAttempt,
  stopSlackDmSync,
} from "../src/index.ts";
import { planDmParticipants } from "../src/slack/slackDmPlan.ts";
import {
  channels,
  messageFiles,
  messages,
  slackChannelMembers,
  slackChannels,
  slackLinks,
  slackMessages,
  slackPeople,
} from "../src/schema.ts";
import { drizzleOf } from "../src/Database.ts";
import { addWorkspaceMemberForTests } from "../src/testing.ts";
import { atLocalDatabase, insertUser } from "./testDatabase.ts";

const timeout = 15_000;
const channelOnlyScopes = "channels:read,groups:read,users:read,users:read.email";
const dmScopes = [channelOnlyScopes, ...slackDmReadScopes].join(",");

const tokenOf = (seed: number) => ({
  ciphertext: new Uint8Array([seed, 1, 2, 3]),
  iv: new Uint8Array([seed, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]),
  keyVersion: 1,
});

const personRow = (input: {
  readonly slackUserId: string;
  readonly slackTeamId: string;
  readonly name: string;
  readonly isExternal?: boolean;
  readonly companyName?: string | null;
}) => ({
  slackUserId: input.slackUserId,
  slackTeamId: input.slackTeamId,
  name: input.name,
  displayName: null,
  botId: null,
  appId: null,
  kind: "person" as const,
  isExternal: input.isExternal ?? false,
  companyName: input.companyName ?? null,
  deleted: false,
  email: null,
  emailTold: false,
  fullMember: !(input.isExternal ?? false),
  isGuest: false,
  imageUrl: null,
});

const connectSlack = (input: {
  readonly workspaceId: string;
  readonly userId: string;
  readonly teamId: string;
  readonly slackUserId: string;
  readonly purpose: "workspace" | "own";
  readonly scopes: string;
  readonly requestDms?: boolean;
  readonly tokenSeed: number;
}) =>
  Effect.gen(function* () {
    const member = yield* findWorkspaceMember({
      workspaceId: input.workspaceId,
      userId: input.userId,
    });
    const stateHash = crypto.randomUUID();
    const finishHash = crypto.randomUUID();
    yield* startSlackConnectAttempt(member, {
      purpose: input.purpose,
      desktopBuild: "development",
      stateHash,
      requestDms: input.requestDms ?? false,
    });
    const spent = yield* spendSlackConnectState(stateHash);
    assert.isDefined(spent);
    const held = yield* holdSlackConnectResult(spent.attemptId, {
      slackTeamId: input.teamId,
      slackTeamName: "Fernhill Slack",
      slackUserId: input.slackUserId,
      scopes: input.scopes,
      token: tokenOf(input.tokenSeed),
      finishCodeHash: finishHash,
    });
    assert.isTrue(held);
    return yield* finishSlackConnect(member, finishHash);
  });

const setupTeamWithDmSync = (input: { readonly linusOptedIn?: boolean } = {}) =>
  Effect.gen(function* () {
    const adaId = yield* insertUser("Ada");
    const linusId = yield* insertUser("Linus");
    const workspace = yield* createWorkspace({ name: "Fernhill", userId: adaId });
    yield* addWorkspaceMemberForTests({
      workspaceId: workspace.id,
      userId: linusId,
      role: "member",
    });
    const ada = yield* findWorkspaceMember({ workspaceId: workspace.id, userId: adaId });
    const linus = yield* findWorkspaceMember({ workspaceId: workspace.id, userId: linusId });
    const teamId = `T${crypto.randomUUID().slice(0, 8).toUpperCase()}`;

    yield* connectSlack({
      workspaceId: workspace.id,
      userId: adaId,
      teamId,
      slackUserId: "UADA1",
      purpose: "workspace",
      scopes: channelOnlyScopes,
      tokenSeed: 1,
    });
    yield* connectSlack({
      workspaceId: workspace.id,
      userId: adaId,
      teamId,
      slackUserId: "UADA1",
      purpose: "own",
      scopes: dmScopes,
      requestDms: true,
      tokenSeed: 2,
    });
    if (input.linusOptedIn === true) {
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
    }
    yield* saveSlackPersonFromEvent({
      teamId,
      person: personRow({ slackUserId: "UADA1", slackTeamId: teamId, name: "Ada" }),
    });
    yield* saveSlackPersonFromEvent({
      teamId,
      person: personRow({ slackUserId: "ULIN1", slackTeamId: teamId, name: "Linus" }),
    });
    yield* saveSlackPersonFromEvent({
      teamId,
      person: personRow({
        slackUserId: "UEXT1",
        slackTeamId: "TEXT999",
        name: "Dana Okafor",
        isExternal: true,
        companyName: "Kestrel Freight",
      }),
    });
    return { workspace, adaId, linusId, ada, linus, teamId };
  });

describe("Slack DM discovery, promotion, readers & copy removal (db)", () => {
  it("plans self-DM, matched Zeke DM, mixed Slack-only DM, and unresolved participants", () => {
    const slackPersonId = crypto.randomUUID();
    const selfPlan = planDmParticipants({
      actorUserId: "u_ada",
      actorSlackUserId: "UADA",
      participantSlackUserIds: ["UADA"],
      knownBySlackUserId: new Map(),
    });
    assert.strictEqual(selfPlan.kind, "self");
    if (selfPlan.kind === "self") {
      assert.deepStrictEqual(selfPlan.userIds, ["u_ada"]);
    }

    const mixedPlan = planDmParticipants({
      actorUserId: "u_ada",
      actorSlackUserId: "UADA",
      participantSlackUserIds: ["UADA", "ULINUS", "UDANA"],
      knownBySlackUserId: new Map([
        ["ULINUS", { slackPersonId: crypto.randomUUID(), matchedActiveUserId: "u_linus" }],
        ["UDANA", { slackPersonId, matchedActiveUserId: null }],
      ]),
    });
    assert.strictEqual(mixedPlan.kind, "dm");
    if (mixedPlan.kind === "dm") {
      assert.deepStrictEqual(mixedPlan.userIds, ["u_ada", "u_linus"]);
      assert.deepStrictEqual(mixedPlan.slackPersonIds, [slackPersonId]);
    }

    const unresolved = planDmParticipants({
      actorUserId: "u_ada",
      actorSlackUserId: "UADA",
      participantSlackUserIds: ["UADA", "UUNKNOWN"],
      knownBySlackUserId: new Map(),
    });
    assert.strictEqual(unresolved.kind, "unresolved");
  });

  it.live(
    "restricts listSlackChannelReaders and findSlackLinkToRead on DM links strictly to opted-in syncers with DM scopes",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const adaId = yield* insertUser("Ada");
          const linusId = yield* insertUser("Linus");
          const workspace = yield* createWorkspace({ name: "Fernhill", userId: adaId });
          yield* addWorkspaceMemberForTests({
            workspaceId: workspace.id,
            userId: linusId,
            role: "member",
          });
          const teamId = `T${crypto.randomUUID().slice(0, 8).toUpperCase()}`;

          // Ada connects workspace without DM sync; Linus connects own with DM sync active.
          yield* connectSlack({
            workspaceId: workspace.id,
            userId: adaId,
            teamId,
            slackUserId: "UADA1",
            purpose: "workspace",
            scopes: dmScopes,
            requestDms: false,
            tokenSeed: 1,
          });
          yield* connectSlack({
            workspaceId: workspace.id,
            userId: linusId,
            teamId,
            slackUserId: "ULIN1",
            purpose: "own",
            scopes: dmScopes,
            requestDms: true,
            tokenSeed: 2,
          });
          yield* saveSlackPersonFromEvent({
            teamId,
            person: personRow({ slackUserId: "UADA1", slackTeamId: teamId, name: "Ada" }),
          });

          const linked = yield* linkDiscoveredSlackDm({
            workspaceId: workspace.id,
            actorUserId: linusId,
            actorSlackUserId: "ULIN1",
            slackTeamId: teamId,
            slackChannelId: "D01READERS",
            kind: "im",
            isExternal: false,
            createdAt: new Date(),
            participantSlackUserIds: ["ULIN1", "UADA1"],
          });
          assert.isDefined(linked);

          // Even if Ada has a stray slack_channel_members row, DM reader and boundary queries ignore it.
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle.insert(slackChannelMembers).values({
            workspaceId: workspace.id,
            slackChannelId: "D01READERS",
            slackUserId: "UADA1",
          });

          const channel = yield* findLinkedChannel({ teamId, slackChannelId: "D01READERS" });
          assert.isDefined(channel);
          assert.isTrue(channel.isDm);
          const readers = yield* listSlackChannelReaders(channel);
          assert.deepStrictEqual(
            readers.map((r) => r.userId),
            [linusId],
          );

          const toRead = yield* findSlackLinkToRead({
            workspaceId: workspace.id,
            linkId: linked.linkId,
          });
          assert.isDefined(toRead);
          assert.isTrue(toRead.isDm);
          assert.deepStrictEqual(toRead.memberSlackUserIds, ["ULIN1"]);
        }),
      ),
    timeout,
  );

  it.live(
    "promotes a matched Slack-only teammate under lock while preserving privacy isolation and skipping collisions",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { workspace, adaId, linusId, ada, linus, teamId } = yield* setupTeamWithDmSync();

          const linked = yield* linkDiscoveredSlackDm({
            workspaceId: workspace.id,
            actorUserId: adaId,
            actorSlackUserId: "UADA1",
            slackTeamId: teamId,
            slackChannelId: "D01PROMO",
            kind: "im",
            isExternal: false,
            createdAt: new Date(),
            participantSlackUserIds: ["UADA1", "ULIN1"],
          });
          assert.isDefined(linked);

          const convBefore = (yield* listConversationsOf(ada)).find(
            (c) => c.id === linked.channelId,
          );
          assert.isDefined(convBefore);
          assert.lengthOf(convBefore.slackPeople, 1);

          const drizzle = drizzleOf(yield* Database);
          const [slackLinus] = yield* drizzle
            .select({ id: slackPeople.id })
            .from(slackPeople)
            .where(
              and(eq(slackPeople.workspaceId, workspace.id), eq(slackPeople.slackUserId, "ULIN1")),
            );
          assert.isDefined(slackLinus);
          yield* matchSlackPerson(ada, {
            personId: slackLinus.id,
            choice: { kind: "member", userId: linusId },
          });

          const promoted = yield* promoteMatchedSlackPeople(workspace.id);
          assert.deepStrictEqual(promoted.promotedConversations, [linked.channelId]);
          // Linus has not turned DM sync on yet -> promoted with pending_slack_dm = true, still hidden from Linus.
          assert.lengthOf(promoted.revealedUserIds, 0);
          assert.instanceOf(
            yield* Effect.flip(findChannelAccess(linus, linked.channelId)),
            NoChannelAccess,
          );

          const convAfter = (yield* listConversationsOf(ada)).find(
            (c) => c.id === linked.channelId,
          );
          assert.isDefined(convAfter);
          assert.lengthOf(convAfter.slackPeople, 0);
          assert.isTrue(convAfter.people.some((p) => p.userId === linusId));
        }),
      ),
    timeout,
  );

  it.live(
    "tombstones Slack-only threads and Slack parents with Zeke replies in one batch, preserves sequence high-water marks, emits change catch-up, and clears boundary for fresh re-sync",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { workspace, adaId, linusId, ada, teamId } = yield* setupTeamWithDmSync();
          const drizzle = drizzleOf(yield* Database);
          const [slackLinus] = yield* drizzle
            .select({ id: slackPeople.id })
            .from(slackPeople)
            .where(
              and(eq(slackPeople.workspaceId, workspace.id), eq(slackPeople.slackUserId, "ULIN1")),
            );
          assert.isDefined(slackLinus);
          yield* matchSlackPerson(ada, {
            personId: slackLinus.id,
            choice: { kind: "member", userId: linusId },
          });

          // Existing Zeke DM between Ada and Linus (merges immediately with discovered Slack DM).
          const existingDm = yield* startConversation(ada, [linusId]);
          const adaExistingAccess = yield* findChannelAccess(ada, existingDm.conversation.id);
          const zekeMsg = yield* sendMessage(adaExistingAccess, {
            clientMessageId: crypto.randomUUID(),
            text: "Written in Zeke",
            reply: null,
          });

          const mergedLink = yield* linkDiscoveredSlackDm({
            workspaceId: workspace.id,
            actorUserId: adaId,
            actorSlackUserId: "UADA1",
            slackTeamId: teamId,
            slackChannelId: "D01MERGED",
            kind: "im",
            isExternal: false,
            createdAt: new Date(),
            participantSlackUserIds: ["UADA1", "ULIN1"],
          });
          assert.isDefined(mergedLink);
          assert.strictEqual(mergedLink.channelId, existingDm.conversation.id);
          assert.isFalse(mergedLink.createdConversation);

          // Simulate a saved boundary on the link so we verify removal clears it for a future re-sync.
          yield* drizzle
            .update(slackLinks)
            .set({ boundaryTs: "1700000010.000100", lastSeenTs: "1700000010.000100" })
            .where(eq(slackLinks.id, mergedLink.linkId));

          // Insert a Slack-only thread (parent + Slack reply in same batch) AND a Slack parent with a Zeke reply.
          const baseSeq = zekeMsg.latestSequence + 2 ** 44 + 10;
          const [slackOnlyParent] = yield* drizzle
            .insert(messages)
            .values({
              workspaceId: workspace.id,
              channelId: existingDm.conversation.id,
              sequence: baseSeq,
              position: zekeMsg.latestPosition + 2,
              authorUserId: linusId,
              slackAuthorId: slackLinus.id,
              clientMessageId: crypto.randomUUID(),
              text: "Slack-only parent",
              kind: "text",
              copiedFromSlack: true,
              replyCount: 1,
              lastReplySequence: baseSeq + 1,
              lastReplyAt: new Date(),
              recentReplierIds: [linusId],
            })
            .returning({ id: messages.id });
          assert.isDefined(slackOnlyParent);
          const [slackOnlyReply] = yield* drizzle
            .insert(messages)
            .values({
              workspaceId: workspace.id,
              channelId: existingDm.conversation.id,
              sequence: baseSeq + 1,
              position: zekeMsg.latestPosition + 4,
              authorUserId: linusId,
              slackAuthorId: slackLinus.id,
              parentMessageId: slackOnlyParent.id,
              clientMessageId: crypto.randomUUID(),
              text: "Slack-only reply",
              kind: "text",
              copiedFromSlack: true,
            })
            .returning({ id: messages.id });
          assert.isDefined(slackOnlyReply);
          const [slackParentWithZekeReply] = yield* drizzle
            .insert(messages)
            .values({
              workspaceId: workspace.id,
              channelId: existingDm.conversation.id,
              sequence: baseSeq + 2,
              position: zekeMsg.latestPosition + 6,
              authorUserId: linusId,
              slackAuthorId: slackLinus.id,
              clientMessageId: crypto.randomUUID(),
              text: "Slack parent with Zeke reply",
              kind: "text",
              copiedFromSlack: true,
            })
            .returning({ id: messages.id });
          assert.isDefined(slackParentWithZekeReply);
          yield* drizzle.insert(slackMessages).values([
            {
              workspaceId: workspace.id,
              slackChannelId: "D01MERGED",
              channelId: existingDm.conversation.id,
              slackTs: "1700000001.000100",
              messageId: slackOnlyParent.id,
              origin: "slack",
            },
            {
              workspaceId: workspace.id,
              slackChannelId: "D01MERGED",
              channelId: existingDm.conversation.id,
              slackTs: "1700000002.000100",
              messageId: slackOnlyReply.id,
              origin: "slack",
            },
            {
              workspaceId: workspace.id,
              slackChannelId: "D01MERGED",
              channelId: existingDm.conversation.id,
              slackTs: "1700000003.000100",
              messageId: slackParentWithZekeReply.id,
              origin: "slack",
            },
          ]);
          const zekeReply = yield* sendMessage(adaExistingAccess, {
            clientMessageId: crypto.randomUUID(),
            text: "Zeke reply that must survive",
            reply: { parentMessageId: slackParentWithZekeReply.id, alsoInChannel: false },
          });
          // Mark read at the high-water sequence before removal.
          yield* markChannelRead(adaExistingAccess, zekeReply.latestSequence);

          // Stop DM sync with removeCopies: true and run removal to completion.
          const stopped = yield* stopSlackDmSync(ada, { removeCopies: true });
          assert.isTrue(stopped.removing);
          let changedCount = 0;
          let finished = false;
          for (let i = 0; i < 10 && !finished; i += 1) {
            const step = yield* continueSlackDmRemoval({
              workspaceId: workspace.id,
              userId: adaId,
              batches: 3,
            });
            changedCount += step.changedChannels.length;
            finished = step.done;
          }
          assert.isTrue(finished);
          assert.isAtLeast(changedCount, 1);
          assert.strictEqual((yield* findSlackConnection(ada)).dmSync?.state, "off");

          // Desktop catch-up sees tombstones via listMessagesChangedAfter.
          const catchUp = yield* listMessagesChangedAfter(adaExistingAccess, {
            changedAfter: 0,
            limit: 50,
          });
          assert.isTrue(
            catchUp.messages.some((m) => m.id === slackOnlyParent.id && m.deletedAt !== null),
          );
          assert.isTrue(
            catchUp.messages.some(
              (m) => m.id === slackParentWithZekeReply.id && m.deletedAt !== null,
            ),
          );

          // Main list keeps the Zeke message and the tombstoned parent holding the Zeke reply; Slack-only thread is gone.
          const page = yield* listMessagesBefore(adaExistingAccess, {
            before: undefined,
            limit: 20,
            by: "position",
          });
          assert.isTrue(page.messages.some((m) => m.text === "Written in Zeke"));
          assert.isFalse(page.messages.some((m) => m.id === slackOnlyParent.id));
          const survivingParent = page.messages.find((m) => m.id === slackParentWithZekeReply.id);
          assert.isDefined(survivingParent);
          assert.isNotNull(survivingParent.deletedAt);

          // High-water sequence did NOT regress: a new message gets a sequence strictly above prior read position.
          const nextMsg = yield* sendMessage(adaExistingAccess, {
            clientMessageId: crypto.randomUUID(),
            text: "Message after copy removal",
            reply: null,
          });
          assert.isAbove(nextMsg.message.sequence, zekeReply.latestSequence);

          // Inactive link cleared its boundary_ts so restarting DM sync imports full 180-day history.
          const [linkAfter] = yield* drizzle
            .select({ boundaryTs: slackLinks.boundaryTs, lastSeenTs: slackLinks.lastSeenTs })
            .from(slackLinks)
            .where(eq(slackLinks.id, mergedLink.linkId));
          assert.isNull(linkAfter?.boundaryTs);
          assert.isNull(linkAfter?.lastSeenTs);
        }),
      ),
    timeout,
  );

  it.live(
    "waits for removing files before deleting an empty Slack-created DM, and skips removal when another participant activates sync",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { workspace, adaId, linusId, ada, teamId } = yield* setupTeamWithDmSync();
          const drizzle = drizzleOf(yield* Database);

          // 1. Empty Slack-created DM with Dana that has a copied file still waiting in `removing`.
          const danaLink = yield* linkDiscoveredSlackDm({
            workspaceId: workspace.id,
            actorUserId: adaId,
            actorSlackUserId: "UADA1",
            slackTeamId: teamId,
            slackChannelId: "D02DANA",
            kind: "im",
            isExternal: true,
            createdAt: new Date(),
            participantSlackUserIds: ["UADA1", "UEXT1"],
          });
          assert.isDefined(danaLink);
          assert.isTrue(danaLink.createdConversation);

          const [danaMsg] = yield* drizzle
            .insert(messages)
            .values({
              workspaceId: workspace.id,
              channelId: danaLink.channelId,
              sequence: 1,
              position: 2,
              authorUserId: null,
              clientMessageId: crypto.randomUUID(),
              text: "From Dana with file",
              kind: "text",
              fileCount: 1,
              copiedFromSlack: true,
            })
            .returning({ id: messages.id });
          assert.isDefined(danaMsg);
          yield* drizzle.insert(slackMessages).values({
            workspaceId: workspace.id,
            slackChannelId: "D02DANA",
            channelId: danaLink.channelId,
            slackTs: "1700000002.000100",
            messageId: danaMsg.id,
            origin: "slack",
          });
          const [fileRow] = yield* drizzle
            .insert(messageFiles)
            .values({
              workspaceId: workspace.id,
              channelId: danaLink.channelId,
              messageId: danaMsg.id,
              uploaderUserId: adaId,
              name: "quote.pdf",
              size: 128,
              status: "ready",
              position: 0,
              attachedAt: new Date(),
            })
            .returning({ id: messageFiles.id });
          assert.isDefined(fileRow);

          yield* stopSlackDmSync(ada, { removeCopies: true });

          // Step 1 marks the file `removing` and tombstones the message; channel stays until file row is forgotten.
          const step1 = yield* continueSlackDmRemoval({
            workspaceId: workspace.id,
            userId: adaId,
            batches: 3,
          });
          assert.isFalse(step1.done);
          assert.lengthOf(step1.files, 1);

          // Step 2 sees the `removing` file still present -> returns filesWaiting: true without deleting the channel.
          const step2 = yield* continueSlackDmRemoval({
            workspaceId: workspace.id,
            userId: adaId,
            batches: 3,
          });
          assert.isFalse(step2.done);
          assert.isTrue(step2.filesWaiting);

          // Once the file row is forgotten after R2 deletion, step 3 deletes the empty Slack-created conversation.
          yield* drizzle.delete(messageFiles).where(eq(messageFiles.id, fileRow.id));
          const step3 = yield* continueSlackDmRemoval({
            workspaceId: workspace.id,
            userId: adaId,
            batches: 3,
          });
          assert.isTrue(step3.done);
          assert.deepStrictEqual(step3.removedChannelIds, [danaLink.channelId]);
          const [danaConvLeft] = yield* drizzle
            .select({ id: channels.id })
            .from(channels)
            .where(eq(channels.id, danaLink.channelId));
          assert.isUndefined(danaConvLeft);

          // 2. Concurrent opt-in ("kept-by-other"): if Linus activates sync on a shared DM while Ada is removing,
          // Ada's removal drops her link row without touching any messages!
          yield* connectSlack({
            workspaceId: workspace.id,
            userId: adaId,
            teamId,
            slackUserId: "UADA1",
            purpose: "own",
            scopes: dmScopes,
            requestDms: true,
            tokenSeed: 4,
          });
          const sharedLink = yield* linkDiscoveredSlackDm({
            workspaceId: workspace.id,
            actorUserId: adaId,
            actorSlackUserId: "UADA1",
            slackTeamId: teamId,
            slackChannelId: "D03SHARED",
            kind: "im",
            isExternal: false,
            createdAt: new Date(),
            participantSlackUserIds: ["UADA1", "ULIN1"],
          });
          assert.isDefined(sharedLink);
          const [sharedMsg] = yield* drizzle
            .insert(messages)
            .values({
              workspaceId: workspace.id,
              channelId: sharedLink.channelId,
              sequence: 1,
              position: 2,
              authorUserId: null,
              clientMessageId: crypto.randomUUID(),
              text: "Must survive for Linus",
              kind: "text",
              copiedFromSlack: true,
            })
            .returning({ id: messages.id });
          assert.isDefined(sharedMsg);
          yield* drizzle.insert(slackMessages).values({
            workspaceId: workspace.id,
            slackChannelId: "D03SHARED",
            channelId: sharedLink.channelId,
            slackTs: "1700000009.000100",
            messageId: sharedMsg.id,
            origin: "slack",
          });

          // Ada starts removing (exclusive right now), then Linus connects (promoting his Slack-only match)
          // and activates DM sync on the same conversation!
          yield* stopSlackDmSync(ada, { removeCopies: true });
          yield* connectSlack({
            workspaceId: workspace.id,
            userId: linusId,
            teamId,
            slackUserId: "ULIN1",
            purpose: "own",
            scopes: dmScopes,
            requestDms: true,
            tokenSeed: 5,
          });
          yield* promoteMatchedSlackPeople(workspace.id);
          const linusLinked = yield* linkDiscoveredSlackDm({
            workspaceId: workspace.id,
            actorUserId: linusId,
            actorSlackUserId: "ULIN1",
            slackTeamId: teamId,
            slackChannelId: "D03SHARED",
            kind: "im",
            isExternal: false,
            createdAt: new Date(),
            participantSlackUserIds: ["ULIN1", "UADA1"],
          });
          assert.isDefined(linusLinked);

          const keptStep = yield* continueSlackDmRemoval({
            workspaceId: workspace.id,
            userId: adaId,
            batches: 3,
          });
          assert.isTrue(keptStep.done);
          assert.lengthOf(keptStep.removedChannelIds, 0);
          assert.lengthOf(keptStep.changedChannels, 0);
          const [stillLive] = yield* drizzle
            .select({ deletedAt: messages.deletedAt, text: messages.text })
            .from(messages)
            .where(eq(messages.id, sharedMsg.id));
          assert.isNull(stillLive?.deletedAt);
          assert.strictEqual(stillLive?.text, "Must survive for Linus");
        }),
      ),
    timeout,
  );

  it.live(
    "fences stale discovery leases against replacement syncs, blocks mismatched active links, and rotates client_message_id on previously tombstoned copies",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { workspace, adaId, linusId, ada, linus, teamId } = yield* setupTeamWithDmSync({
            linusOptedIn: true,
          });
          const graceId = yield* insertUser("Grace");
          yield* addWorkspaceMemberForTests({
            workspaceId: workspace.id,
            userId: graceId,
            role: "member",
          });
          const drizzle = drizzleOf(yield* Database);

          // 1. Stale lease fencing: Ada claims a lease, then switches Slack account -> old lease cannot link or revoke.
          const oldLease = yield* claimSlackDmDiscovery({
            workspaceId: workspace.id,
            userId: adaId,
            seconds: 60,
          });
          assert.isDefined(oldLease);
          yield* connectSlack({
            workspaceId: workspace.id,
            userId: adaId,
            teamId,
            slackUserId: "UADA2",
            purpose: "own",
            scopes: dmScopes,
            requestDms: true,
            tokenSeed: 9,
          });
          const staleLinked = yield* linkDiscoveredSlackDm({
            workspaceId: workspace.id,
            actorUserId: adaId,
            actorSlackUserId: "UADA1",
            slackTeamId: teamId,
            slackChannelId: "D09STALE",
            kind: "im",
            isExternal: false,
            createdAt: new Date(),
            participantSlackUserIds: ["UADA1", "ULIN1"],
            leaseId: oldLease.leaseId,
          });
          assert.isUndefined(staleLinked);
          // Stale lease must NOT have upserted any `slack_channels` metadata row either.
          const [staleChannelRow] = yield* drizzle
            .select({ slackChannelId: slackChannels.slackChannelId })
            .from(slackChannels)
            .where(
              and(
                eq(slackChannels.workspaceId, workspace.id),
                eq(slackChannels.slackChannelId, "D09STALE"),
              ),
            );
          assert.isUndefined(staleChannelRow);
          const staleRevoked = yield* markSlackDmPermissionRevoked({
            workspaceId: workspace.id,
            userId: adaId,
            leaseId: oldLease.leaseId,
          });
          assert.isFalse(staleRevoked);
          assert.strictEqual((yield* findSlackConnection(ada)).dmSync?.state, "active");

          // 2. Mismatched active link: D09MISMATCH is linked between Linus and Grace, then Grace's match changes to Ada;
          // Ada's discovery must NOT attach or gain channel_members on the Linus-Grace conversation!
          const [slackAda] = yield* drizzle
            .select({ id: slackPeople.id })
            .from(slackPeople)
            .where(
              and(eq(slackPeople.workspaceId, workspace.id), eq(slackPeople.slackUserId, "UADA1")),
            );
          assert.isDefined(slackAda);
          // Initially match UADA1 to Grace, link D09MISMATCH as Linus (creates Linus + Grace conversation).
          yield* matchSlackPerson(ada, {
            personId: slackAda.id,
            choice: { kind: "member", userId: graceId },
          });
          const linusMismatchLink = yield* linkDiscoveredSlackDm({
            workspaceId: workspace.id,
            actorUserId: linusId,
            actorSlackUserId: "ULIN1",
            slackTeamId: teamId,
            slackChannelId: "D09MISMATCH",
            kind: "im",
            isExternal: false,
            createdAt: new Date(),
            participantSlackUserIds: ["ULIN1", "UADA1"],
          });
          assert.isDefined(linusMismatchLink);

          // Now correct UADA1 to Ada -> Ada rediscovering D09MISMATCH sees people_key mismatch and skips cleanly!
          yield* matchSlackPerson(ada, {
            personId: slackAda.id,
            choice: { kind: "member", userId: adaId },
          });
          yield* connectSlack({
            workspaceId: workspace.id,
            userId: adaId,
            teamId,
            slackUserId: "UADA1",
            purpose: "own",
            scopes: dmScopes,
            requestDms: true,
            tokenSeed: 10,
          });
          const rejected = yield* linkDiscoveredSlackDm({
            workspaceId: workspace.id,
            actorUserId: adaId,
            actorSlackUserId: "UADA1",
            slackTeamId: teamId,
            slackChannelId: "D09MISMATCH",
            kind: "im",
            isExternal: false,
            createdAt: new Date(),
            participantSlackUserIds: ["UADA1", "ULIN1"],
          });
          assert.isUndefined(rejected);
          assert.instanceOf(
            yield* Effect.flip(findChannelAccess(ada, linusMismatchLink.channelId)),
            NoChannelAccess,
          );

          // 3. Previously tombstoned Slack-mapped message rotates client_message_id during copy removal.
          const selfLink = yield* linkDiscoveredSlackDm({
            workspaceId: workspace.id,
            actorUserId: linusId,
            actorSlackUserId: "ULIN1",
            slackTeamId: teamId,
            slackChannelId: "D09TOMB",
            kind: "im",
            isExternal: false,
            createdAt: new Date(),
            participantSlackUserIds: ["ULIN1"],
          });
          assert.isDefined(selfLink);
          const deterministicClientId = crypto.randomUUID();
          const [tombMsg] = yield* drizzle
            .insert(messages)
            .values({
              workspaceId: workspace.id,
              channelId: selfLink.channelId,
              sequence: 1,
              position: 2,
              authorUserId: linusId,
              clientMessageId: deterministicClientId,
              text: "",
              kind: "text",
              copiedFromSlack: true,
              deletedAt: new Date(),
            })
            .returning({ id: messages.id });
          assert.isDefined(tombMsg);
          yield* drizzle.insert(slackMessages).values({
            workspaceId: workspace.id,
            slackChannelId: "D09TOMB",
            channelId: selfLink.channelId,
            slackTs: "1700000050.000100",
            messageId: tombMsg.id,
            origin: "slack",
          });

          yield* stopSlackDmSync(linus, { removeCopies: true });
          for (let i = 0; i < 5; i += 1) {
            const step = yield* continueSlackDmRemoval({
              workspaceId: workspace.id,
              userId: linusId,
              batches: 3,
            });
            if (step.done) break;
          }
          const [tombAfter] = yield* drizzle
            .select({ clientMessageId: messages.clientMessageId })
            .from(messages)
            .where(eq(messages.id, tombMsg.id));
          assert.isDefined(tombAfter);
          assert.notStrictEqual(tombAfter.clientMessageId, deterministicClientId);
        }),
      ),
    timeout,
  );
});
