import type { StudioThreadMessage } from "@zeke/shared";
import type { StudioPausedTalk } from "@zeke/shared/studioThreadTalks";
import type { StudioChatSummary } from "../../studioIpc.ts";

/** What became of a message to another thread, in the words under its title. */
export const studioSentWords = (
  message: StudioThreadMessage,
  /** The thread it is for; missing once it was settled. */
  receiver: StudioChatSummary | undefined,
  /** Messages wait there until the person goes on in it. */
  isHeld: boolean,
): string => {
  if (message.state === "delivered") {
    return message.toChatId === null
      ? "It had this. That thread was deleted since"
      : "It has this now";
  }
  if (message.state === "cancelled") {
    return message.stateReason === "more_access"
      ? "Not delivered: that thread has more access than this one had"
      : message.stateReason === "talk_stopped"
        ? "Not delivered: you stopped these threads"
        : message.stateReason === "thread_settled"
          ? "Not delivered: that thread was settled first"
          : message.toChatId === null
            ? "Not delivered: that thread was deleted"
            : "Not delivered: that thread was stopped first";
  }
  if (message.stateReason === "paused") return "Not delivered yet: it waits for you";
  if (receiver === undefined) return "It's settled, and will read this if you reopen it";
  if (receiver.activeRunStatus !== null && receiver.activeRunStatus !== "queued") {
    return "It's working now and will read this next";
  }
  return isHeld || receiver.hasInterruptedRun
    ? "It will read this once you go on in that thread"
    : "It will read this next";
};

/** Whether a thread asks the person if it, or the threads inside it, may keep going. */
export const isStudioTalkPaused = (
  talks: ReadonlyArray<StudioPausedTalk>,
  chatId: string,
): boolean => talks.some(({ threads }) => threads.some((thread) => thread.chatId === chatId));
