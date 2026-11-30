import * as Cloudflare from "@alchemy.run/cloudflare";
import { RuntimeContext } from "alchemy";
import { Effect } from "effect";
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
 * The `Rooms` service over the rooms' Durable Object namespace: one room per
 * workspace, named by the workspace id. `Server.ts` builds it from
 * `yield* Room`.
 *
 * Background work goes to the request's `waitUntil`, so the Worker answers
 * at once and is not cut off before the room has been told.
 */
export const roomsFromNamespace = (rooms: Cloudflare.DurableObject<Room>) =>
  Rooms.make({
    forward: (workspaceId, request) => rooms.getByName(workspaceId).fetch(request),
    check: (workspaceId, input) => rooms.getByName(workspaceId).check(input).pipe(inWorker),
    tell: (workspaceId, command) => rooms.getByName(workspaceId).tell(command).pipe(inWorker),
    online: (workspaceId) => rooms.getByName(workspaceId).onlineUsers().pipe(inWorker),
    admitReaction: (workspaceId, userId) =>
      rooms.getByName(workspaceId).admitReaction(userId).pipe(inWorker),
    inBackground: (effect) => Cloudflare.waitUntil(effect).pipe(inWorker),
  });
