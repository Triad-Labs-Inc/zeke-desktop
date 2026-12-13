import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { and, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import {
  Database,
  findChannelAccess,
  findSlackHistoryCopy,
  findWorkspaceMember,
  linkDiscoveredSlackDm,
  listConversationsOf,
  markSlackDmPermissionRevoked,
  matchSlackPerson,
  promoteMatchedSlackPeople,
  resumeChannelSlackDmSync,
  saveSlackLinkBoundary,
  saveSlackPersonFromEvent,
  sendMessage,
  startConversation,
  startSlackHistoryCopy,
  stopChannelSlackDmSync,
  stopSlackDmSync,
} from "../src/index.ts";
import { drizzleOf } from "../src/Database.ts";
import {
  slackDmSyncLinks,
  slackHistoryCopies,
  slackLinks,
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
          if (!adaResume.changed) {
            return;
          }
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

          // Revoked personal DM sync hides `canStop` and makes `stopChannelSlackDmSync` a no-op
          // so preserved rows are not flipped to `stopped`.
          yield* markSlackDmPermissionRevoked({
            workspaceId: team.workspace.id,
            userId: team.adaId,
          });
          const adaRevokedView = (yield* listConversationsOf(team.ada)).find(
            (c) => c.id === dm.conversation.id,
          );
          assert.strictEqual(adaRevokedView?.slack?.canStop, false);
          const revokedStop = yield* stopChannelSlackDmSync(adaAccess);
          assert.strictEqual(revokedStop.changed, false);

          // Stopping global DM sync when only per-DM `stopped` rows exist reports `linksChanged: true`.
          const linusGlobalStop = yield* stopSlackDmSync(team.linus, { removeCopies: false });
          assert.strictEqual(linusGlobalStop.changed, true);
          assert.strictEqual(linusGlobalStop.linksChanged, true);
        }),
      ),
    timeout,
  );

  it.live(
    "grants slack_dm_sync_links on in-place promotion so outbound parity holds immediately",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* setupTeamWithDmSync({ linusOptedIn: false });
          yield* matchSlackUser(team.ada, "UADA1", team.adaId);
          // Linus is NOT matched yet when Ada discovers their Slack DM: Linus starts in conversation_slack_people.
          const linked = yield* linkDiscoveredSlackDm({
            workspaceId: team.workspace.id,
            actorUserId: team.adaId,
            actorSlackUserId: "UADA1",
            slackTeamId: team.teamId,
            slackChannelId: "D82PROMO",
            kind: "im",
            isExternal: false,
            createdAt: new Date(),
            participantSlackUserIds: ["UADA1", "ULIN1"],
          });
          assert.isDefined(linked);

          // Now Linus connects with DM sync (matching ULIN1) and promotion runs -> Linus is promoted
          // AND receives a `slack_dm_sync_links` row immediately without breaking outbound parity.
          yield* connectSlack({
            workspaceId: team.workspace.id,
            userId: team.linusId,
            teamId: team.teamId,
            slackUserId: "ULIN1",
            purpose: "own",
            scopes: dmScopes,
            requestDms: true,
            tokenSeed: 9,
          });
          const promoted = yield* promoteMatchedSlackPeople(team.workspace.id);
          assert.include(promoted.promotedConversations, linked.channelId);

          const adaView = (yield* listConversationsOf(team.ada)).find(
            (c) => c.id === linked.channelId,
          );
          const linusView = (yield* listConversationsOf(team.linus)).find(
            (c) => c.id === linked.channelId,
          );
          assert.strictEqual(adaView?.slack?.outbound, true);
          assert.strictEqual(linusView?.slack?.outbound, true);
          assert.strictEqual(linusView?.slack?.canStop, true);

          const linusAccess = yield* findChannelAccess(team.linus, linked.channelId);
          const sent = yield* sendMessage(linusAccess, {
            clientMessageId: crypto.randomUUID(),
            text: "Mirrors right after promotion",
            reply: null,
          });
          assert.isDefined(sent.slackJobId);
        }),
      ),
    timeout,
  );

  it.live(
    "preserves a participant's per-DM stopped opt-out when a Slack MPIM merges into an existing Zeke group DM",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* setupTeamWithDmSync({ linusOptedIn: true });
          const graceId = yield* insertUser("Grace");
          yield* addWorkspaceMemberForTests({
            workspaceId: team.workspace.id,
            userId: graceId,
            role: "member",
          });
          yield* saveSlackPersonFromEvent({
            teamId: team.teamId,
            person: personRow({ slackUserId: "UGRA1", slackTeamId: team.teamId, name: "Grace" }),
          });

          // Pre-existing Zeke group DM (Ada, Linus, Grace).
          const zekeGroup = yield* startConversation(team.ada, [team.linusId, graceId]);

          // Discover Slack MPIM (Ada, Linus, Grace-unmatched) with Ada & Linus both active.
          const mpim = yield* linkDiscoveredSlackDm({
            workspaceId: team.workspace.id,
            actorUserId: team.adaId,
            actorSlackUserId: "UADA1",
            slackTeamId: team.teamId,
            slackChannelId: "G83MERGE",
            kind: "mpim",
            isExternal: false,
            createdAt: new Date(),
            participantSlackUserIds: ["UADA1", "ULIN1", "UGRA1"],
          });
          assert.isDefined(mpim);

          // Ada explicitly stops syncing this MPIM; Linus keeps syncing it.
          const adaMpimAccess = yield* findChannelAccess(team.ada, mpim.channelId);
          const stopped = yield* stopChannelSlackDmSync(adaMpimAccess);
          assert.strictEqual(stopped.changed, true);
          assert.strictEqual(stopped.unlinked, false);

          // Match Grace by verified email so promotion collides with `zekeGroup` and merges.
          const drizzle = drizzleOf(yield* Database);
          const [graceUser] = yield* drizzle
            .select({ email: users.email })
            .from(users)
            .where(eq(users.id, graceId));
          assert.isDefined(graceUser);
          yield* saveSlackPersonFromEvent({
            teamId: team.teamId,
            person: {
              ...personRow({ slackUserId: "UGRA1", slackTeamId: team.teamId, name: "Grace" }),
              email: graceUser.email,
              emailTold: true,
            },
          });

          const promoted = yield* promoteMatchedSlackPeople(team.workspace.id);
          assert.strictEqual(promoted.merged.length, 1);
          assert.strictEqual(promoted.merged[0]?.intoChannelId, zekeGroup.conversation.id);

          // Ada must remain stopped (not silently re-enrolled!) on the merged Zeke group DM.
          const adaMember = yield* findWorkspaceMember({
            workspaceId: team.workspace.id,
            userId: team.adaId,
          });
          const adaMergedView = (yield* listConversationsOf(adaMember)).find(
            (c) => c.id === zekeGroup.conversation.id,
          );
          const linusMergedView = (yield* listConversationsOf(team.linus)).find(
            (c) => c.id === zekeGroup.conversation.id,
          );
          assert.strictEqual(adaMergedView?.slack?.canStop, false);
          assert.strictEqual(adaMergedView?.slackStopped, true);
          assert.strictEqual(linusMergedView?.slack?.canStop, true);
          assert.strictEqual(linusMergedView?.slackStopped, false);
        }),
      ),
    timeout,
  );

  it.live(
    "resumes an interrupted history copy (and preserves full range for an unstarted copy) when resuming a stopped DM",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* setupTeamWithDmSync({ linusOptedIn: false });
          yield* matchSlackUser(team.ada, "UADA1", team.adaId);
          const drizzle = drizzleOf(yield* Database);

          // Case 1: initial copy already started (has boundary_ts) before Ada stops as last syncer.
          const startedDm = yield* linkDiscoveredSlackDm({
            workspaceId: team.workspace.id,
            actorUserId: team.adaId,
            actorSlackUserId: "UADA1",
            slackTeamId: team.teamId,
            slackChannelId: "D84STARTED",
            kind: "im",
            isExternal: false,
            createdAt: new Date(),
            participantSlackUserIds: ["UADA1", "ULIN1"],
          });
          assert.isDefined(startedDm);
          assert.isNotNull(startedDm.copyId);

          const [linkRow] = yield* drizzle
            .select({ activation: slackLinks.activation })
            .from(slackLinks)
            .where(eq(slackLinks.id, startedDm.linkId));
          assert.isDefined(linkRow);
          const boundaryTs = `${Math.floor(Date.now() / 1000) - 60}.000100`;
          assert.isTrue(
            yield* saveSlackLinkBoundary({
              workspaceId: team.workspace.id,
              linkId: startedDm.linkId,
              activation: linkRow.activation,
              boundaryTs,
            }),
          );
          const foundCopy = yield* findSlackHistoryCopy(startedDm.copyId);
          if (foundCopy?.kind !== "unstarted") {
            throw new Error(`expected unstarted copy, got ${foundCopy?.kind ?? "undefined"}`);
          }
          const started = yield* startSlackHistoryCopy(foundCopy.linked, startedDm.copyId);
          assert.strictEqual(started.kind, "started");

          // Stopping marks the unfinished copy `failed` ('unlinked').
          const adaStartedAccess = yield* findChannelAccess(team.ada, startedDm.channelId);
          const stop1 = yield* stopChannelSlackDmSync(adaStartedAccess);
          assert.strictEqual(stop1.changed, true);
          assert.strictEqual(stop1.unlinked, true);
          const [failedInitial] = yield* drizzle
            .select({ state: slackHistoryCopies.state, failure: slackHistoryCopies.failure })
            .from(slackHistoryCopies)
            .where(eq(slackHistoryCopies.id, startedDm.copyId));
          assert.strictEqual(failedInitial?.state, "failed");
          assert.strictEqual(failedInitial?.failure, "unlinked");

          // Resuming restores the interrupted copy to `copying`, returns it in `resumedCopyIds`,
          // and creates a separate catch-up copy starting from `boundaryTs`.
          const resume1 = yield* resumeChannelSlackDmSync(adaStartedAccess);
          if (!resume1.changed || resume1.copyId === null) {
            throw new Error("expected resume1 to create a catch-up copy");
          }
          assert.deepStrictEqual(resume1.resumedCopyIds, [startedDm.copyId]);
          assert.notStrictEqual(resume1.copyId, startedDm.copyId);

          const [resumedInitial] = yield* drizzle
            .select({ state: slackHistoryCopies.state, failure: slackHistoryCopies.failure })
            .from(slackHistoryCopies)
            .where(eq(slackHistoryCopies.id, startedDm.copyId));
          assert.strictEqual(resumedInitial?.state, "copying");
          assert.isNull(resumedInitial?.failure);

          const [catchUpCopy] = yield* drizzle
            .select({ fromTs: slackHistoryCopies.fromTs, state: slackHistoryCopies.state })
            .from(slackHistoryCopies)
            .where(eq(slackHistoryCopies.id, resume1.copyId));
          assert.strictEqual(catchUpCopy?.fromTs, boundaryTs);
          assert.strictEqual(catchUpCopy?.state, "queued");

          // Case 2: initial copy never got a boundary (`boundary_ts` is null) before stopping.
          yield* saveSlackPersonFromEvent({
            teamId: team.teamId,
            person: personRow({
              slackUserId: "UGRACE99",
              slackTeamId: team.teamId,
              name: "Grace Slack",
            }),
          });
          const unstartedDm = yield* linkDiscoveredSlackDm({
            workspaceId: team.workspace.id,
            actorUserId: team.adaId,
            actorSlackUserId: "UADA1",
            slackTeamId: team.teamId,
            slackChannelId: "D84UNSTART",
            kind: "im",
            isExternal: false,
            createdAt: new Date(),
            participantSlackUserIds: ["UADA1", "UGRACE99"],
          });
          assert.isDefined(unstartedDm);
          assert.isNotNull(unstartedDm.copyId);

          const adaUnstartedAccess = yield* findChannelAccess(team.ada, unstartedDm.channelId);
          assert.strictEqual((yield* stopChannelSlackDmSync(adaUnstartedAccess)).unlinked, true);

          const resume2 = yield* resumeChannelSlackDmSync(adaUnstartedAccess);
          if (!resume2.changed || resume2.copyId === null) {
            throw new Error("expected resume2 to create a fresh copy");
          }
          assert.deepStrictEqual(resume2.resumedCopyIds, []);

          const [deletedOld] = yield* drizzle
            .select({ id: slackHistoryCopies.id })
            .from(slackHistoryCopies)
            .where(eq(slackHistoryCopies.id, unstartedDm.copyId));
          assert.isUndefined(deletedOld);

          const [freshCopy] = yield* drizzle
            .select({ fromTs: slackHistoryCopies.fromTs })
            .from(slackHistoryCopies)
            .where(eq(slackHistoryCopies.id, resume2.copyId));
          assert.isNull(freshCopy?.fromTs);
        }),
      ),
    timeout,
  );

  it.live(
    "backfill migration restores slack_dm_sync_links for pre-existing promoted active syncers while preserving explicit stops and excluding non-syncers",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* setupTeamWithDmSync({ linusOptedIn: true });
          const graceId = yield* insertUser("Grace");
          yield* addWorkspaceMemberForTests({
            workspaceId: team.workspace.id,
            userId: graceId,
            role: "member",
          });
          const grace = yield* findWorkspaceMember({
            workspaceId: team.workspace.id,
            userId: graceId,
          });
          yield* saveSlackPersonFromEvent({
            teamId: team.teamId,
            person: personRow({ slackUserId: "UGRA85", slackTeamId: team.teamId, name: "Grace" }),
          });
          yield* matchSlackUser(team.ada, "UADA1", team.adaId);
          yield* matchSlackUser(team.ada, "ULIN1", team.linusId);
          yield* matchSlackUser(team.ada, "UGRA85", graceId);

          // DM 1 (Ada + Linus, both active DM sync): simulate pre-upgrade promoted state where
          // Linus is revealed in `conversation_people` + `channel_members` without `slack_dm_sync_links`.
          const zekeAdaLinus = yield* startConversation(team.ada, [team.linusId]);
          const linked1 = yield* linkDiscoveredSlackDm({
            workspaceId: team.workspace.id,
            actorUserId: team.adaId,
            actorSlackUserId: "UADA1",
            slackTeamId: team.teamId,
            slackChannelId: "D85BACKFILL",
            kind: "im",
            isExternal: false,
            createdAt: new Date(),
            participantSlackUserIds: ["UADA1", "ULIN1"],
          });
          assert.isDefined(linked1);
          assert.strictEqual(linked1.channelId, zekeAdaLinus.conversation.id);

          const drizzle = drizzleOf(yield* Database);
          yield* drizzle
            .delete(slackDmSyncLinks)
            .where(
              and(
                eq(slackDmSyncLinks.workspaceId, team.workspace.id),
                eq(slackDmSyncLinks.userId, team.linusId),
                eq(slackDmSyncLinks.linkId, linked1.linkId),
              ),
            );

          // Before backfill, Linus's missing sync-link row turns the DM inbound-only.
          const beforeBackfill = (yield* listConversationsOf(team.ada)).find(
            (c) => c.id === linked1.channelId,
          );
          assert.strictEqual(beforeBackfill?.slack?.outbound, false);

          // DM 2 (Ada + Linus + Grace): Linus explicitly stopped it, Grace has no DM sync.
          const zekeGroup = yield* startConversation(team.ada, [team.linusId, graceId]);
          const linked2 = yield* linkDiscoveredSlackDm({
            workspaceId: team.workspace.id,
            actorUserId: team.adaId,
            actorSlackUserId: "UADA1",
            slackTeamId: team.teamId,
            slackChannelId: "G85STOPPED",
            kind: "mpim",
            isExternal: false,
            createdAt: new Date(),
            participantSlackUserIds: ["UADA1", "ULIN1", "UGRA85"],
          });
          assert.isDefined(linked2);
          assert.strictEqual(linked2.channelId, zekeGroup.conversation.id);
          const linusGroupAccess = yield* findChannelAccess(team.linus, linked2.channelId);
          assert.strictEqual((yield* stopChannelSlackDmSync(linusGroupAccess)).changed, true);

          // Run the custom backfill migration SQL twice to confirm both effect and idempotency.
          const migrationSql = readFileSync(
            resolve(
              import.meta.dirname,
              "../migrations/20261213170044_backfill_slack_dm_sync_links/migration.sql",
            ),
            "utf8",
          );
          yield* drizzle.execute(sql.raw(migrationSql));
          yield* drizzle.execute(sql.raw(migrationSql));

          // DM 1: Linus was backfilled to active -> outbound is restored to true!
          const adaDm1 = (yield* listConversationsOf(team.ada)).find(
            (c) => c.id === linked1.channelId,
          );
          const linusDm1 = (yield* listConversationsOf(team.linus)).find(
            (c) => c.id === linked1.channelId,
          );
          assert.strictEqual(adaDm1?.slack?.outbound, true);
          assert.strictEqual(linusDm1?.slack?.canStop, true);

          // DM 2: Linus's explicit stop is preserved, and non-syncer Grace did not get a row.
          const linusDm2 = (yield* listConversationsOf(team.linus)).find(
            (c) => c.id === linked2.channelId,
          );
          const graceDm2 = (yield* listConversationsOf(grace)).find(
            (c) => c.id === linked2.channelId,
          );
          assert.strictEqual(linusDm2?.slackStopped, true);
          assert.strictEqual(linusDm2?.slack?.canStop, false);
          assert.strictEqual(graceDm2?.slack?.canStop, false);
          assert.strictEqual(graceDm2?.slack?.outbound, false);
        }),
      ),
    timeout,
  );
});
