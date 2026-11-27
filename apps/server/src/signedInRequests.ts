import { Effect } from "effect";
import { Auth } from "./Auth.ts";
import { Channels } from "./Channels.ts";
import { Workspaces } from "./Workspaces.ts";

/**
 * The checks every channel and message route starts with, in their order.
 * They live here, not in a route file, so `channelRoutes.ts` and
 * `messageRoutes.ts` share them without importing each other.
 */

/** Sign-in, then membership of the workspace the path names. */
export const signedInMember = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const user = yield* (yield* Auth).currentUser;
    return yield* (yield* Workspaces).memberOf(user, rawWorkspaceId);
  });

/** Sign-in, membership, then the channel check for the channel the path names. */
export const signedInAccess = (rawWorkspaceId: string, rawChannelId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    return yield* (yield* Channels).accessTo(member, rawChannelId);
  });
