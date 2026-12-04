import { assert, describe, it } from "@effect/vitest";
import {
  Channel,
  ChannelList,
  ChannelNotFound,
  channelFilesPath,
  channelMessageRetentionEstimatePath,
  channelMessageRetentionPath,
  channelMessagesPath,
  conversationsPath,
  FileUploadCompleted,
  FileUploadStarted,
  FilePieceStored,
  fileCompletePath,
  filePiecePath,
  InvalidWorkspaceRequest,
  MessagePage,
  MessageRetentionEstimate,
  MessageSent,
  OpenedConversation,
  WorkspaceActionNotAllowed,
  Workspace,
  workspaceChannelsPath,
  workspaceMessageRetentionEstimatePath,
  workspaceMessageRetentionPath,
  WorkspaceNotFound,
} from "@zeke/shared";
import {
  ageMessagesForTests,
  insertMessagesForTests,
  messageFileStatusesForTests,
} from "@zeke/db/testing";
import { Effect, Logger } from "effect";
import { makeRetentionSweep, retentionBatchSize } from "../src/messageRetentionSweep.ts";
import { Rooms } from "../src/Rooms.ts";
import { makeSweepBudget, type SweepBudget } from "../src/sweepBudget.ts";
import type { TestSession } from "./testBetterAuth.ts";
import {
  bearer,
  expectJson,
  jsonHeaders,
  jsonRequest,
  onDatabase,
  type Team,
  timeout,
  withTeam,
} from "./testRoutes.ts";

/**
 * "Keep messages" through the routes and the hourly sweep, against the
 * real local Postgres with real Better Auth sessions (see `testRoutes.ts`).
 * The team: Ada owns it, Grace is an admin, Linus a member, Mary a guest,
 * and Eve is outside it. `@zeke/db`'s own tests cover the rules in depth.
 */

const generalOf = (team: Team) =>
  Effect.gen(function* () {
    const response = yield* team.fetch(workspaceChannelsPath(team.workspaceId), {
      headers: bearer(team.linus.token),
    });
    const list = yield* expectJson(response, 200, ChannelList);
    return list.channels[0]?.id ?? "";
  });

const send = (
  team: Team,
  session: TestSession,
  channelId: string,
  text: string,
  fileIds: ReadonlyArray<string> = [],
) =>
  Effect.flatMap(
    team.fetch(
      channelMessagesPath(team.workspaceId, channelId),
      jsonRequest("POST", session.token, { clientMessageId: crypto.randomUUID(), text, fileIds }),
    ),
    (response) => expectJson(response, 200, MessageSent),
  );

/** A one-piece file of `bytes` uploaded and completed by `session`: its id. */
const upload = (
  team: Team,
  session: TestSession,
  channelId: string,
  bytes: Uint8Array<ArrayBuffer>,
) =>
  Effect.gen(function* () {
    const started = yield* expectJson(
      yield* team.fetch(
        channelFilesPath(team.workspaceId, channelId),
        jsonRequest("POST", session.token, { name: "notes.bin", size: bytes.length }),
      ),
      200,
      FileUploadStarted,
    );
    yield* expectJson(
      yield* team.fetch(filePiecePath(team.workspaceId, channelId, started.fileId, 1), {
        method: "PUT",
        headers: { ...bearer(session.token), "content-type": "application/octet-stream" },
        body: bytes,
      }),
      200,
      FilePieceStored,
    );
    yield* expectJson(
      yield* team.fetch(fileCompletePath(team.workspaceId, channelId, started.fileId), {
        method: "POST",
        headers: jsonHeaders(session.token),
      }),
      200,
      FileUploadCompleted,
    );
    return started.fileId;
  });

const put = (team: Team, session: TestSession, path: string, body: unknown) =>
  team.fetch(path, jsonRequest("PUT", session.token, body));

const get = (team: Team, session: TestSession, path: string) =>
  team.fetch(path, { headers: bearer(session.token) });

/** What the routes told the rooms since the last call, emptied. */
const toldSince = (team: Team) => team.recordedRooms.told.splice(0).map((entry) => entry.command);

const sweep = (team: Team) =>
  makeRetentionSweep(team.database, { onlyWorkspaceIds: [team.workspaceId] })(
    team.memoryFiles.store,
    team.messageFiles,
  ).pipe(Effect.provideService(Rooms, team.rooms));

/** General with `count` messages ten days old, and the workspace keeping 7 days. */
const oldGeneral = (team: Team, count: number) =>
  Effect.gen(function* () {
    const generalId = yield* generalOf(team);
    yield* onDatabase(
      team.database,
      Effect.gen(function* () {
        yield* insertMessagesForTests({
          workspaceId: team.workspaceId,
          channelId: generalId,
          authorUserId: team.linus.user.id,
          count,
        });
        yield* ageMessagesForTests({ channelId: generalId, days: 10 });
      }),
    );
    yield* expectJson(
      yield* put(team, team.ada, workspaceMessageRetentionPath(team.workspaceId), {
        keep: "7d",
      }),
      200,
      Workspace,
    );
    toldSince(team);
    return generalId;
  });

const sweepWithin = (team: Team, budget: SweepBudget) =>
  makeRetentionSweep(team.database, { onlyWorkspaceIds: [team.workspaceId] })(
    team.memoryFiles.store,
    team.messageFiles,
    budget,
  ).pipe(Effect.provideService(Rooms, team.rooms));

describe("the workspace's Keep messages", () => {
  it.live(
    "is set by owners and admins, tells everyone the workspace changed, and refuses anyone else",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const path = workspaceMessageRetentionPath(team.workspaceId);
          toldSince(team);
          const set = yield* expectJson(
            yield* put(team, team.grace, path, { keep: "90d" }),
            200,
            Workspace,
          );
          assert.strictEqual(set.messageRetention, "90d");
          assert.deepStrictEqual(
            toldSince(team).map((command) => command.kind),
            ["NotesRefreshed"],
          );
          // The same choice again tells nobody.
          yield* expectJson(yield* put(team, team.ada, path, { keep: "90d" }), 200, Workspace);
          assert.deepStrictEqual(toldSince(team), []);

          yield* expectJson(
            yield* put(team, team.linus, path, { keep: "7d" }),
            403,
            WorkspaceActionNotAllowed,
          );
          yield* expectJson(
            yield* put(team, team.mary, path, { keep: "7d" }),
            403,
            WorkspaceActionNotAllowed,
          );
          yield* expectJson(
            yield* put(team, team.eve, path, { keep: "7d" }),
            404,
            WorkspaceNotFound,
          );
          yield* expectJson(
            yield* put(team, team.ada, path, { keep: "3d" }),
            400,
            InvalidWorkspaceRequest,
          );
          yield* expectJson(
            yield* put(team, team.ada, path, { keep: null }),
            400,
            InvalidWorkspaceRequest,
          );
          // Not without the JSON content type.
          const plain = yield* team.fetch(path, {
            method: "PUT",
            headers: { ...bearer(team.ada.token), "content-type": "text/plain" },
            body: JSON.stringify({ keep: "7d" }),
          });
          yield* expectJson(plain, 400, InvalidWorkspaceRequest);
        }),
      ),
    timeout,
  );

  it.live(
    "estimates what a choice would delete, for owners and admins only",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const fileId = yield* upload(team, team.linus, generalId, new Uint8Array(1_234));
          const old = yield* send(team, team.linus, generalId, "old", [fileId]);
          yield* send(team, team.linus, generalId, "new");
          yield* onDatabase(
            team.database,
            ageMessagesForTests({ messageIds: [old.message.id], days: 40 }),
          );
          const estimate = yield* expectJson(
            yield* get(
              team,
              team.ada,
              workspaceMessageRetentionEstimatePath(team.workspaceId, "30d"),
            ),
            200,
            MessageRetentionEstimate,
          );
          assert.deepStrictEqual(
            { ...estimate },
            {
              _tag: "MessageRetentionEstimate",
              messages: 1,
              files: 1,
              bytes: 1_234,
              capped: false,
            },
          );
          const channel = yield* expectJson(
            yield* get(
              team,
              team.grace,
              channelMessageRetentionEstimatePath(team.workspaceId, generalId, "30d"),
            ),
            200,
            MessageRetentionEstimate,
          );
          assert.strictEqual(channel.messages, 1);

          yield* expectJson(
            yield* get(
              team,
              team.linus,
              workspaceMessageRetentionEstimatePath(team.workspaceId, "30d"),
            ),
            403,
            WorkspaceActionNotAllowed,
          );
          yield* expectJson(
            yield* get(
              team,
              team.eve,
              workspaceMessageRetentionEstimatePath(team.workspaceId, "30d"),
            ),
            404,
            WorkspaceNotFound,
          );
          for (const keep of ["", "3d", "FOREVER"]) {
            yield* expectJson(
              yield* get(
                team,
                team.ada,
                workspaceMessageRetentionEstimatePath(team.workspaceId, keep),
              ),
              400,
              InvalidWorkspaceRequest,
            );
          }
          yield* expectJson(
            yield* get(
              team,
              team.ada,
              `${workspaceMessageRetentionPath(team.workspaceId)}/estimate?keep=7d&keep=30d`,
            ),
            400,
            InvalidWorkspaceRequest,
          );
        }),
      ),
    timeout,
  );
});

describe("a channel's Keep messages", () => {
  it.live(
    "is set by owners and admins, follows the workspace with null, and is refused for a conversation",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const path = channelMessageRetentionPath(team.workspaceId, generalId);
          toldSince(team);
          const own = yield* expectJson(
            yield* put(team, team.ada, path, { keep: "7d" }),
            200,
            Channel,
          );
          assert.deepStrictEqual(own.messageRetention, { own: "7d", keep: "7d" });
          assert.deepStrictEqual(
            toldSince(team).map((command) => command.kind),
            ["ChannelsChanged"],
          );
          yield* expectJson(
            yield* put(team, team.ada, workspaceMessageRetentionPath(team.workspaceId), {
              keep: "1y",
            }),
            200,
            Workspace,
          );
          const following = yield* expectJson(
            yield* put(team, team.grace, path, { keep: null }),
            200,
            Channel,
          );
          assert.deepStrictEqual(following.messageRetention, { own: null, keep: "1y" });
          const list = yield* expectJson(
            yield* get(team, team.linus, workspaceChannelsPath(team.workspaceId)),
            200,
            ChannelList,
          );
          assert.deepStrictEqual(list.channels[0]?.messageRetention, { own: null, keep: "1y" });

          yield* expectJson(
            yield* put(team, team.linus, path, { keep: "7d" }),
            403,
            WorkspaceActionNotAllowed,
          );
          yield* expectJson(
            yield* put(
              team,
              team.ada,
              channelMessageRetentionPath(team.workspaceId, crypto.randomUUID()),
              { keep: "7d" },
            ),
            404,
            ChannelNotFound,
          );
          const opened = yield* expectJson(
            yield* team.fetch(
              conversationsPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, { userIds: [team.linus.user.id] }),
            ),
            200,
            OpenedConversation,
          );
          yield* expectJson(
            yield* put(
              team,
              team.ada,
              channelMessageRetentionPath(team.workspaceId, opened.conversation.id),
              { keep: "7d" },
            ),
            403,
            WorkspaceActionNotAllowed,
          );
          yield* expectJson(
            yield* get(
              team,
              team.ada,
              channelMessageRetentionEstimatePath(team.workspaceId, opened.conversation.id, "7d"),
            ),
            403,
            WorkspaceActionNotAllowed,
          );
        }),
      ),
    timeout,
  );
});

describe("the sweep", () => {
  it.live(
    "deletes old messages with their files' bytes and tells the room once per batch, quietly",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const fileId = yield* upload(team, team.linus, generalId, new Uint8Array(64));
          const old = yield* send(team, team.linus, generalId, "old", [fileId]);
          const older = yield* send(team, team.linus, generalId, "older");
          const kept = yield* send(team, team.linus, generalId, "kept");
          yield* onDatabase(
            team.database,
            ageMessagesForTests({ messageIds: [old.message.id, older.message.id], days: 10 }),
          );
          assert.isAbove(team.memoryFiles.objects.size, 0);

          // Nothing goes while the workspace keeps everything.
          toldSince(team);
          assert.strictEqual((yield* sweep(team)).deleted, 0);
          assert.deepStrictEqual(toldSince(team), []);

          yield* expectJson(
            yield* put(team, team.ada, workspaceMessageRetentionPath(team.workspaceId), {
              keep: "7d",
            }),
            200,
            Workspace,
          );
          toldSince(team);
          const counts = yield* sweep(team);
          assert.strictEqual(counts.deleted, 2);
          assert.strictEqual(counts.batches, 1);
          // A sent file's row stays a minute after its start (the start rate
          // counts rows): the files sweep forgets it later.
          assert.strictEqual(counts.filesForgotten, 0);
          assert.isFalse(counts.workLeft);
          assert.isFalse(counts.failed);
          const told = toldSince(team);
          assert.lengthOf(told, 1);
          const notice = told[0];
          assert.strictEqual(notice?.kind, "MessagesChanged");
          if (notice?.kind === "MessagesChanged") {
            assert.strictEqual(notice.channelId, generalId);
            assert.isNull(notice.mentioned);
            assert.isNull(notice.reacted);
            assert.isTrue(notice.countsChanged);
            assert.strictEqual(notice.deletedSequence, older.message.sequence);
            assert.isFalse(notice.mentionsRemoved);
          }
          // The bytes are gone, the row marked removing; the kept message stays.
          assert.strictEqual(team.memoryFiles.objects.size, 0);
          assert.strictEqual(
            (yield* onDatabase(team.database, messageFileStatusesForTests([fileId]))).get(fileId),
            "removing",
          );
          const page = yield* get(
            team,
            team.linus,
            channelMessagesPath(team.workspaceId, generalId),
          );
          const body = yield* expectJson(page, 200, MessagePage);
          assert.deepStrictEqual(
            body.messages.map((message) => message.id),
            [kept.message.id],
          );
          // The next run finds nothing.
          assert.strictEqual((yield* sweep(team)).deleted, 0);
          assert.deepStrictEqual(toldSince(team), []);
        }),
      ),
    timeout,
  );

  it.live(
    "takes a batch only while the run's shared budget holds its notice, and the next run goes on",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          yield* oldGeneral(team, retentionBatchSize + 5);
          // What the files sweep left the run: one call.
          const first = yield* sweepWithin(team, makeSweepBudget(1));
          assert.strictEqual(first.deleted, retentionBatchSize);
          assert.strictEqual(first.batches, 1);
          assert.isTrue(first.workLeft);
          assert.lengthOf(toldSince(team), 1);
          // Nothing left of the budget: nothing deleted untold.
          const none = yield* sweepWithin(team, makeSweepBudget(0));
          assert.strictEqual(none.deleted, 0);
          assert.isTrue(none.workLeft);
          assert.deepStrictEqual(toldSince(team), []);
          const next = yield* sweep(team);
          assert.strictEqual(next.deleted, 5);
          assert.isFalse(next.workLeft);
          assert.lengthOf(toldSince(team), 1);
        }),
      ),
    timeout,
  );

  it.live(
    "goes on through the hour when a notice fails, and logs a fixed sentence",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          yield* oldGeneral(team, retentionBatchSize + 5);
          const lines: Array<string> = [];
          const collect = Logger.make((options) => {
            lines.push(JSON.stringify(Logger.formatStructured.log(options)));
          });
          const failingRooms = {
            ...team.rooms,
            tell: () => Effect.die(new Error("The room is down.")),
          } satisfies Rooms["Service"];
          const counts = yield* makeRetentionSweep(team.database, {
            onlyWorkspaceIds: [team.workspaceId],
          })(team.memoryFiles.store, team.messageFiles).pipe(
            Effect.provideService(Rooms, failingRooms),
            Effect.provide(Logger.layer([collect])),
          );
          assert.strictEqual(counts.deleted, retentionBatchSize + 5);
          assert.strictEqual(counts.batches, 2);
          assert.strictEqual(counts.noticesFailed, 2);
          assert.isFalse(counts.failed);
          assert.isFalse(counts.workLeft);
          assert.strictEqual(
            lines.filter((line) =>
              line.includes(
                "Telling a room about expired messages failed; its apps catch up at their next check.",
              ),
            ).length,
            2,
          );
          // Never an id in the logs.
          assert.isFalse(lines.some((line) => line.includes(team.workspaceId)));
        }),
      ),
    timeout,
  );
});
