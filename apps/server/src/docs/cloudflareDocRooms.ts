import * as Cloudflare from "@alchemy.run/cloudflare";
import { RuntimeContext } from "alchemy";
import { Effect } from "effect";
import { DocRooms } from "../DocRooms.ts";
import type DocRoom from "./DocRoom.ts";

/**
 * Alchemy types the room's methods and `waitUntil` as needing its
 * `RuntimeContext`, which only a running Worker has; the Worker's bridge
 * provides the real one to every request (see `live/cloudflareRooms.ts`).
 */
const inWorker = Effect.provide(RuntimeContext.phantom);

/**
 * The `DocRooms` service over the doc rooms' Durable Object namespace: one
 * room per doc, named by the doc's id (a uuid, unique across workspaces;
 * the room still refuses a connection for another workspace's doc).
 * `Server.ts` builds it from `yield* DocRoom`. Background work goes to the
 * request's `waitUntil`; a delete that cannot reach its room goes to
 * `retryDocDeleted` (see `DocRooms.make`).
 */
export const docRoomsFromNamespace = (
  rooms: Cloudflare.DurableObject<DocRoom>,
  retryDocDeleted?: (docId: string) => Effect.Effect<void>,
) =>
  DocRooms.make(
    {
      forward: (docId, request) => rooms.getByName(docId).fetch(request),
      check: (docId, input) => rooms.getByName(docId).check(input).pipe(inWorker),
      accessChanged: (docId, changes) =>
        rooms.getByName(docId).accessChanged(changes).pipe(inWorker),
      formatVersionChanged: (change) =>
        rooms.getByName(change.docId).formatVersionChanged(change).pipe(inWorker),
      addCommentMark: (input) => rooms.getByName(input.docId).addCommentMark(input).pipe(inWorker),
      seedSnapshot: (input) => rooms.getByName(input.docId).seedSnapshot(input).pipe(inWorker),
      applyAgentCall: (input) =>
        rooms.getByName(input.doc.docId).applyAgentCall(input).pipe(inWorker),
      agentCallsDone: (docId, callIds) =>
        rooms.getByName(docId).agentCallsDone(callIds).pipe(inWorker),
      agentCallState: (docId, callId, userId) =>
        rooms.getByName(docId).agentCallState(callId, userId).pipe(inWorker),
      undoAgentRun: (input) => rooms.getByName(input.doc.docId).undoAgentRun(input).pipe(inWorker),
      agentWorkSettled: (docId, work) =>
        rooms.getByName(docId).agentWorkSettled(work).pipe(inWorker),
      docDeleted: (docId) => rooms.getByName(docId).docDeleted().pipe(inWorker),
      readSnapshot: (docId) => rooms.getByName(docId).readSnapshot().pipe(inWorker),
      inBackground: (effect) => Cloudflare.waitUntil(effect).pipe(inWorker),
    },
    retryDocDeleted,
  );
