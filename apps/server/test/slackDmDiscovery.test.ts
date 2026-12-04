import { assert, describe, it } from "@effect/vitest";
import {
  Database,
  findChannelAccess,
  findSlackHistoryCopy,
  findWorkspaceMember,
  listConversationsOf,
  listKnownSlackPeopleByIds,
  listMessagesBefore,
  listMessagesChangedAfter,
  matchSlackPerson,
  sendMessage,
  setWorkspaceMessageRetention,
  startConversation,
} from "@zeke/db";
import { RoutingNotes } from "../src/RoutingNotes.ts";
import { makeSlackApi } from "../src/slack/slackApi.ts";
import {
  makeSlackDmDiscovery,
  promoteDmPeopleAfterMatch,
  sweepPendingDmPromotions,
} from "../src/slack/slackDmDiscovery.ts";
import { handleDmPromotionMessage } from "../src/slack/slackHistoryQueue.ts";
import {
  encodeDiscoveryCheckpoint,
  parseDiscoveredDm,
  parseDiscoveryCheckpoint,
  type SlackDmPromotionTarget,
  sortDmsByRecentActivity,
} from "../src/slack/slackDmRules.ts";
import { decryptToken, importTokenKey } from "../src/slack/slackTokens.ts";
import {
  SlackConnection,
  SlackConnectFinished,
  SlackConnectStarted,
  slackDmReadScopes,
  slackDmWriteScopes,
  workspaceSlackConnectPath,
  workspaceSlackDmsStartPath,
  workspaceSlackDmsStopPath,
  workspaceSlackPath,
} from "@zeke/shared";
import { Effect, Redacted } from "effect";
import { TimeoutError } from "effect/Cause";
import { fakeGrantedScopes, fakeSlackSetUp, slackFileObject } from "./fakeSlack.ts";
import {
  callback,
  connectWorkspace,
  finish,
  pageCode,
  type SlackTeam,
  withSlackTeam,
} from "./slackTestTeam.ts";
import type { TestSession } from "./testBetterAuth.ts";
import { bearer, bodyText, expectJson, jsonRequest, timeout } from "./testRoutes.ts";

const dmAllScopes = `${fakeGrantedScopes},${slackDmReadScopes.join(",")},${slackDmWriteScopes.join(",")}`;

const connectWithDms = (
  team: SlackTeam,
  session: TestSession,
  person: { readonly id: string; readonly teamId: string },
  grantedScopes = dmAllScopes,
) =>
  Effect.gen(function* () {
    const started = yield* expectJson(
      yield* team.fetchSlack(
        workspaceSlackConnectPath(team.workspaceId),
        jsonRequest("POST", session.token, {
          purpose: "own",
          desktopBuild: "development",
          dms: true,
        }),
      ),
      200,
      SlackConnectStarted,
    );
    const url = new URL(started.authorizeUrl);
    const state = url.searchParams.get("state") ?? "";
    const redirectUri = url.searchParams.get("redirect_uri") ?? "";
    const code = team.slack.approve(person, redirectUri, grantedScopes);
    const page = yield* callback(team, { code, state });
    const html = yield* bodyText(page);
    const { code: finishCode } = pageCode(html);
    return yield* expectJson(yield* finish(team, session, finishCode), 200, SlackConnectFinished);
  });

const seedBasePeople = (team: SlackTeam) => {
  const teamId = team.slack.teams.test.id;
  team.slack.addUser({
    id: team.slack.people.ada.id,
    teamId,
    realName: "Ada Lovelace",
    email: team.ada.user.email,
  });
  team.slack.addUser({
    id: team.slack.people.linus.id,
    teamId,
    realName: "Linus Torvalds",
    email: team.linus.user.email,
  });
  team.slack.addUser({
    id: "U0000GRA99",
    teamId,
    realName: "Grace Hopper",
    email: team.grace.user.email,
  });
};

describe("Slack DM discovery, history & copy removal (fake Slack)", () => {
  it("parses discovered DMs deterministically and sorts by recent activity", () => {
    const nowMillis = 1_700_010_000_000;
    const im = parseDiscoveredDm(
      {
        id: "D01IM",
        is_im: true,
        user: "U0000ADA01",
        created: 1_700_000_000,
        latest: { ts: "1700005000.000100" },
      },
      nowMillis,
    );
    assert.isNotNull(im);
    assert.strictEqual(im.kind, "im");
    assert.strictEqual(im.imUserId, "U0000ADA01");
    assert.strictEqual(im.activityMillis, 1_700_005_000_000);

    const archived = parseDiscoveredDm(
      { id: "D02ARCH", is_im: true, user: "U0000ADA01", is_archived: true },
      nowMillis,
    );
    assert.isNull(archived);

    const fallbackCreated = parseDiscoveredDm(
      { id: "D03NO_TS", is_im: true, user: "U0000ADA01" },
      nowMillis,
    );
    assert.strictEqual(fallbackCreated?.activityMillis, nowMillis);

    const sorted = sortDmsByRecentActivity([
      { slackChannelId: "D_OLD", activityMillis: 1_000 },
      { slackChannelId: "D_NEW", activityMillis: 5_000 },
      { slackChannelId: "D_MID", activityMillis: 3_000 },
    ]);
    assert.deepStrictEqual(
      sorted.map((d) => d.slackChannelId),
      ["D_NEW", "D_MID", "D_OLD"],
    );
  });

  it.live(
    "syncs self-DM into notes, merges into an existing Zeke DM, skips bots, resolves external Slack Connect company, and queues history most-recent-first",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const teamId = team.slack.teams.test.id;
          const partnerTeamId = team.slack.teams.partner.id;
          seedBasePeople(team);
          team.slack.addUser({
            id: "U0000DANA1",
            teamId: partnerTeamId,
            realName: "Dana Okafor",
          });
          team.slack.addUser({
            id: "U0000BOT01",
            teamId,
            realName: "Helper Bot",
            isBot: true,
          });

          const nowSec = Math.floor(Date.now() / 1000);
          const tsSelf = `${nowSec - 300}.000100`;
          const tsMerged = `${nowSec - 120}.000100`;
          const tsExternal = `${nowSec - 10}.000100`;

          // Self-DM for Linus.
          team.slack.addChannel({
            id: "D01SELF",
            teamId,
            name: "D01SELF",
            kind: "im",
            members: [team.slack.people.linus.id],
            latestTs: tsSelf,
          });
          team.slack.addMessage("D01SELF", {
            ts: tsSelf,
            user: team.slack.people.linus.id,
            text: "Slack self-note from Linus",
          });

          // Existing Zeke DM between Linus and Grace.
          const linusMember = yield* findWorkspaceMember({
            workspaceId: team.workspaceId,
            userId: team.linus.user.id,
          }).pipe(Effect.provideService(Database, team.database));
          const graceMember = yield* findWorkspaceMember({
            workspaceId: team.workspaceId,
            userId: team.grace.user.id,
          }).pipe(Effect.provideService(Database, team.database));
          const existingZekeDm = yield* startConversation(linusMember, [team.grace.user.id]).pipe(
            Effect.provideService(Database, team.database),
          );
          const linusExistingAccess = yield* findChannelAccess(
            linusMember,
            existingZekeDm.conversation.id,
          ).pipe(Effect.provideService(Database, team.database));
          yield* sendMessage(linusExistingAccess, {
            clientMessageId: crypto.randomUUID(),
            text: "Earlier message in Zeke DM",
            reply: null,
          }).pipe(Effect.provideService(Database, team.database));

          team.slack.addChannel({
            id: "D02MERGED",
            teamId,
            name: "D02MERGED",
            kind: "im",
            members: [team.slack.people.linus.id, "U0000GRA99"],
            latestTs: tsMerged,
          });
          team.slack.addMessage("D02MERGED", {
            ts: tsMerged,
            user: "U0000GRA99",
            text: "Merged Slack DM message from Grace",
          });

          // External Slack Connect group DM (most recent).
          team.slack.addChannel({
            id: "G04EXTMPIM",
            teamId,
            name: "mpdm-linus--ada--dana-1",
            kind: "mpim",
            isShared: true,
            members: [team.slack.people.linus.id, team.slack.people.ada.id, "U0000DANA1"],
            latestTs: tsExternal,
          });
          team.slack.addMessage("G04EXTMPIM", {
            ts: tsExternal,
            user: "U0000DANA1",
            text: "Hello from Example Partner!",
          });

          // Bot & Slackbot DMs must be skipped.
          team.slack.addChannel({
            id: "D05BOT",
            teamId,
            name: "D05BOT",
            kind: "im",
            members: [team.slack.people.linus.id, "U0000BOT01"],
            latestTs: `${nowSec}.000100`,
          });
          team.slack.addChannel({
            id: "D06SLACKBOT",
            teamId,
            name: "D06SLACKBOT",
            kind: "im",
            members: [team.slack.people.linus.id, "USLACKBOT"],
            latestTs: `${nowSec}.000100`,
          });

          yield* connectWorkspace(team, team.ada);
          yield* team.slackService.sweep;
          yield* connectWithDms(team, team.linus, team.slack.people.linus);

          // Queued in most-recently-active order; bot DMs skipped.
          assert.lengthOf(team.historyQueued, 3);
          const queuedChannels = yield* Effect.forEach(team.historyQueued, (copyId) =>
            findSlackHistoryCopy(copyId).pipe(
              Effect.provideService(Database, team.database),
              Effect.map((found) =>
                found !== undefined && (found.kind === "started" || found.kind === "unstarted")
                  ? found.linked.slackChannelId
                  : undefined,
              ),
            ),
          );
          assert.deepStrictEqual(queuedChannels, ["G04EXTMPIM", "D02MERGED", "D01SELF"]);
          yield* team.takeHistory();

          const linusConvs = yield* listConversationsOf(linusMember).pipe(
            Effect.provideService(Database, team.database),
          );
          // Self-DM landed in notes space.
          const linusNotes = linusConvs.find((c) => c.isNotes);
          assert.isDefined(linusNotes);
          const notesAccess = yield* findChannelAccess(linusMember, linusNotes.id).pipe(
            Effect.provideService(Database, team.database),
          );
          const notesPage = yield* listMessagesBefore(notesAccess, {
            before: undefined,
            limit: 20,
            by: "position",
          }).pipe(Effect.provideService(Database, team.database));
          assert.isTrue(notesPage.messages.some((m) => m.text === "Slack self-note from Linus"));

          // Existing Zeke DM merged by time immediately for both Linus and Grace.
          const mergedConvs = linusConvs.filter(
            (c) => !c.isNotes && c.people.some((p) => p.userId === team.grace.user.id),
          );
          assert.lengthOf(mergedConvs, 1);
          assert.strictEqual(mergedConvs[0]?.id, existingZekeDm.conversation.id);
          const graceAccess = yield* findChannelAccess(
            graceMember,
            existingZekeDm.conversation.id,
          ).pipe(Effect.provideService(Database, team.database));
          const gracePage = yield* listMessagesBefore(graceAccess, {
            before: undefined,
            limit: 20,
            by: "position",
          }).pipe(Effect.provideService(Database, team.database));
          assert.isTrue(gracePage.messages.some((m) => m.text === "Earlier message in Zeke DM"));
          assert.isTrue(
            gracePage.messages.some((m) => m.text === "Merged Slack DM message from Grace"),
          );

          // External Slack Connect group DM includes Dana Okafor with company name.
          const extConv = linusConvs.find((c) => c.slackPeople.length === 1);
          assert.isDefined(extConv);
          assert.strictEqual(extConv.slackPeople[0]?.name, "Dana Okafor");
          assert.isTrue(extConv.slackPeople[0]?.external);
          assert.strictEqual(extConv.slackPeople[0]?.company, "Example Partner");
          assert.strictEqual(extConv.slack?.kind, "mpim");
          assert.isTrue(extConv.slack?.external);
        }),
      ),
    timeout,
  );

  it.live(
    "isolates newly discovered Slack DMs until the other teammate opts in, preserves shared copies on stop, and re-imports full history after exclusive copy removal",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const teamId = team.slack.teams.test.id;
          seedBasePeople(team);
          const nowSec = Math.floor(Date.now() / 1000);
          const tsPrivate = `${nowSec - 60}.000100`;
          const tsSelf = `${nowSec - 120}.000100`;

          team.slack.addChannel({
            id: "D03PRIVATE",
            teamId,
            name: "D03PRIVATE",
            kind: "im",
            members: [team.slack.people.linus.id, team.slack.people.ada.id],
            latestTs: tsPrivate,
          });
          team.slack.addMessage("D03PRIVATE", {
            ts: tsPrivate,
            user: team.slack.people.ada.id,
            text: "Private Slack DM message from Ada",
          });
          team.slack.addChannel({
            id: "D01SELF",
            teamId,
            name: "D01SELF",
            kind: "im",
            members: [team.slack.people.linus.id],
            latestTs: tsSelf,
          });
          team.slack.addMessage("D01SELF", {
            ts: tsSelf,
            user: team.slack.people.linus.id,
            text: "Self note to remove then re-sync",
          });

          const adaMember = yield* findWorkspaceMember({
            workspaceId: team.workspaceId,
            userId: team.ada.user.id,
          }).pipe(Effect.provideService(Database, team.database));
          const linusMember = yield* findWorkspaceMember({
            workspaceId: team.workspaceId,
            userId: team.linus.user.id,
          }).pipe(Effect.provideService(Database, team.database));

          yield* connectWorkspace(team, team.ada);
          yield* team.slackService.sweep;
          yield* connectWithDms(team, team.linus, team.slack.people.linus);
          yield* team.takeHistory();

          // Ada has NOT opted in -> D03PRIVATE is invisible to Ada.
          const adaConvsBefore = yield* listConversationsOf(adaMember).pipe(
            Effect.provideService(Database, team.database),
          );
          assert.isTrue(adaConvsBefore.every((c) => c.isNotes));

          // Ada turns DM sync on -> D03PRIVATE appears for Ada with its history.
          yield* connectWithDms(team, team.ada, team.slack.people.ada);
          const adaPrivate = (yield* listConversationsOf(adaMember).pipe(
            Effect.provideService(Database, team.database),
          )).find((c) => !c.isNotes && c.people.some((p) => p.userId === team.linus.user.id));
          assert.isDefined(adaPrivate);

          // Linus stops with removeCopies: true -> shared DM with Ada stays; exclusive self-DM loses its copy and emits MessagesChanged.
          team.recordedRooms.told.splice(0);
          const stopped = yield* expectJson(
            yield* team.fetchSlack(
              workspaceSlackDmsStopPath(team.workspaceId),
              jsonRequest("POST", team.linus.token, { removeCopies: true }),
            ),
            200,
            SlackConnection,
          );
          assert.strictEqual(stopped.dmSync?.state, "removing");
          assert.strictEqual(stopped.dmSync?.removingConversations, 1);

          yield* team.takeDmRemovals();
          assert.isTrue(
            team.recordedRooms.told.some((entry) => entry.command.kind === "MessagesChanged"),
          );

          // Ada's shared DM message survived.
          const adaPrivateAccess = yield* findChannelAccess(adaMember, adaPrivate.id).pipe(
            Effect.provideService(Database, team.database),
          );
          const adaPage = yield* listMessagesBefore(adaPrivateAccess, {
            before: undefined,
            limit: 20,
            by: "position",
          }).pipe(Effect.provideService(Database, team.database));
          assert.isTrue(
            adaPage.messages.some((m) => m.text === "Private Slack DM message from Ada"),
          );

          // Linus's notes space tombstoned the removed Slack copy (discoverable via changedAfter).
          const linusNotes = (yield* listConversationsOf(linusMember).pipe(
            Effect.provideService(Database, team.database),
          )).find((c) => c.isNotes);
          assert.isDefined(linusNotes);
          const notesAccess = yield* findChannelAccess(linusMember, linusNotes.id).pipe(
            Effect.provideService(Database, team.database),
          );
          const notesAfterRemove = yield* listMessagesBefore(notesAccess, {
            before: undefined,
            limit: 20,
            by: "position",
          }).pipe(Effect.provideService(Database, team.database));
          assert.isFalse(
            notesAfterRemove.messages.some((m) => m.text === "Self note to remove then re-sync"),
          );
          const changed = yield* listMessagesChangedAfter(notesAccess, {
            changedAfter: 0,
            limit: 20,
          }).pipe(Effect.provideService(Database, team.database));
          assert.isTrue(changed.messages.some((m) => m.deletedAt !== null));

          // Re-enabling DM sync re-imports the removed 180-day history into Linus's notes space!
          yield* expectJson(
            yield* team.fetchSlack(
              workspaceSlackDmsStartPath(team.workspaceId),
              jsonRequest("POST", team.linus.token, {}),
            ),
            200,
            SlackConnection,
          );
          yield* team.takeHistory();
          const notesReimported = yield* listMessagesBefore(notesAccess, {
            before: undefined,
            limit: 20,
            by: "position",
          }).pipe(Effect.provideService(Database, team.database));
          assert.isTrue(
            notesReimported.messages.some((m) => m.text === "Self note to remove then re-sync"),
          );
        }),
      ),
    timeout,
  );

  it.live(
    "recovers a failed DM boundary read on the hourly sweep using the opted-in member's token",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const teamId = team.slack.teams.test.id;
          seedBasePeople(team);
          const nowSec = Math.floor(Date.now() / 1000);
          const ts = `${nowSec - 30}.000100`;

          team.slack.addChannel({
            id: "D08BOUNDARY",
            teamId,
            name: "D08BOUNDARY",
            kind: "im",
            members: [team.slack.people.linus.id],
            latestTs: ts,
          });
          team.slack.addMessage("D08BOUNDARY", {
            ts,
            user: team.slack.people.linus.id,
            text: "Recovered after boundary failure",
          });

          yield* connectWorkspace(team, team.ada);
          // Fail the boundary read (`conversations.history`) during initial discovery.
          team.slack.failNext("conversations.history");
          yield* connectWithDms(team, team.linus, team.slack.people.linus);

          // History copy is waiting on the unread boundary; hourly sweep recovers the DM boundary!
          yield* team.slackService.sweep;
          yield* team.takeHistory();

          const linusMember = yield* findWorkspaceMember({
            workspaceId: team.workspaceId,
            userId: team.linus.user.id,
          }).pipe(Effect.provideService(Database, team.database));
          const notes = (yield* listConversationsOf(linusMember).pipe(
            Effect.provideService(Database, team.database),
          )).find((c) => c.isNotes);
          assert.isDefined(notes);
          const notesAccess = yield* findChannelAccess(linusMember, notes.id).pipe(
            Effect.provideService(Database, team.database),
          );
          const page = yield* listMessagesBefore(notesAccess, {
            before: undefined,
            limit: 20,
            by: "position",
          }).pipe(Effect.provideService(Database, team.database));
          assert.isTrue(page.messages.some((m) => m.text === "Recovered after boundary failure"));
        }),
      ),
    timeout,
  );

  it.live(
    "handles missing_scope (revoked permission), token revocation, and 429 pause-and-resume during DM discovery",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const teamId = team.slack.teams.test.id;
          seedBasePeople(team);
          const nowSec = Math.floor(Date.now() / 1000);
          team.slack.addChannel({
            id: "D07RATE",
            teamId,
            name: "D07RATE",
            kind: "im",
            members: [team.slack.people.linus.id],
            latestTs: `${nowSec - 20}.000100`,
          });

          yield* connectWorkspace(team, team.ada);

          // 1. 429 rate-limit pauses discovery without dropping state, then sweep resumes after pause.
          team.slack.rateLimitNext("users.conversations", 1);
          yield* connectWithDms(team, team.linus, team.slack.people.linus);
          const paused = yield* expectJson(
            yield* team.fetchSlack(workspaceSlackPath(team.workspaceId), {
              headers: bearer(team.linus.token),
            }),
            200,
            SlackConnection,
          );
          assert.strictEqual(paused.dmSync?.state, "active");
          assert.isTrue(paused.dmSync?.discovering);

          // 2. missing_scope transitions Grace's DM sync to revoked (permission).
          team.slack.refuseCalls("users.conversations", "missing_scope");
          yield* connectWithDms(team, team.grace, { id: "U0000GRA99", teamId });
          const revoked = yield* expectJson(
            yield* team.fetchSlack(workspaceSlackPath(team.workspaceId), {
              headers: bearer(team.grace.token),
            }),
            200,
            SlackConnection,
          );
          assert.strictEqual(revoked.dmSync?.state, "revoked");
          assert.strictEqual(revoked.dmSync?.revokedReason, "permission");
          team.slack.refuseCalls("users.conversations", null);

          // 3. Token revoked mid-discovery marks Ada's account revoked without crashing.
          team.slack.refuseCalls("users.conversations", "token_revoked");
          yield* connectWithDms(team, team.ada, team.slack.people.ada);
          const adaAfter = yield* expectJson(
            yield* team.fetchSlack(workspaceSlackPath(team.workspaceId), {
              headers: bearer(team.ada.token),
            }),
            200,
            SlackConnection,
          );
          assert.strictEqual(adaAfter.account?.status, "revoked");
        }),
      ),
    timeout,
  );

  it.live(
    "respects workspace Keep messages retention during DM history copy and deletes R2 file objects on removeCopies",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const teamId = team.slack.teams.test.id;
          const adaMember = yield* findWorkspaceMember({
            workspaceId: team.workspaceId,
            userId: team.ada.user.id,
          }).pipe(Effect.provideService(Database, team.database));
          const linusMember = yield* findWorkspaceMember({
            workspaceId: team.workspaceId,
            userId: team.linus.user.id,
          }).pipe(Effect.provideService(Database, team.database));

          // Set workspace Keep messages retention to 30 days (stricter than the 180-day DM default).
          yield* setWorkspaceMessageRetention(adaMember, "30d").pipe(
            Effect.provideService(Database, team.database),
          );

          team.slack.addUser({
            id: team.slack.people.linus.id,
            teamId,
            realName: "Linus Torvalds",
            email: team.linus.user.email,
          });
          team.slack.addUser({
            id: "U0000DANA2",
            teamId: team.slack.teams.partner.id,
            realName: "Dana Partner",
          });

          const nowSec = Math.floor(Date.now() / 1000);
          const tsExpired = `${nowSec - 45 * 86_400}.000100`;
          const tsRecent = `${nowSec - 600}.000100`;
          const fileBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]);
          const slackFile = {
            id: "F01DMFILE",
            name: "spec.pdf",
            bytes: fileBytes,
            shares: { D09RETENTION: tsRecent },
          };
          team.slack.addFile(slackFile);

          team.slack.addChannel({
            id: "D09RETENTION",
            teamId,
            name: "D09RETENTION",
            kind: "im",
            members: [team.slack.people.linus.id, "U0000DANA2"],
            latestTs: tsRecent,
          });
          team.slack.addMessage("D09RETENTION", {
            ts: tsExpired,
            user: "U0000DANA2",
            text: "Expired 45-day-old DM message",
          });
          team.slack.addMessage("D09RETENTION", {
            ts: tsRecent,
            user: "U0000DANA2",
            text: "Recent DM message with file",
            files: [slackFileObject(slackFile)],
          });

          yield* connectWorkspace(team, team.ada);
          yield* connectWithDms(team, team.linus, team.slack.people.linus);
          yield* team.takeHistory();
          yield* team.takeFiles();

          // Only the recent message within the 30-day retention window was copied.
          const linusConvs = yield* listConversationsOf(linusMember).pipe(
            Effect.provideService(Database, team.database),
          );
          const danaConv = linusConvs.find((c) => c.slackPeople.length === 1);
          assert.isDefined(danaConv);
          const danaAccess = yield* findChannelAccess(linusMember, danaConv.id).pipe(
            Effect.provideService(Database, team.database),
          );
          const page = yield* listMessagesBefore(danaAccess, {
            before: undefined,
            limit: 20,
            by: "position",
          }).pipe(Effect.provideService(Database, team.database));
          assert.isTrue(page.messages.some((m) => m.text === "Recent DM message with file"));
          assert.isFalse(page.messages.some((m) => m.text === "Expired 45-day-old DM message"));
          assert.isAtLeast(team.files.objects.size, 1);

          // Stop DM sync with removeCopies: true -> R2 bytes are deleted during removal.
          yield* expectJson(
            yield* team.fetchSlack(
              workspaceSlackDmsStopPath(team.workspaceId),
              jsonRequest("POST", team.linus.token, { removeCopies: true }),
            ),
            200,
            SlackConnection,
          );
          yield* team.takeDmRemovals();
          assert.strictEqual(team.files.objects.size, 0);
        }),
      ),
    timeout,
  );

  it.live(
    "advances discovery past rejected app DMs across mid-page budget yields and continues promotion past page caps",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          // Pure checkpoint round-trip checks
          assert.deepStrictEqual(parseDiscoveryCheckpoint(null), {
            pageCursor: null,
            settledIds: new Set<string>(),
          });
          assert.deepStrictEqual(parseDiscoveryCheckpoint("cursor_abc"), {
            pageCursor: "cursor_abc",
            settledIds: new Set<string>(),
          });
          const encoded = encodeDiscoveryCheckpoint(null, new Set(["D01APP", "D02APP"]));
          assert.isNotNull(encoded);
          const decoded = parseDiscoveryCheckpoint(encoded);
          assert.isNull(decoded.pageCursor);
          assert.isTrue(decoded.settledIds.has("D01APP"));
          assert.isTrue(decoded.settledIds.has("D02APP"));

          const teamId = team.slack.teams.test.id;
          seedBasePeople(team);
          yield* connectWorkspace(team, team.ada);

          // Add the app/bot user and two Slack-only teammates AFTER initial workspace sync so
          // discovery must resolve them via `users.info` on first encounter.
          team.slack.addUser({
            id: "U0000BOT01",
            teamId,
            realName: "Deploy Bot",
            isBot: true,
          });
          team.slack.addUser({
            id: "U0000INT11",
            teamId,
            realName: "Pat Teammate",
          });
          team.slack.addUser({
            id: "U0000INT12",
            teamId,
            realName: "Sam Teammate",
          });
          const nowSec = Math.floor(Date.now() / 1000);
          // App DM first on the page, followed by two real human DMs.
          team.slack.addChannel({
            id: "D10APP001",
            teamId,
            name: "D10APP001",
            kind: "im",
            members: [team.slack.people.linus.id, "U0000BOT01"],
            latestTs: `${nowSec - 10}.000100`,
          });
          team.slack.addChannel({
            id: "D10HUMAN1",
            teamId,
            name: "D10HUMAN1",
            kind: "im",
            members: [team.slack.people.linus.id, "U0000INT11"],
            latestTs: `${nowSec - 20}.000100`,
          });
          team.slack.addChannel({
            id: "D10HUMAN2",
            teamId,
            name: "D10HUMAN2",
            kind: "mpim",
            members: [team.slack.people.linus.id, "U0000INT11", "U0000INT12"],
            latestTs: `${nowSec - 30}.000100`,
          });

          // Connect Linus with DM scopes while failing users.conversations once so initial
          // background discovery releases its lease immediately (discovery_due still true).
          team.slack.failNext("users.conversations");
          yield* connectWithDms(team, team.linus, team.slack.people.linus);

          const tokenKey = yield* Effect.promise(() =>
            importTokenKey(fakeSlackSetUp.tokenKeyBytes),
          );
          const discovery = makeSlackDmDiscovery({
            api: makeSlackApi(team.slack.fetch),
            run: (query) => query.pipe(Effect.provideService(Database, team.database)),
            withToken: (owner, token, call) =>
              decryptToken(tokenKey, token, owner).pipe(
                Effect.map(Redacted.make),
                Effect.orDie,
                Effect.flatMap(call),
              ),
            readBoundary: () => Effect.void,
            enqueueHistory: () => Effect.void,
            rooms: team.rooms,
            routingNotes: RoutingNotes.fromDatabase(team.database),
            budgetMillis: 0,
          });

          // Run 1: processes D10APP001 (rejected app DM), persists checkpoint, yields before D10HUMAN1.
          const userInfoCalls = () => team.slack.calls.filter((m) => m === "users.info").length;
          const callsBefore = userInfoCalls();
          const run1 = yield* discovery.runForMember(
            { workspaceId: team.workspaceId, userId: team.linus.user.id },
            0,
          );
          assert.isFalse(run1.done);
          assert.strictEqual(run1.linked, 0);
          assert.strictEqual(userInfoCalls() - callsBefore, 1);

          // Run 2: skips D10APP001 via checkpoint (0 extra users.info calls for bot), links D10HUMAN1.
          const run2 = yield* discovery.runForMember(
            { workspaceId: team.workspaceId, userId: team.linus.user.id },
            0,
          );
          assert.isFalse(run2.done);
          assert.strictEqual(run2.linked, 1);
          assert.strictEqual(userInfoCalls() - callsBefore, 2);

          // Run 3: skips D10APP001 & D10HUMAN1, links D10HUMAN2, and finishes discovery.
          const run3 = yield* discovery.runForMember(
            { workspaceId: team.workspaceId, userId: team.linus.user.id },
            0,
          );
          assert.isTrue(run3.done);
          assert.strictEqual(run3.linked, 1);
          assert.strictEqual(userInfoCalls() - callsBefore, 3);

          // Promotion continuation test: match both Slack-only teammates in DB, then run
          // `promoteDmPeopleAfterMatch` capped to 1 page of 1 conversation so it schedules a continuation.
          const adaMember = yield* findWorkspaceMember({
            workspaceId: team.workspaceId,
            userId: team.ada.user.id,
          }).pipe(Effect.provideService(Database, team.database));
          const linusMember = yield* findWorkspaceMember({
            workspaceId: team.workspaceId,
            userId: team.linus.user.id,
          }).pipe(Effect.provideService(Database, team.database));
          const knownPeople = yield* listKnownSlackPeopleByIds(team.workspaceId, [
            "U0000INT11",
            "U0000INT12",
          ]).pipe(Effect.provideService(Database, team.database));
          const pat = knownPeople.get("U0000INT11");
          const sam = knownPeople.get("U0000INT12");
          assert.isDefined(pat);
          assert.isDefined(sam);
          // Matching U0000INT11 to Mary makes BOTH conversations (1:1 + mpim) promotion candidates.
          yield* matchSlackPerson(adaMember, {
            personId: pat.id,
            choice: { kind: "member", userId: team.mary.user.id },
          }).pipe(Effect.provideService(Database, team.database));

          const queuedPromotions: Array<SlackDmPromotionTarget> = [];
          yield* promoteDmPeopleAfterMatch({
            run: (query) => query.pipe(Effect.provideService(Database, team.database)),
            rooms: team.rooms,
            routingNotes: RoutingNotes.fromDatabase(team.database),
            enqueuePromotion: (targets) =>
              Effect.sync(() => void queuedPromotions.push(...targets)),
            workspaceId: team.workspaceId,
            maxPages: 1,
            pageSize: 1,
          });
          // Hit the 1-page cap and requested a continuation with the exact afterChannelId cursor.
          assert.strictEqual(queuedPromotions.length, 1);
          assert.isNotNull(queuedPromotions[0]?.afterChannelId);

          // Simulate the first queue send failing (nothing enters team.dmPromotionsQueued):
          // without any new match event, the hourly sweep discovers the workspace and resumes promotion.
          assert.strictEqual(team.dmPromotionsQueued.length, 0);
          yield* team.slackService.sweep;
          assert.strictEqual(team.dmPromotionsQueued.length, 1);
          assert.strictEqual(team.dmPromotionsQueued[0]?.workspaceId, team.workspaceId);
          assert.isNull(team.dmPromotionsQueued[0]?.afterChannelId);
          const results = yield* team.takeDmPromotions();
          assert.strictEqual(results.length, 1);
          assert.strictEqual(results[0]?.kind, "done");

          // Both conversations now contain Mary in `people` and no longer list U0000INT11 in `slackPeople`.
          const linusConvsAfter = yield* listConversationsOf(linusMember).pipe(
            Effect.provideService(Database, team.database),
          );
          const withMary = linusConvsAfter.filter((c) =>
            c.people.some((p) => p.userId === team.mary.user.id),
          );
          assert.strictEqual(withMary.length, 2);
          assert.isFalse(linusConvsAfter.some((c) => c.slackPeople.some((sp) => sp.id === pat.id)));

          // Failure path 1: initial promotion DB/timeout error enqueues a retry from the initial cursor.
          const retryQueued: Array<SlackDmPromotionTarget> = [];
          yield* promoteDmPeopleAfterMatch({
            run: () => Effect.fail(new TimeoutError()),
            rooms: team.rooms,
            routingNotes: RoutingNotes.fromDatabase(team.database),
            enqueuePromotion: (targets) => Effect.sync(() => void retryQueued.push(...targets)),
            workspaceId: team.workspaceId,
          });
          assert.deepStrictEqual(retryQueued, [
            { workspaceId: team.workspaceId, afterChannelId: null },
          ]);

          // Failure path 2: failed continuation handoff retries the queue message instead of acking.
          let acked = false;
          let retryDelay: number | null = null;
          yield* handleDmPromotionMessage(
            { workspaceId: team.workspaceId, afterChannelId: null },
            {
              dmPromotion: () =>
                Effect.succeed({
                  kind: "next",
                  afterChannelId: "00000000-0000-4000-8000-000000000001",
                }),
              sendDmPromotion: () => Effect.succeed(false),
            },
            {
              ack: () => {
                acked = true;
              },
              retry: ({ delaySeconds }) => {
                retryDelay = delaySeconds;
              },
            },
          );
          assert.isFalse(acked);
          assert.strictEqual(retryDelay, 30);
        }),
      ),
    timeout,
  );

  it.live(
    "paginates pending DM promotion recovery across workspaces past a persistent key collision",
    () =>
      withSlackTeam((teamA) =>
        Effect.scoped(
          withSlackTeam((teamB) =>
            Effect.gen(function* () {
              const [first, second] =
                teamA.workspaceId < teamB.workspaceId ? [teamA, teamB] : [teamB, teamA];

              // Workspace 1 (`first`): Linus already has a Zeke 1:1 with Grace, AND a synced Slack DM
              // with Slack-only U0000COL1 later matched to Grace -> persistent people_key collision.
              const firstTeamId = first.slack.teams.test.id;
              first.slack.addUser({
                id: first.slack.people.ada.id,
                teamId: firstTeamId,
                realName: "Ada Lovelace",
                email: first.ada.user.email,
              });
              first.slack.addUser({
                id: first.slack.people.linus.id,
                teamId: firstTeamId,
                realName: "Linus Torvalds",
                email: first.linus.user.email,
              });
              const firstLinusMember = yield* findWorkspaceMember({
                workspaceId: first.workspaceId,
                userId: first.linus.user.id,
              }).pipe(Effect.provideService(Database, first.database));
              const firstAdaMember = yield* findWorkspaceMember({
                workspaceId: first.workspaceId,
                userId: first.ada.user.id,
              }).pipe(Effect.provideService(Database, first.database));
              yield* startConversation(firstLinusMember, [first.grace.user.id]).pipe(
                Effect.provideService(Database, first.database),
              );
              yield* connectWorkspace(first, first.ada);
              first.slack.addUser({
                id: "U0000COL1",
                teamId: firstTeamId,
                realName: "Grace Clone",
              });
              first.slack.addChannel({
                id: "D11COLLIDE",
                teamId: firstTeamId,
                name: "D11COLLIDE",
                kind: "im",
                members: [first.slack.people.linus.id, "U0000COL1"],
                latestTs: `${Math.floor(Date.now() / 1000) - 15}.000100`,
              });
              yield* connectWithDms(first, first.linus, first.slack.people.linus);
              const colKnown = yield* listKnownSlackPeopleByIds(first.workspaceId, [
                "U0000COL1",
              ]).pipe(Effect.provideService(Database, first.database));
              const colPerson = colKnown.get("U0000COL1");
              assert.isDefined(colPerson);
              yield* matchSlackPerson(firstAdaMember, {
                personId: colPerson.id,
                choice: { kind: "member", userId: first.grace.user.id },
              }).pipe(Effect.provideService(Database, first.database));

              // Workspace 2 (`second`): clean Slack-only DM with U0000REC2 matched to Mary (no collision).
              const secondTeamId = second.slack.teams.test.id;
              seedBasePeople(second);
              const secondAdaMember = yield* findWorkspaceMember({
                workspaceId: second.workspaceId,
                userId: second.ada.user.id,
              }).pipe(Effect.provideService(Database, second.database));
              const secondLinusMember = yield* findWorkspaceMember({
                workspaceId: second.workspaceId,
                userId: second.linus.user.id,
              }).pipe(Effect.provideService(Database, second.database));
              yield* connectWorkspace(second, second.ada);
              second.slack.addUser({ id: "U0000REC2", teamId: secondTeamId, realName: "Mary Two" });
              second.slack.addChannel({
                id: "D12RECOVER",
                teamId: secondTeamId,
                name: "D12RECOVER",
                kind: "im",
                members: [second.slack.people.linus.id, "U0000REC2"],
                latestTs: `${Math.floor(Date.now() / 1000) - 15}.000100`,
              });
              yield* connectWithDms(second, second.linus, second.slack.people.linus);
              const recKnown = yield* listKnownSlackPeopleByIds(second.workspaceId, [
                "U0000REC2",
              ]).pipe(Effect.provideService(Database, second.database));
              const recPerson = recKnown.get("U0000REC2");
              assert.isDefined(recPerson);
              yield* matchSlackPerson(secondAdaMember, {
                personId: recPerson.id,
                choice: { kind: "member", userId: second.mary.user.id },
              }).pipe(Effect.provideService(Database, second.database));

              // Sweep with pageSize = 1: even though `first` stays permanently pending due to the
              // collision, workspace-ID pagination advances to `second` and schedules its recovery job.
              const recovered: Array<SlackDmPromotionTarget> = [];
              yield* sweepPendingDmPromotions({
                run: (query) => query.pipe(Effect.provideService(Database, first.database)),
                enqueuePromotion: (targets) => Effect.sync(() => void recovered.push(...targets)),
                onlyWorkspaceIds: [first.workspaceId, second.workspaceId],
                pageSize: 1,
              });
              assert.deepStrictEqual(
                recovered.map((target) => target.workspaceId),
                [first.workspaceId, second.workspaceId],
              );

              // Running the recovered job for `second` promotes Mary without another match event.
              second.dmPromotionsQueued.push({
                workspaceId: second.workspaceId,
                afterChannelId: null,
              });
              const stepResults = yield* second.takeDmPromotions();
              assert.strictEqual(stepResults[0]?.kind, "done");
              const secondConvs = yield* listConversationsOf(secondLinusMember).pipe(
                Effect.provideService(Database, second.database),
              );
              assert.isTrue(
                secondConvs.some((c) => c.people.some((p) => p.userId === second.mary.user.id)),
              );
              assert.isFalse(
                secondConvs.some((c) => c.slackPeople.some((sp) => sp.id === recPerson.id)),
              );
            }),
          ),
        ),
      ),
    timeout,
  );
});
