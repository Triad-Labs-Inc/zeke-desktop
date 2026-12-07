import { Effect } from "effect";
import type { ChannelKey } from "../channelKey.ts";
import type { Channels } from "./Channels.ts";

/** How {@link showChannelOnScreen} went. */
export type ShownChannel = "shown" | "stale" | "not-shown";

/**
 * Shows channel `key` for a pick from a list beside it (the Threads view,
 * the Inbox): selected when it is the person's own, else viewed, as Browse
 * does for a public channel the person only reads. `isLatest` is checked
 * between the steps: once another pick or another workspace came, it stops
 * (`stale`) before its next step, so only the latest pick acts. Answers
 * `not-shown` when the channel could not be put on screen (one the person
 * cannot see now).
 */
export const showChannelOnScreen = (
  channels: Channels["Service"],
  key: ChannelKey,
  isLatest: Effect.Effect<boolean>,
): Effect.Effect<ShownChannel> =>
  Effect.gen(function* () {
    const { accountId, workspaceId, channelId } = key;
    const isOnScreen = Effect.map(
      channels.onScreen,
      (onScreen) =>
        onScreen?.accountId === accountId &&
        onScreen.workspaceId === workspaceId &&
        onScreen.channelId === channelId,
    );
    if (!(yield* isOnScreen)) {
      yield* channels.select(accountId, workspaceId, channelId);
    }
    if (!(yield* isLatest)) {
      return "stale";
    }
    if (!(yield* isOnScreen)) {
      yield* channels.browse(accountId, workspaceId);
      if (!(yield* isLatest)) {
        return "stale";
      }
      yield* channels.viewChannel(accountId, workspaceId, channelId);
    }
    if (!(yield* isLatest)) {
      return "stale";
    }
    return (yield* isOnScreen) ? "shown" : "not-shown";
  });
