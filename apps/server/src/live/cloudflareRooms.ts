import * as Cloudflare from "@alchemy.run/cloudflare";
import { RuntimeContext } from "alchemy";
import { Cause, Effect, Predicate } from "effect";
import { Rooms } from "../Rooms.ts";
import type Room from "./Room.ts";

/**
 * Alchemy types the room's methods and `waitUntil` as needing its
 * `RuntimeContext`, which only a running Worker has; the Worker's bridge
 * provides the real one to every request. `RuntimeContext.phantom` provides
 * nothing and satisfies the type, as in `betterAuth.ts`.
 */
const inWorker = Effect.provide(RuntimeContext.phantom);

/**
 * Whether a call to the room's `method` failed because the room runs code
 * from before that method existed: during a deploy, Cloudflare keeps a busy
 * room on its old code for a few minutes. The stub turns any rejected call
 * into an `RpcCallError` naming the method; its cause then carries one of
 * two fixed sentences: Alchemy's bridge, through which our rooms answer,
 * dies with `Method "<name>" not found on Durable Object`, and workerd
 * itself, for a class without that bridge, throws `The RPC receiver does
 * not implement the method "<name>"`. Anything else (a timeout, an
 * overloaded room, a reset) is not this case. Matched by tag, not by
 * class, so two copies of Alchemy's module cannot make it miss.
 */
export const isMissingRoomMethod =
  (method: string) =>
  (error: unknown): boolean => {
    if (
      !Predicate.isTagged(error, "RpcCallError") ||
      !Predicate.hasProperty(error, "method") ||
      !Predicate.hasProperty(error, "cause") ||
      error.method !== method ||
      !(error.cause instanceof Error)
    ) {
      return false;
    }
    const cause = error.cause;
    return (
      cause.message === `Method "${method}" not found on Durable Object` ||
      cause.message.startsWith(`The RPC receiver does not implement the method "${method}"`)
    );
  };

/**
 * The `Rooms` service over the rooms' Durable Object namespace: one room per
 * workspace, named by the workspace id. `Server.ts` builds it from
 * `yield* Room`.
 *
 * Background work goes to the request's `waitUntil`, so the Worker answers
 * at once and is not cut off before the room has been told.
 *
 * A room still on code from before `admitReaction`, `admitSlackDownload`
 * or `admitSlackReads` (a deploy in progress) admits the reaction, the
 * download or the ask: that one failure, told apart by
 * {@link isMissingRoomMethod}, lets them through uncounted for those
 * few minutes; every other failure refuses them (`Rooms.admitReaction`,
 * `Rooms.admitSlackDownload`, `Rooms.admitSlackReads`).
 */
export const roomsFromNamespace = (rooms: Cloudflare.DurableObject<Room>) =>
  Rooms.make({
    forward: (workspaceId, request) => rooms.getByName(workspaceId).fetch(request),
    check: (workspaceId, input) => rooms.getByName(workspaceId).check(input).pipe(inWorker),
    tell: (workspaceId, command) => rooms.getByName(workspaceId).tell(command).pipe(inWorker),
    online: (workspaceId) => rooms.getByName(workspaceId).onlineUsers().pipe(inWorker),
    admitReaction: (workspaceId, userId) =>
      rooms
        .getByName(workspaceId)
        .admitReaction(userId)
        .pipe(
          inWorker,
          // The stub's type says it never fails; it fails with `RpcCallError`.
          Effect.catchCauseIf(
            (cause) => isMissingRoomMethod("admitReaction")(Cause.squash(cause)),
            () =>
              Effect.logWarning("A room cannot count reactions yet: it runs older code.").pipe(
                Effect.as(true),
              ),
          ),
        ),
    // A room on code from before the limit fails here, and `Rooms` refuses
    // the read: a preview is a nicety.
    admitLinkPreview: (workspaceId, userId, kind) =>
      rooms.getByName(workspaceId).admitLinkPreview(userId, kind).pipe(inWorker),
    admitSlackDownload: (workspaceId, lease) =>
      rooms
        .getByName(workspaceId)
        .admitSlackDownload(lease)
        .pipe(
          inWorker,
          Effect.catchCauseIf(
            (cause) => isMissingRoomMethod("admitSlackDownload")(Cause.squash(cause)),
            () =>
              Effect.logWarning(
                "A room cannot count Slack file downloads yet: it runs older code.",
              ).pipe(Effect.as(true)),
          ),
        ),
    admitSlackReads: (workspaceId, userId) =>
      rooms
        .getByName(workspaceId)
        .admitSlackReads(userId)
        .pipe(
          inWorker,
          Effect.catchCauseIf(
            (cause) => isMissingRoomMethod("admitSlackReads")(Cause.squash(cause)),
            () =>
              Effect.logWarning(
                "A room cannot count asks of reads from Slack yet: it runs older code.",
              ).pipe(Effect.as(true)),
          ),
        ),
    // A room on older code has no lease to end: its failure is logged by `Rooms`.
    releaseSlackDownload: (workspaceId, lease) =>
      rooms.getByName(workspaceId).releaseSlackDownload(lease).pipe(inWorker),
    inBackground: (effect) => Cloudflare.waitUntil(effect).pipe(inWorker),
  });
