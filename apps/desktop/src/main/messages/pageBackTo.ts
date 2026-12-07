import type {
  MessagesStatus,
  MessagesViewEncoded,
  OlderMessagesStatus,
  ThreadStatus,
} from "@zeke/shared";
import { Duration, Effect } from "effect";
import type { ChannelKey } from "../channelKey.ts";
import type { Messages } from "./Messages.ts";

/**
 * Pages back through the channel on screen until a message picked
 * elsewhere (an Inbox item older than the newest page) is loaded, so the
 * window can bring it into view: older pages of the main list, or older
 * replies of the open thread, through the same loads as "Load older"
 * (`Messages.loadOlder`, `Messages.loadOlderReplies`), so the run stays
 * contiguous and the cache answers first.
 */

/** Where the message is: its thread's parent (`null` for the main list), and its id. */
export interface MessagePlace {
  readonly parentMessageId: string | null;
  readonly messageId: string;
}

/** How far it pages back at most, so a message long gone does not read the whole channel. */
export const maxPagesBack = 20;

/** How long a background paging run waits at most (e.g. an offline thread stuck loading). */
export const pageBackTimeout = Duration.seconds(15);

/** What to do next: the message is loaded, nothing more can bring it, or the page before. */
export type StepBack = "found" | "stop" | "load";

interface OlderList {
  readonly status: MessagesStatus | ThreadStatus;
  readonly hasOlder: boolean;
  readonly olderStatus: OlderMessagesStatus;
}

/** For a list that lacks the message: wait (`undefined`) while a load is out, else load or stop. */
const stepOf = (list: OlderList, asked: boolean): StepBack | undefined => {
  if (list.status === "loading" || list.olderStatus === "loading") {
    return undefined;
  }
  if (asked && list.olderStatus === "failed") {
    return "stop";
  }
  return list.hasOlder ? "load" : "stop";
};

/**
 * The next step towards `place` in `channel` (the view's channel on
 * screen), `undefined` while a load is out (the channel's first, or an
 * older page, someone else's too). `asked` says whether this already
 * asked for an older page, whose failure then stops it.
 */
export const stepBack = (
  channel: MessagesViewEncoded["channel"],
  key: ChannelKey,
  place: MessagePlace,
  asked: boolean,
): StepBack | undefined => {
  if (
    channel === null ||
    channel.accountId !== key.accountId ||
    channel.workspaceId !== key.workspaceId ||
    channel.channelId !== key.channelId
  ) {
    return "stop";
  }
  if (place.parentMessageId === null) {
    return channel.messages.some((message) => message.id === place.messageId)
      ? "found"
      : stepOf(channel, asked);
  }
  const { thread } = channel;
  if (thread === null || thread.parentMessageId !== place.parentMessageId) {
    return "stop";
  }
  if (
    thread.parent?.id === place.messageId ||
    thread.replies.some((message) => message.id === place.messageId)
  ) {
    return "found";
  }
  if (thread.status === "not-found" || thread.status === "deleted") {
    return "stop";
  }
  return stepOf(thread, asked);
};

/**
 * Loads older pages of `key` until `place`'s message is loaded, waiting
 * for the channel's or thread's first load (event-driven: each change of
 * `Messages`' view). Stops once it is found, nothing older is left, an
 * older load failed, {@link maxPagesBack} pages were read, or `isLatest`
 * turns false (another pick, another channel). Answers its last step.
 */
export const pageBackTo = (
  messages: Messages["Service"],
  key: ChannelKey,
  place: MessagePlace,
  isLatest: Effect.Effect<boolean>,
): Effect.Effect<StepBack> =>
  Effect.gen(function* () {
    const { accountId, workspaceId, channelId } = key;
    let asked = false;
    for (let pages = 0; ; pages += 1) {
      const step = yield* messages.awaitView((view) =>
        Effect.map(isLatest, (latest) =>
          latest ? stepBack(view.channel, key, place, asked) : "stop",
        ),
      );
      if (step !== "load" || pages >= maxPagesBack) {
        return step === "load" ? "stop" : step;
      }
      // Never interrupt an older-page fetch mid-flight: `startOlderLoad` sets
      // `olderStatus: "loading"` and only `finishOlderLoad` clears it.
      yield* Effect.uninterruptible(
        place.parentMessageId === null
          ? messages.loadOlder(accountId, workspaceId, channelId)
          : messages.loadOlderReplies(accountId, workspaceId, channelId, place.parentMessageId),
      );
      asked = true;
    }
  });
