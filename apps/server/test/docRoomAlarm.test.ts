import type * as Cloudflare from "@alchemy.run/cloudflare";
import { assert, describe, it } from "@effect/vitest";
import { workbookToYjsUpdate } from "@zeke/doc-format/workbookEditing";
import {
  Doc,
  DocLiveChecked,
  docLiveCheckPath,
  docLiveSocketPath,
  spaceDocsPath,
} from "@zeke/shared";
import {
  decodeDocSyncFrame,
  type DocSyncFrame,
  encodeDocSyncFrame,
} from "@zeke/shared/docSyncProtocol";
import { studioSheetsSchemaVersion } from "@zeke/shared/studioSheets";
import { RuntimeContext } from "alchemy";
import { Effect } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as TestClock from "effect/testing/TestClock";
import * as Y from "yjs";
import { makeDocRoom } from "../src/docs/DocRoom.ts";
import type { DocProjectionJob } from "../src/docs/docProjectionJobs.ts";
import {
  docConnectionHeader,
  type DocRoomConnectRequest,
  encodeDocConnectRequest,
} from "../src/docs/docRoomProtocol.ts";
import { DocRooms } from "../src/DocRooms.ts";
import type { RoomCommand } from "../src/live/roomProtocol.ts";
import { makeSql } from "./testDocRoomSql.ts";
import { fakeRoomStatus } from "./testRooms.ts";
import { makeTestHandler } from "./testBetterAuth.ts";
import { bearer, expectJson, jsonHeaders, timeout, withTeam } from "./testRoutes.ts";
import { createSpace, withAllKinds } from "./testSpaceRoutes.ts";

/**
 * End-to-end tests of the real `DocRoom` Durable Object shell (`DocRoom.ts`)
 * over a workerd-strict fake `DurableObjectState` whose `storage.setAlarm`
 * throws `TypeError: setAlarm() cannot be called with an alarm time <= 0`
 * just as Cloudflare's runtime does.
 */

interface FakeWebSocketRecord {
  readonly ws: Cloudflare.WebSocket;
  readonly sent: Array<Uint8Array | string>;
  closedWith: { readonly code: number; readonly reason: string } | undefined;
}

const toAlarmMillis = (scheduledTime: number | Date) =>
  scheduledTime instanceof Date ? scheduledTime.getTime() : scheduledTime;

const toArrayBuffer = (bytes: Uint8Array): ArrayBuffer => {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy.buffer;
};

const toSqlBinding = (value: unknown): string | number | null | Uint8Array => {
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    value instanceof Uint8Array
  ) {
    return value;
  }
  throw new TypeError(`Unsupported SQL binding: ${typeof value}`);
};

const makeFakeWebSocket = (): FakeWebSocketRecord => {
  let attachment: unknown = null;
  const sent: Array<Uint8Array | string> = [];
  let closedWith: { readonly code: number; readonly reason: string } | undefined;
  const rawWs = {
    send: (data: Uint8Array | string) => {
      sent.push(data instanceof Uint8Array ? new Uint8Array(data) : data);
    },
    close: (code = 1000, reason = "") => {
      closedWith = { code, reason };
    },
    serializeAttachment: (value: unknown) => {
      attachment = structuredClone(value);
    },
    deserializeAttachment: () => (attachment === null ? null : structuredClone(attachment)),
  };
  const cfWs = {
    ws: rawWs,
    send: (data: Uint8Array | string) => Effect.sync(() => rawWs.send(data)),
    close: (code?: number, reason?: string) => Effect.sync(() => rawWs.close(code, reason)),
    serializeAttachment: (value: unknown) => rawWs.serializeAttachment(value),
    deserializeAttachment: () => rawWs.deserializeAttachment(),
  };
  return {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- minimal fake of Cloudflare.WebSocket for room shell tests
    ws: cfWs as unknown as Cloudflare.WebSocket,
    sent,
    get closedWith() {
      return closedWith;
    },
    set closedWith(next) {
      closedWith = next;
    },
  };
};

/** One in-memory `DocRoom` backed by real `node:sqlite` and a strict workerd alarm check. */
const makeStrictDocRoom = (
  options: {
    readonly sql?: ReturnType<typeof makeSql>["sql"];
    readonly failProjection?: { current: boolean };
  } = {},
) =>
  Effect.gen(function* () {
    const sql = options.sql ?? makeSql().sql;
    let alarmAt: number | null = null;
    const setAlarmCalls: Array<number> = [];
    const deleteAlarmCalls: Array<number> = [];
    const accepted: Array<FakeWebSocketRecord> = [];
    const projectionJobs: Array<DocProjectionJob> = [];
    const spaceCounts: Array<{ readonly workspaceId: string; readonly command: RoomCommand }> = [];
    const backgroundWork: Array<Effect.Effect<void>> = [];

    const rawSql = {
      exec: (query: string, ...bindings: ReadonlyArray<unknown>) => {
        const rows = sql.exec(query, ...bindings.map(toSqlBinding));
        return { toArray: () => rows };
      },
    };

    const storage = {
      getAlarm: () => Effect.sync(() => alarmAt),
      setAlarm: (scheduledTime: number | Date) =>
        Effect.sync(() => {
          const ms = toAlarmMillis(scheduledTime);
          if (!Number.isFinite(ms) || ms <= 0) {
            throw new TypeError("setAlarm() cannot be called with an alarm time <= 0");
          }
          alarmAt = ms;
          setAlarmCalls.push(ms);
        }),
      deleteAlarm: () =>
        Effect.sync(() => {
          alarmAt = null;
          deleteAlarmCalls.push(Date.now());
        }),
      deleteAll: () =>
        Effect.sync(() => {
          alarmAt = null;
          sql.exec("delete from doc_updates");
          sql.exec("delete from doc_meta");
          sql.exec("delete from doc_projection");
        }),
    };

    const roomState = {
      storage,
      raw: {
        storage: {
          sql: rawSql,
          transactionSync: <T>(run: () => T) => sql.transaction(run),
        },
        getWebSocketAutoResponseTimestamp: () => null,
      },
      setWebSocketAutoResponse: () => Effect.void,
      getWebSockets: () =>
        Effect.sync(() =>
          accepted.filter((entry) => entry.closedWith === undefined).map((entry) => entry.ws),
        ),
      waitUntil: (effect: Effect.Effect<void, unknown, RuntimeContext>) =>
        Effect.sync(() => {
          backgroundWork.push(effect.pipe(Effect.provide(RuntimeContext.phantom), Effect.ignore));
        }),
    };

    const room = yield* makeDocRoom({
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- strict workerd-like DurableObjectState fake
      roomState: roomState as unknown as Cloudflare.DurableObjectState["Service"],
      sendProjection: (job) =>
        Effect.suspend(() => {
          if (options.failProjection?.current === true) {
            return Effect.fail("queue down");
          }
          projectionJobs.push(job);
          return Effect.void;
        }),
      tellWorkspaceRoom: (workspaceId, command) =>
        Effect.sync(() => {
          spaceCounts.push({ workspaceId, command });
        }),
      upgrade: () =>
        Effect.sync(() => {
          const created = makeFakeWebSocket();
          accepted.push(created);
          // Node's `Response` rejects status 101; `fakeRoomStatus` stands in for the upgrade response.
          return [
            HttpServerResponse.text("doc room", { status: fakeRoomStatus }),
            created.ws,
          ] as const;
        }),
      setAutoResponse: () => Effect.void,
    }).pipe(Effect.provide(RuntimeContext.phantom));

    const flushWaitUntil = Effect.gen(function* () {
      while (backgroundWork.length > 0) {
        const next = backgroundWork.shift();
        if (next !== undefined) {
          yield* next;
        }
      }
    });

    return {
      sql,
      room,
      accepted,
      projectionJobs,
      spaceCounts,
      setAlarmCalls,
      deleteAlarmCalls,
      alarmAt: () => alarmAt,
      flushWaitUntil,
    };
  });

type StrictDocRoom = Effect.Success<ReturnType<typeof makeStrictDocRoom>>;

/** A `DocRooms` service backed by real `DocRoom` instances, one per doc id. */
const makeRealDocRooms = () => {
  const rooms = new Map<string, StrictDocRoom>();
  const roomOf = (docId: string) =>
    Effect.gen(function* () {
      const existing = rooms.get(docId);
      if (existing !== undefined) {
        return existing;
      }
      const created = yield* makeStrictDocRoom();
      rooms.set(docId, created);
      return created;
    });

  const docRooms = DocRooms.make({
    forward: (docId, request) =>
      Effect.gen(function* () {
        const entry = yield* roomOf(docId);
        return yield* entry.room.fetch.pipe(
          Effect.provideService(HttpServerRequest.HttpServerRequest, request),
          Effect.provide(RuntimeContext.phantom),
        );
      }),
    check: (docId, input) =>
      Effect.gen(function* () {
        const entry = yield* roomOf(docId);
        yield* entry.room.check(input).pipe(Effect.provide(RuntimeContext.phantom));
      }),
    accessChanged: (docId, changes) =>
      Effect.gen(function* () {
        const entry = yield* roomOf(docId);
        yield* entry.room.accessChanged(changes).pipe(Effect.provide(RuntimeContext.phantom));
      }),
    docDeleted: (docId) =>
      Effect.gen(function* () {
        const entry = yield* roomOf(docId);
        yield* entry.room.docDeleted().pipe(Effect.provide(RuntimeContext.phantom));
      }),
    formatVersionChanged: (change) =>
      Effect.gen(function* () {
        const entry = yield* roomOf(change.docId);
        return yield* entry.room
          .formatVersionChanged(change)
          .pipe(Effect.provide(RuntimeContext.phantom));
      }),
    addCommentMark: (input) =>
      Effect.gen(function* () {
        const entry = yield* roomOf(input.docId);
        return yield* entry.room.addCommentMark(input).pipe(Effect.provide(RuntimeContext.phantom));
      }),
    seedSnapshot: (input) =>
      Effect.gen(function* () {
        const entry = yield* roomOf(input.docId);
        return yield* entry.room.seedSnapshot(input).pipe(Effect.provide(RuntimeContext.phantom));
      }),
    applyAgentCall: (input) =>
      Effect.gen(function* () {
        const entry = yield* roomOf(input.doc.docId);
        return yield* entry.room.applyAgentCall(input).pipe(Effect.provide(RuntimeContext.phantom));
      }),
    agentCallsDone: (docId, callIds) =>
      Effect.gen(function* () {
        const entry = yield* roomOf(docId);
        return yield* entry.room
          .agentCallsDone(callIds)
          .pipe(Effect.provide(RuntimeContext.phantom));
      }),
    agentCallState: (docId, callId, userId) =>
      Effect.gen(function* () {
        const entry = yield* roomOf(docId);
        return yield* entry.room
          .agentCallState(callId, userId)
          .pipe(Effect.provide(RuntimeContext.phantom));
      }),
    undoAgentRun: (input) =>
      Effect.gen(function* () {
        const entry = yield* roomOf(input.doc.docId);
        return yield* entry.room.undoAgentRun(input).pipe(Effect.provide(RuntimeContext.phantom));
      }),
    agentWorkSettled: (docId, work) =>
      Effect.gen(function* () {
        const entry = yield* roomOf(docId);
        yield* entry.room.agentWorkSettled(work).pipe(Effect.provide(RuntimeContext.phantom));
      }),
    readSnapshot: (docId) =>
      Effect.gen(function* () {
        const entry = yield* roomOf(docId);
        return yield* entry.room.readSnapshot().pipe(Effect.provide(RuntimeContext.phantom));
      }),
    inBackground: (effect) => effect,
  });

  return { docRooms, rooms };
};

/** Decodes every binary frame the room sent on `socket`. */
const decodedFrames = (socket: FakeWebSocketRecord): Array<DocSyncFrame> =>
  socket.sent.flatMap((frame) => {
    if (typeof frame === "string") {
      return [];
    }
    const decoded = decodeDocSyncFrame(frame);
    return decoded === null ? [] : [decoded];
  });

/** The exact seeded workbook payload "New sheet" sends when creating a Space sheet. */
const newSheetSeedBase64 = () =>
  Buffer.from(
    workbookToYjsUpdate({
      schemaVersion: studioSheetsSchemaVersion,
      sheets: [{ sheetId: "sheet-1", name: "Sheet1", index: 0, cells: {} }],
      charts: [],
    }),
  ).toString("base64");

describe("DocRoom alarm scheduling against workerd's setAlarm(> 0) rule", () => {
  it.live(
    "opens, checks, and syncs a newly seeded Space sheet through the real routes and room shell",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const realDocRooms = makeRealDocRooms();
          const handler = makeTestHandler(team.auth, {
            workspaces: team.workspaces,
            members: team.members,
            invites: team.invites,
            channels: team.channels,
            conversations: team.conversations,
            docs: team.docs,
            spaces: team.spaces,
            docMedia: team.docMedia,
            docRooms: realDocRooms.docRooms,
            messages: team.messages,
            messageFiles: team.messageFiles,
            fileStore: team.fileStore,
            customEmoji: team.customEmoji,
            notificationSettings: team.notificationSettings,
            pushDevices: team.pushDevices,
            push: team.push,
            inbox: team.inbox,
            search: team.search,
            routingNotes: team.routingNotes,
            rooms: team.rooms,
          });
          const fetch = (path: string, init?: RequestInit) =>
            Effect.promise(() => handler(path, init));

          const space = yield* createSpace(team, team.linus, "Finance");

          // Create a sheet in the Space with the exact seeded request "New sheet" uses.
          const sheetResponse = yield* fetch(spaceDocsPath(team.workspaceId, space.id), {
            method: "POST",
            headers: jsonHeaders(team.linus.token),
            body: JSON.stringify({
              title: "Untitled sheet",
              kind: "sheets",
              seed: { snapshot: newSheetSeedBase64() },
            }),
          });
          const sheet = yield* expectJson(sheetResponse, 200, Doc);
          assert.strictEqual(sheet.kind, "sheets");
          assert.strictEqual(sheet.spaceId, space.id);

          // Connect to the sheet's live room.
          const upgrade = yield* fetch(
            withAllKinds(docLiveSocketPath(team.workspaceId, sheet.id)),
            { headers: { ...bearer(team.linus.token), upgrade: "websocket" } },
          );
          assert.strictEqual(upgrade.status, fakeRoomStatus);

          // Call the check route while connected.
          const checked = yield* expectJson(
            yield* fetch(withAllKinds(docLiveCheckPath(team.workspaceId, sheet.id)), {
              method: "POST",
              headers: jsonHeaders(team.linus.token),
            }),
            200,
            DocLiveChecked,
          );
          assert.strictEqual(checked.role, "edit");

          // Exchange the first sync frames and verify the seeded Sheet1 arrives.
          const roomEntry = realDocRooms.rooms.get(sheet.id);
          assert.isDefined(roomEntry);
          if (roomEntry === undefined) return;
          const [socket] = roomEntry.accepted;
          assert.isDefined(socket);
          if (socket === undefined) return;

          const emptyClientDoc = new Y.Doc();
          const step1 = encodeDocSyncFrame({
            kind: "SyncStep1",
            stateVector: Y.encodeStateVector(emptyClientDoc),
          });
          yield* roomEntry.room
            .webSocketMessage(socket.ws, toArrayBuffer(step1))
            .pipe(Effect.provide(RuntimeContext.phantom));

          const frames = decodedFrames(socket);
          assert.include(
            frames.map((frame) => frame.kind),
            "Hello",
          );
          const step2 = frames.find(
            (frame): frame is Extract<DocSyncFrame, { kind: "SyncStep2" }> =>
              frame.kind === "SyncStep2",
          );
          assert.isDefined(step2);
          if (step2 !== undefined) {
            Y.applyUpdate(emptyClientDoc, step2.update);
            assert.isAbove(step2.update.byteLength, 2);
          }

          // Background head-count report runs and tells the workspace room count 1.
          yield* roomEntry.flushWaitUntil;
          assert.deepInclude(roomEntry.spaceCounts, {
            workspaceId: team.workspaceId,
            command: {
              kind: "SpaceDocPresence",
              docId: sheet.id,
              spaceId: space.id,
              previousSpaceId: null,
              count: 1,
            },
          });
          assert.isTrue(roomEntry.setAlarmCalls.every((at) => at > 0));
          assert.isNotNull(roomEntry.alarmAt());

          // Alarm firing settles cleanly and re-arms to a future deadline.
          yield* roomEntry.room.alarm().pipe(Effect.provide(RuntimeContext.phantom));
          assert.isAbove(roomEntry.alarmAt() ?? 0, Date.now() - 1);
        }),
      ),
    timeout,
  );

  it.live(
    "opens, checks, and syncs a newly created empty Space prose doc through the real routes and room shell",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const realDocRooms = makeRealDocRooms();
          const handler = makeTestHandler(team.auth, {
            workspaces: team.workspaces,
            members: team.members,
            invites: team.invites,
            channels: team.channels,
            conversations: team.conversations,
            docs: team.docs,
            spaces: team.spaces,
            docMedia: team.docMedia,
            docRooms: realDocRooms.docRooms,
            messages: team.messages,
            messageFiles: team.messageFiles,
            fileStore: team.fileStore,
            customEmoji: team.customEmoji,
            notificationSettings: team.notificationSettings,
            pushDevices: team.pushDevices,
            push: team.push,
            inbox: team.inbox,
            search: team.search,
            routingNotes: team.routingNotes,
            rooms: team.rooms,
          });
          const fetch = (path: string, init?: RequestInit) =>
            Effect.promise(() => handler(path, init));

          const space = yield* createSpace(team, team.linus, "Notes");

          // Create an empty prose doc in the Space.
          const proseResponse = yield* fetch(spaceDocsPath(team.workspaceId, space.id), {
            method: "POST",
            headers: jsonHeaders(team.linus.token),
            body: JSON.stringify({ title: "Untitled doc", kind: "doc" }),
          });
          const prose = yield* expectJson(proseResponse, 200, Doc);
          assert.strictEqual(prose.kind, "doc");
          assert.strictEqual(prose.spaceId, space.id);

          // Connect to the prose doc's live room.
          const upgrade = yield* fetch(
            withAllKinds(docLiveSocketPath(team.workspaceId, prose.id)),
            { headers: { ...bearer(team.linus.token), upgrade: "websocket" } },
          );
          assert.strictEqual(upgrade.status, fakeRoomStatus);

          // Call the check route while connected.
          const checked = yield* expectJson(
            yield* fetch(withAllKinds(docLiveCheckPath(team.workspaceId, prose.id)), {
              method: "POST",
              headers: jsonHeaders(team.linus.token),
            }),
            200,
            DocLiveChecked,
          );
          assert.strictEqual(checked.role, "edit");

          const roomEntry = realDocRooms.rooms.get(prose.id);
          assert.isDefined(roomEntry);
          if (roomEntry === undefined) return;
          const [socket] = roomEntry.accepted;
          assert.isDefined(socket);
          if (socket === undefined) return;

          // Exchange first sync frames and send one edit.
          const clientDoc = new Y.Doc();
          const step1 = encodeDocSyncFrame({
            kind: "SyncStep1",
            stateVector: Y.encodeStateVector(clientDoc),
          });
          yield* roomEntry.room
            .webSocketMessage(socket.ws, toArrayBuffer(step1))
            .pipe(Effect.provide(RuntimeContext.phantom));

          const before = Y.encodeStateVector(clientDoc);
          clientDoc.getText("body").insert(0, "Hello Space");
          const updateFrame = encodeDocSyncFrame({
            kind: "Update",
            clientSeq: 1,
            update: Y.encodeStateAsUpdate(clientDoc, before),
          });
          yield* roomEntry.room
            .webSocketMessage(socket.ws, toArrayBuffer(updateFrame))
            .pipe(Effect.provide(RuntimeContext.phantom));

          const frames = decodedFrames(socket);
          assert.deepInclude(frames, { kind: "Ack", clientSeq: 1 });

          yield* roomEntry.flushWaitUntil;
          assert.deepInclude(roomEntry.spaceCounts, {
            workspaceId: team.workspaceId,
            command: {
              kind: "SpaceDocPresence",
              docId: prose.id,
              spaceId: space.id,
              previousSpaceId: null,
              count: 1,
            },
          });
          assert.isTrue(roomEntry.setAlarmCalls.every((at) => at > 0));

          // Further keystrokes do not write to alarm storage when the new deadline is later.
          yield* roomEntry.room.alarm().pipe(Effect.provide(RuntimeContext.phantom));
          const callsAfterAlarm = roomEntry.setAlarmCalls.length;
          const beforeSecond = Y.encodeStateVector(clientDoc);
          clientDoc.getText("body").insert(clientDoc.getText("body").length, "!");
          const secondUpdate = encodeDocSyncFrame({
            kind: "Update",
            clientSeq: 2,
            update: Y.encodeStateAsUpdate(clientDoc, beforeSecond),
          });
          yield* roomEntry.room
            .webSocketMessage(socket.ws, toArrayBuffer(secondUpdate))
            .pipe(Effect.provide(RuntimeContext.phantom));
          assert.strictEqual(roomEntry.setAlarmCalls.length, callsAfterAlarm);
        }),
      ),
    timeout,
  );

  it.effect(
    "clamps already-due deadlines (including 0) to now, moves future alarms earlier, and avoids redundant writes",
    () =>
      Effect.gen(function* () {
        const now = 1_800_000_000_000;
        yield* TestClock.setTime(now);
        const entry = yield* makeStrictDocRoom();

        const connect = (input: Partial<DocRoomConnectRequest> = {}) => {
          const payload: DocRoomConnectRequest = {
            workspaceId: "11111111-1111-4111-8111-111111111111",
            docId: "22222222-2222-4222-8222-222222222222",
            userId: "user-1",
            userName: "Ada",
            sessionId: "session-1",
            sessionExpiresAt: now + 24 * 60 * 60_000,
            role: "edit",
            formatVersion: 1,
            readAtMicros: now * 1000,
            spaceId: null,
            kind: "doc",
            ...input,
          };
          const req = HttpServerRequest.fromWeb(
            new Request("http://doc-room.local/live", {
              headers: {
                upgrade: "websocket",
                [docConnectionHeader]: encodeDocConnectRequest(payload),
              },
            }),
          );
          return entry.room.fetch.pipe(
            Effect.provideService(HttpServerRequest.HttpServerRequest, req),
            Effect.provide(RuntimeContext.phantom),
          );
        };

        // Open as a private doc: armed for the future check/heartbeat deadline.
        const opened = yield* connect({ spaceId: null });
        assert.strictEqual(opened.status, fakeRoomStatus);
        const futureAlarm = entry.alarmAt();
        assert.isNotNull(futureAlarm);
        assert.isAbove(futureAlarm ?? 0, now);

        // Moving into a Space makes spaceCount.dueAt() return 0: alarm moves earlier to `now`, never 0.
        yield* TestClock.setTime(now + 100);
        yield* entry.room
          .accessChanged({
            readAtMicros: (now + 100) * 1000,
            roles: [],
            spaceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          })
          .pipe(Effect.provide(RuntimeContext.phantom));
        assert.strictEqual(entry.alarmAt(), now + 100);
        const writesAfterMove = entry.setAlarmCalls.length;

        // A follow-up check before waitUntil runs still sees spaceCount.dueAt() === 0;
        // comparing the clamped target against armedAt avoids rewriting the alarm.
        yield* TestClock.setTime(now + 105);
        yield* entry.room
          .check({
            userId: "user-1",
            sessionId: "session-1",
            sessionExpiresAt: now + 24 * 60 * 60_000,
            role: "edit",
            readAtMicros: (now + 105) * 1000,
            formatVersion: 1,
            spaceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          })
          .pipe(Effect.provide(RuntimeContext.phantom));
        assert.strictEqual(entry.setAlarmCalls.length, writesAfterMove);
        assert.isTrue(entry.setAlarmCalls.every((at) => at > 0));

        // Flushing waitUntil reports count 1; firing the alarm re-arms to the future deadline.
        yield* entry.flushWaitUntil;
        assert.strictEqual(entry.spaceCounts.length, 1);
        yield* entry.room.alarm().pipe(Effect.provide(RuntimeContext.phantom));
        assert.isAbove(entry.alarmAt() ?? 0, now + 105);
      }),
  );

  it.effect(
    "never passes 0 to setAlarm when a stale connect leaves an uncovered seeded projection due at 0",
    () =>
      Effect.gen(function* () {
        const now = 1_800_000_000_000;
        yield* TestClock.setTime(now);
        const failProjection = { current: true };
        const first = yield* makeStrictDocRoom({ failProjection });
        const seedUpdate = workbookToYjsUpdate({
          schemaVersion: studioSheetsSchemaVersion,
          sheets: [{ sheetId: "sheet-1", name: "Sheet1", index: 0, cells: {} }],
          charts: [],
        });

        // Seed while projection queue is down so edits=1, enqueued=0 remains in SQLite.
        const seeded = yield* first.room
          .seedSnapshot({
            workspaceId: "11111111-1111-4111-8111-111111111111",
            docId: "22222222-2222-4222-8222-222222222222",
            formatVersion: 1,
            update: seedUpdate,
            kind: "sheets",
          })
          .pipe(Effect.provide(RuntimeContext.phantom));
        assert.isTrue(seeded);

        // Cold wake over the same SQLite (retryAt resets to 0). Record a newer role read
        // while the projection queue is still failing, then mark the queue healthy.
        const woke = yield* makeStrictDocRoom({ sql: first.sql, failProjection });
        yield* woke.room
          .accessChanged({
            readAtMicros: (now + 500) * 1000,
            roles: [{ userId: "user-1", role: "edit" }],
            spaceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          })
          .pipe(Effect.provide(RuntimeContext.phantom));
        // Now test a cold room whose projection has never been retried (retryAt === 0),
        // opened at TestClock epoch 0 so both `next === 0` and `now === 0` clamp to `>= 1`.
        const reopened = yield* makeStrictDocRoom({
          sql: first.sql,
          failProjection: { current: false },
        });
        yield* TestClock.setTime(0);
        const req = HttpServerRequest.fromWeb(
          new Request("http://doc-room.local/live", {
            headers: {
              upgrade: "websocket",
              [docConnectionHeader]: encodeDocConnectRequest({
                workspaceId: "11111111-1111-4111-8111-111111111111",
                docId: "22222222-2222-4222-8222-222222222222",
                userId: "user-1",
                userName: "Ada",
                sessionId: "session-1",
                sessionExpiresAt: 60_000,
                role: "edit",
                formatVersion: 1,
                readAtMicros: 100,
                spaceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
                kind: "sheets",
              }),
            },
          }),
        );
        const answer = yield* reopened.room.fetch.pipe(
          Effect.provideService(HttpServerRequest.HttpServerRequest, req),
          Effect.provide(RuntimeContext.phantom),
        );
        assert.strictEqual(answer.status, fakeRoomStatus);
        assert.strictEqual(reopened.alarmAt(), 1);
        assert.isTrue(reopened.setAlarmCalls.every((at) => at > 0));
      }),
  );
});
