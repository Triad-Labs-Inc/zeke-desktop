import { Effect, Fiber, Option, type Scope } from "effect";
import type { ChannelKey } from "../channelKey.ts";
import type { Channels } from "../channels/Channels.ts";
import { showChannelOnScreen } from "../channels/showChannel.ts";
import type { Messages } from "./Messages.ts";
import { pageBackTimeout, pageBackTo } from "./pageBackTo.ts";

/**
 * Opens something picked in a list beside the messages (an Inbox item, a
 * search result) where it was written, the same way for each list: its
 * channel shown as from the sidebar (`showChannelOnScreen`), then its
 * thread opened for a reply or a thread, or any thread closed for a
 * message of the main list, then, in the background, older pages loaded
 * until its message is (`pageBackTo`).
 */

/**
 * The page back of the latest open, run in the background: each open
 * stops the one before, without waiting for a fetch already out.
 */
export interface PagingTask {
  /** Stops the run still going, if any, without waiting for it. */
  readonly stop: Effect.Effect<void>;
  /** Stops the run still going, then starts `run` in its place. */
  start(run: Effect.Effect<void>): Effect.Effect<void>;
}

export const makePagingTask: Effect.Effect<PagingTask, never, Scope.Scope> = Effect.gen(
  function* () {
    const scope = yield* Effect.scope;
    let running: Fiber.Fiber<void> | undefined = undefined;
    const stop = Effect.suspend(() => {
      if (running === undefined) {
        return Effect.void;
      }
      const previous = running;
      running = undefined;
      // Forked: interrupting waits for an uninterruptible older-page fetch.
      return Effect.asVoid(Effect.forkIn(Fiber.interrupt(previous), scope));
    });
    const start = (run: Effect.Effect<void>) =>
      Effect.gen(function* () {
        yield* stop;
        running = yield* Effect.forkIn(run, scope);
      });
    return { stop, start };
  },
);

/** Where the pick is in its channel: its thread's parent (`null` for the main list), and its message. */
export interface PickedPlace {
  readonly parentMessageId: string | null;
  /** `null` opens the thread or main list without paging back to a message. */
  readonly messageId: string | null;
}

export interface OpenMessageOnScreen {
  readonly key: ChannelKey;
  /** `null` shows the channel alone, its thread left as it is (a channel found by name). */
  readonly place: PickedPlace | null;
  /** False once another pick, or another workspace, came: the open stops before its next step. */
  readonly isLatest: Effect.Effect<boolean>;
  /** The run of the open before, which this one replaces. */
  readonly paging: PagingTask;
  /** What the person reads when the channel cannot be shown (no ids, codes or jargon). */
  readonly notice: string;
  /** What the log calls the pick, e.g. "An Inbox item". Never an id or a name. */
  readonly what: string;
  /**
   * Once paging back stopped while this open is still the latest: whether
   * the message was found. Without it, nothing follows the page back.
   */
  readonly onReady?: ((found: boolean) => Effect.Effect<void>) | undefined;
}

export const openMessageOnScreen = (
  channels: Channels["Service"],
  messages: Messages["Service"],
  open: OpenMessageOnScreen,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const { key, place, isLatest, paging, onReady } = open;
    const { accountId, workspaceId, channelId } = key;
    yield* paging.stop;
    const shown = yield* showChannelOnScreen(channels, key, isLatest);
    if (shown === "stale") {
      return;
    }
    if (shown === "not-shown") {
      yield* Effect.logWarning(`${open.what}'s channel could not be opened.`);
      yield* messages.showNotice(open.notice);
      return;
    }
    // Another pick may have come while the channel came on screen.
    if (place === null || !(yield* isLatest)) {
      return;
    }
    const { parentMessageId, messageId } = place;
    if (parentMessageId !== null) {
      yield* messages.openThread(accountId, workspaceId, channelId, parentMessageId);
    } else {
      // The main list alone: a thread left open there would sit beside it.
      yield* messages.closeThread(accountId, workspaceId, channelId);
    }
    if (messageId === null) {
      return;
    }
    // In the background, so the caller answers as soon as the channel and
    // thread show; a newer open interrupts it, and a timeout bounds an
    // offline load that never starts.
    yield* paging.start(
      Effect.gen(function* () {
        const step = yield* pageBackTo(
          messages,
          key,
          { parentMessageId, messageId },
          isLatest,
        ).pipe(Effect.timeoutOption(pageBackTimeout));
        if (onReady === undefined || !(yield* isLatest)) {
          return;
        }
        yield* onReady(Option.isSome(step) && step.value === "found");
      }),
    );
  });
