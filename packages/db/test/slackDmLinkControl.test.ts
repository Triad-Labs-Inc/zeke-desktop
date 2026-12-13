import { assert, describe, it } from "@effect/vitest";
import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import {
  Database,
  findChannelAccess,
  linkDiscoveredSlackDm,
  listConversationsOf,
  matchSlackPerson,
  resumeChannelSlackDmSync,
  sendMessage,
  startConversation,
  stopChannelSlackDmSync,
} from "../src/index.ts";
import { drizzleOf } from "../src/Database.ts";
import { slackDmSyncLinks, slackLinks, slackPeople } from "../src/schema.ts";
import { setupTeamWithDmSync, timeout } from "./slackDmTesting.ts";
import { atLocalDatabase } from "./testDatabase.ts";

const matchSlackUser = (
  actor: Parameters<typeof matchSlackPerson>[0],
  slackUserId: string,
  userId: string,
) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [person] = yield* drizzle
      .select({ id: slackPeople.id })
      .from(slackPeople)
      .where(
        and(
          eq(slackPeople.workspaceId, actor.workspaceId),
          eq(slackPeople.slackUserId, slackUserId),
        ),
      );
    assert.isDefined(person);
    yield* matchSlackPerson(actor, {
      personId: person.id,
      choice: { kind: "member", userId },
    });
  });

describe("Slack DM per-conversation stop/resume & both-or-neither outbound (db)", () => {
  it.live(
    "allows outbound while a Zeke co-participant is still pending_slack_dm, suppresses once revealed without DM sync, and keeps self-DM outbound",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* setupTeamWithDmSync();
          yield* matchSlackUser(team.ada, "UADA1", team.adaId);
          yield* matchSlackUser(team.ada, "ULIN1", team.linusId);

          // Only Ada has DM sync active; Linus does not.
          const linked = yield* linkDiscoveredSlackDm({
            workspaceId: team.workspace.id,
            actorUserId: team.adaId,
            actorSlackUserId: "UADA1",
            slackTeamId: team.teamId,
            slackChannelId: "D80ADALIN",
            kind: "im",
            isExternal: false,
            createdAt: new Date(),
            participantSlackUserIds: ["UADA1", "ULIN1"],
          });
          assert.isDefined(linked);

          // Linus has pending_slack_dm = true (not in channel_members yet): Ada's outbound stays ON.
          const adaConvos1 = yield* listConversationsOf(team.ada);
          const dm1 = adaConvos1.find((c) => c.id === linked.channelId);
          assert.strictEqual(dm1?.slack?.outbound, true);
          assert.strictEqual(dm1?.slack?.canStop, true);

          const adaAccess = yield* findChannelAccess(team.ada, linked.channelId);
          const sentWhilePending = yield* sendMessage(adaAccess, {
            clientMessageId: crypto.randomUUID(),
            text: "Reaches Linus in Slack before he opens DM in Zeke",
            reply: null,
          });
          assert.isDefined(sentWhilePending.slackJobId);

          // Linus opens the DM in Zeke (clears pending_slack_dm & adds channel_members), still no DM sync.
          const openedByLinus = yield* startConversation(team.linus, [team.adaId]);
          assert.strictEqual(openedByLinus.conversation.id, linked.channelId);

          const adaConvos2 = yield* listConversationsOf(team.ada);
          const dm2 = adaConvos2.find((c) => c.id === linked.channelId);
          assert.strictEqual(dm2?.slack?.outbound, false);

          const sentAfterReveal = yield* sendMessage(adaAccess, {
            clientMessageId: crypto.randomUUID(),
            text: "Stays in Zeke now that Linus reads it here",
            reply: null,
          });
          assert.isUndefined(sentAfterReveal.slackJobId);
          assert.isFalse(sentAfterReveal.message.onlyInZeke);

          // Self-DM (Notes) with only Ada always allows outbound while Ada syncs it.
          const selfLinked = yield* linkDiscoveredSlackDm({
            workspaceId: team.workspace.id,
            actorUserId: team.adaId,
            actorSlackUserId: "UADA1",
            slackTeamId: team.teamId,
            slackChannelId: "D80ADASELF",
            kind: "im",
            isExternal: false,
            createdAt: new Date(),
            participantSlackUserIds: ["UADA1"],
          });
          assert.isDefined(selfLinked);
          const selfDm = (yield* listConversationsOf(team.ada)).find(
            (c) => c.id === selfLinked.channelId,
          );
          assert.strictEqual(selfDm?.slack?.outbound, true);
        }),
      ),
    timeout,
  );

  it.live(
    "keeps stopped rows from being reactivated by discovery or a co-syncer until the stopper explicitly resumes",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* setupTeamWithDmSync({ linusOptedIn: true });
          yield* matchSlackUser(team.ada, "UADA1", team.adaId);
          yield* matchSlackUser(team.ada, "ULIN1", team.linusId);

          const dm = yield* startConversation(team.ada, [team.linusId]);
          const linked = yield* linkDiscoveredSlackDm({
            workspaceId: team.workspace.id,
            actorUserId: team.adaId,
            actorSlackUserId: "UADA1",
            slackTeamId: team.teamId,
            slackChannelId: "D81SHARED",
            kind: "im",
            isExternal: false,
            createdAt: new Date(),
            participantSlackUserIds: ["UADA1", "ULIN1"],
          });
          assert.isDefined(linked);

          // Ada stops syncing this DM; Linus keeps it active.
          const adaAccess = yield* findChannelAccess(team.ada, dm.conversation.id);
          const stopResult = yield* stopChannelSlackDmSync(adaAccess);
          assert.strictEqual(stopResult.changed, true);
          assert.strictEqual(stopResult.unlinked, false);

          // Discovery running for either Ada or Linus must NOT flip Ada's stopped row back to active.
          const rediscoverAda = yield* linkDiscoveredSlackDm({
            workspaceId: team.workspace.id,
            actorUserId: team.adaId,
            actorSlackUserId: "UADA1",
            slackTeamId: team.teamId,
            slackChannelId: "D81SHARED",
            kind: "im",
            isExternal: false,
            createdAt: new Date(),
            participantSlackUserIds: ["UADA1", "ULIN1"],
          });
          assert.isUndefined(rediscoverAda);

          yield* linkDiscoveredSlackDm({
            workspaceId: team.workspace.id,
            actorUserId: team.linusId,
            actorSlackUserId: "ULIN1",
            slackTeamId: team.teamId,
            slackChannelId: "D81SHARED",
            kind: "im",
            isExternal: false,
            createdAt: new Date(),
            participantSlackUserIds: ["UADA1", "ULIN1"],
          });

          const drizzle = drizzleOf(yield* Database);
          const [adaRow] = yield* drizzle
            .select({ state: slackDmSyncLinks.state })
            .from(slackDmSyncLinks)
            .where(
              and(
                eq(slackDmSyncLinks.workspaceId, team.workspace.id),
                eq(slackDmSyncLinks.userId, team.adaId),
                eq(slackDmSyncLinks.linkId, linked.linkId),
              ),
            );
          assert.strictEqual(adaRow?.state, "stopped");

          // Linus also stops -> slack_links unlinks completely.
          const linusAccess = yield* findChannelAccess(team.linus, dm.conversation.id);
          const linusStop = yield* stopChannelSlackDmSync(linusAccess);
          assert.strictEqual(linusStop.changed, true);
          assert.strictEqual(linusStop.unlinked, true);

          const [linkAfterBothStopped] = yield* drizzle
            .select({ status: slackLinks.status })
            .from(slackLinks)
            .where(eq(slackLinks.id, linked.linkId));
          assert.strictEqual(linkAfterBothStopped?.status, "unlinked");

          // Ada explicitly resumes -> link reactivates, Ada is active, Linus stays stopped.
          const adaResume = yield* resumeChannelSlackDmSync(adaAccess);
          assert.strictEqual(adaResume.changed, true);
          assert.strictEqual(adaResume.linkId, linked.linkId);
          assert.strictEqual(adaResume.needsBoundary, true);

          const adaView = (yield* listConversationsOf(team.ada)).find(
            (c) => c.id === dm.conversation.id,
          );
          const linusView = (yield* listConversationsOf(team.linus)).find(
            (c) => c.id === dm.conversation.id,
          );
          assert.strictEqual(adaView?.slack?.outbound, false);
          assert.strictEqual(adaView?.slack?.canStop, true);
          assert.strictEqual(adaView?.slackStopped, false);
          assert.strictEqual(linusView?.slack?.outbound, false);
          assert.strictEqual(linusView?.slack?.canStop, false);
          assert.strictEqual(linusView?.slackStopped, true);
        }),
      ),
    timeout,
  );
});
