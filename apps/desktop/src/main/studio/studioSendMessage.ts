import {
  type StudioScope,
  type StudioThreadMessage,
  type zekeSendMessageTool,
  type ZekeToolFailureCode,
  type ZekeToolResponse,
} from "@zeke/shared";
import { readStudioReference } from "@zeke/shared/studioLinks";
import { studioChatRootId } from "@zeke/shared/studioState";
import {
  mayStudioThreadReach,
  studioTalkLimits,
  studioThreadReach,
} from "@zeke/shared/studioThreadTalks";
import { Effect } from "effect";
import {
  StudioNotFoundError,
  type StudioStoreError,
  type StudioStoreService,
} from "./store/StudioStore.ts";
import type { StudioMailboxService } from "./studioMailbox.ts";
import { fitsInMail } from "./studioMailFormat.ts";
import { findPersonsWords } from "./studioPersonsWords.ts";
import { cleanThreadLabel } from "./studioThreadReading.ts";
import type { ZekeToolCall } from "./studioZekeTools.ts";

/**
 * `zeke_send_message`: one agent writes to another thread. What keeps that
 * safe is decided here and in the store, never left to the agent:
 *
 * - The message is saved as its thread's, so no reader takes it for the person's.
 * - It never reaches a thread that may do more than its sender's run. That is
 *   refused here, and again by the run that would take it, whose access may have
 *   been raised since.
 * - Outside the sender's tree the agent must quote the person asking for it, in
 *   words they really wrote (`studioPersonsWords.ts`). What they meant by them
 *   nothing here can know, so both threads show the quote.
 * - Two threads that keep on without the person are paused (`studioThreadTalkOps.ts`).
 */

export type SendMessageArgs = (typeof zekeSendMessageTool)["args"]["Type"];

export interface StudioSendMessageDeps {
  readonly store: StudioStoreService;
  readonly mailbox: Pick<StudioMailboxService, "goOnWith" | "outlookOf">;
  readonly isChatDeleting: (scope: StudioScope, chatId: string) => boolean;
}

const refuse = (error: ZekeToolFailureCode, message: string): ZekeToolResponse => ({
  ok: false,
  error,
  message,
});

const threadNotFound = refuse(
  "not_found",
  "Nothing was sent: there is no thread with that ID in this workspace.",
);
const chars = (count: number): string => count.toLocaleString("en-US");

export const makeStudioSendMessage = ({
  store,
  mailbox,
  isChatDeleting,
}: StudioSendMessageDeps) => {
  /** A thread that can be written to, or `undefined` for one that is not in this scope. */
  const findThread = (scope: StudioScope, chatId: string) =>
    store
      .getChat(scope, chatId)
      .pipe(
        Effect.map((chat) =>
          chat === undefined || chat.deletedAt !== null || isChatDeleting(scope, chatId)
            ? undefined
            : chat,
        ),
      );

  /** What became of a message, in words its sender can act on. */
  const describe = (
    scope: StudioScope,
    message: StudioThreadMessage,
  ): Effect.Effect<Readonly<Record<string, unknown>>, StudioStoreError> =>
    Effect.gen(function* () {
      if (message.state === "delivered") {
        return {
          state: "delivered",
          at: message.deliveredAt,
          ...(message.toChatId === null ? { why: "That thread was deleted since." } : {}),
        };
      }
      if (message.state === "cancelled") {
        return {
          state: "not_delivered",
          why:
            message.stateReason === "more_access"
              ? "That thread has more access than yours had when you sent this."
              : message.stateReason === "talk_stopped"
                ? "The person stopped other threads from writing to that one."
                : message.stateReason === "thread_settled"
                  ? "The person settled that thread before it read this."
                  : message.toChatId === null
                    ? "That thread was deleted before it read this."
                    : "That thread was stopped before it read this.",
        };
      }
      if (message.stateReason === "paused") {
        return {
          state: "waiting_for_person",
          why: "These threads have gone back and forth for long without the person, so Zeke asks them whether to go on. This is delivered if they agree.",
        };
      }
      const chat =
        message.toChatId === null ? undefined : yield* findThread(scope, message.toChatId);
      if (chat === undefined) {
        return { state: "not_delivered", why: "That thread was deleted." };
      }
      if (chat.status !== "active") {
        return {
          state: "waiting_for_person",
          why: "That thread was settled. It reads this if the person reopens it.",
        };
      }
      if (message.fromChatId !== null) {
        // Its sender is told that it has work now, wherever inside the sender's own it is.
        yield* store.describeThreads(scope, [chat.chatId], { tells: message.fromChatId });
      }
      const { when } = yield* mailbox.outlookOf(scope, chat);
      return when === "with_person"
        ? {
            state: "waiting_for_person",
            why: "That thread does not start by itself now. It reads this once the person goes on in it.",
          }
        : {
            state: "waiting",
            why:
              when === "after_limit"
                ? "That thread waits for its AI account's usage limit to end. It then goes on by itself, and reads this."
                : when === "next"
                  ? "That thread is working and reads this next."
                  : "That thread is starting to read this.",
          };
    });

  const sent = (
    scope: StudioScope,
    message: StudioThreadMessage,
    title: string,
  ): Effect.Effect<ZekeToolResponse, StudioStoreError> =>
    describe(scope, message).pipe(
      Effect.map((delivery) => ({
        ok: true,
        data: {
          messageId: message.id,
          thread: { id: message.toChatId, title },
          delivery,
          next: "Go on with your own work, or end your turn. Don't wait here for an answer.",
        },
      })),
    );

  const sendMessage = (
    call: ZekeToolCall,
    args: SendMessageArgs,
  ): Effect.Effect<ZekeToolResponse, StudioStoreError> =>
    Effect.gen(function* () {
      const { scope, chatId, runId, callKey } = call;
      // An earlier try of this very call saved it, whatever changed since.
      const before = yield* store.getThreadMessage(scope, callKey);
      if (before !== undefined) {
        return yield* sent(
          scope,
          before,
          cleanThreadLabel(before.toLabel ?? "", "Untitled thread"),
        );
      }
      const receiverId = readStudioReference("thread", args.thread);
      const receiver = receiverId === undefined ? undefined : yield* findThread(scope, receiverId);
      const [sender, run] = [yield* findThread(scope, chatId), yield* store.getRun(scope, runId)];
      if (receiver === undefined) return threadNotFound;
      if (sender === undefined || run === undefined) {
        return refuse("not_found", "This thread is no longer in Studio, so nothing was sent.");
      }
      const title = cleanThreadLabel(receiver.title, "Untitled thread");

      if (receiver.chatId === chatId) {
        return refuse("invalid_payload", "That is this very thread. Nothing was sent.");
      }
      const body = args.message.trim();
      if (body === "") return refuse("invalid_payload", "`message` must have words in it.");
      if (args.message.length > studioTalkLimits.messageLength || !fitsInMail(body)) {
        return refuse(
          "limit_exceeded",
          `Nothing was sent: a message may have ${chars(studioTalkLimits.messageLength)} characters, and this has ${chars(args.message.length)}. Send the main points; its agent can read the rest in this thread with zeke_read_thread.`,
        );
      }
      const askedFor = args.askedFor?.trim() ?? "";
      if (askedFor.length > studioTalkLimits.askedForLength) {
        return refuse(
          "limit_exceeded",
          `Nothing was sent: quote what the person asked in \`askedFor\` in at most ${chars(studioTalkLimits.askedForLength)} characters.`,
        );
      }
      const answers =
        args.replyTo === undefined ? undefined : yield* store.getThreadMessage(scope, args.replyTo);
      const isFromThere = answers?.fromChatId === receiver.chatId && answers.toChatId === chatId;
      const isToThere = answers?.fromChatId === chatId && answers.toChatId === receiver.chatId;
      if (args.replyTo !== undefined && !isFromThere && !isToThere) {
        return refuse(
          "not_found",
          "Nothing was sent: there is no message with the ID in `replyTo` between these two threads.",
        );
      }
      if (receiver.status !== "active") {
        return refuse(
          "not_allowed",
          `Nothing was sent: “${title}” is settled, and only the person can reopen it. Tell them what you wanted it to know.`,
        );
      }
      // A quote that isn't theirs is never saved, whether it was needed or not.
      const payload =
        askedFor === ""
          ? undefined
          : yield* findPersonsWords(store, scope, chatId, {
              quote: askedFor,
              questionId: args.questionId,
            });
      const isOutside = studioChatRootId(sender) !== studioChatRootId(receiver);
      if (isOutside && payload === undefined && !isFromThere) {
        return refuse(
          "not_allowed",
          askedFor === ""
            ? `Nothing was sent: “${title}” is outside your own tree of threads. Send to it only if the person asked you to, and quote their own words in \`askedFor\`. If they did not, ask them with \`zeke_ask_user\`.`
            : `Nothing was sent: \`askedFor\` does not match anything the person wrote or answered in this thread or one above it. Quote at least ${studioTalkLimits.quotedWords} of their own words exactly; for a short answer such as "yes", also give the \`questionId\` of what it answered. If they did not ask for this, ask them with \`zeke_ask_user\`.`,
        );
      }
      const { mode } = yield* mailbox.outlookOf(scope, receiver);
      const reach = studioThreadReach(sender.access, run.target.options.permissionMode);
      if (mode !== null && !mayStudioThreadReach(reach, studioThreadReach(receiver.access, mode))) {
        return refuse(
          "not_allowed",
          `Nothing was sent: “${title}” has more access than this thread, and a thread can't message one that may do more than itself. Don't try another way round. Say in your reply what it should know, and the person can pass it on.`,
        );
      }
      if (!call.canStillAct()) {
        return refuse("storage_error", "Zeke was too busy to do this in time. Nothing was sent.");
      }
      const result = yield* store.sendThreadMessage(scope, {
        id: callKey,
        fromRunId: runId,
        toChatId: receiver.chatId,
        body,
        payload: payload ?? null,
        inReplyTo: args.replyTo ?? null,
      });
      switch (result.kind) {
        case "run_ended":
          return refuse("not_found", "This turn is over, so nothing was sent.");
        case "receiver_settled":
          return refuse("not_allowed", `Nothing was sent: “${title}” was just settled.`);
        case "talk_stopped":
          return refuse(
            "not_allowed",
            `Nothing was sent: the person stopped other threads from writing to “${title}”. It works again once they write there.`,
          );
        case "too_many_in_run":
          return refuse(
            "limit_exceeded",
            `Nothing was sent: this turn already sent ${studioTalkLimits.perRun} messages. Put what is left in your reply, or in one message in your next turn.`,
          );
        case "too_many_waiting":
          return refuse(
            "limit_exceeded",
            `Nothing was sent: ${studioTalkLimits.waiting} messages already wait for “${title}”. End your turn, and write once it has read them.`,
          );
        case "too_many_paused":
          return refuse(
            "limit_exceeded",
            `Nothing was sent: ${studioTalkLimits.paused} messages between this thread and “${title}” already wait for the person to say whether these threads may keep going. End your turn.`,
          );
        case "sent":
        case "sent_before":
      }
      yield* mailbox.goOnWith(scope, [result.message]);
      return yield* sent(scope, result.message, title);
    }).pipe(
      // Its thread, or this one, was deleted since it was read above.
      Effect.catchIf(
        (error): error is StudioNotFoundError => error instanceof StudioNotFoundError,
        () => Effect.succeed(threadNotFound),
      ),
    );

  return {
    sendMessage,
    /** What became of a message, for the thread that sent it; `undefined` when it did not. */
    deliveryOf: (scope: StudioScope, fromChatId: string, messageId: string) =>
      store
        .getThreadMessage(scope, messageId)
        .pipe(
          Effect.flatMap((message) =>
            message === undefined || message.fromChatId !== fromChatId
              ? Effect.succeed(undefined)
              : describe(scope, message),
          ),
        ),
  };
};
