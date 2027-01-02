import type { StudioScope } from "@zeke/shared";
import { messageMaxLength, messageTextProblem } from "@zeke/shared/messageText";
import {
  passageMessageText,
  studioPassageMaxLength,
  type StudioPassageSend,
} from "@zeke/shared/studioPassages";
import { DateTime, Effect } from "effect";
import type { StudioAnswer, StudioSendPassageRequest } from "../../studioIpc.ts";
import type { StudioStoreError, StudioStoreService } from "./store/StudioStore.ts";
import { studioAgentNames } from "./studioContextHandoff.ts";
import { fail, type PersonsPressDeps } from "./studioPersonsPress.ts";
import { type StudioSending, WorkspaceSendFailed } from "./StudioSending.ts";

/**
 * The person sends one passage of a reply to a channel or direct message. It is theirs, as if
 * typed there, so unlike what an agent sends (`studioWorkspaceSending.ts`) nothing is asked, and
 * the message names the agent only as the source of the quote. The server decides whether they
 * may post there, and saves one id once, so trying again never posts twice. It is not written down
 * before it leaves, as no turn goes on without its answer: the window keeps the id of one that
 * may have arrived (`studioPassageTries.ts`).
 */

const couldNotSend = "Couldn’t send it. Try again.";
const nobodyKnows = new WorkspaceSendFailed({
  reason: "unknown",
  message: "Zeke got no answer, so it may have been sent.",
});

export const makeStudioPassageSending = ({
  store,
  sending,
  sent,
  withScopeLock,
  isScopeOpen,
  isChatDeleting,
}: Pick<PersonsPressDeps, "withScopeLock" | "isScopeOpen" | "isChatDeleting"> & {
  readonly store: Pick<
    StudioStoreService,
    "getChat" | "getMessage" | "getRun" | "recordPassageSend"
  >;
  readonly sending: Pick<StudioSending["Service"], "openDm" | "findSent" | "send">;
  /** Tells the window of one that arrived. */
  readonly sent: (scope: StudioScope, send: StudioPassageSend) => Effect.Effect<void>;
}) => {
  const sendPassage = (
    scope: StudioScope,
    request: StudioSendPassageRequest,
  ): Effect.Effect<StudioAnswer<{ readonly send: StudioPassageSend }>, StudioStoreError> =>
    Effect.gen(function* () {
      const { id, chatId, messageId, passage, words, to, placeName } = request;
      const chat = yield* store.getChat(scope, chatId);
      const source = yield* store.getMessage(scope, messageId);
      const run =
        source === undefined || source.runId === null
          ? undefined
          : yield* store.getRun(scope, source.runId);
      if (
        chat === undefined ||
        chat.deletedAt !== null ||
        source?.chatId !== chatId ||
        source.role !== "assistant" ||
        run === undefined
      ) {
        return fail("not_found", "This reply is no longer in Studio.");
      }
      if (passage.trim() === "" || passage.length > studioPassageMaxLength) {
        return fail("invalid_request", "Select a shorter passage.");
      }
      const text = passageMessageText({
        words,
        passage,
        agent: studioAgentNames[run.target.provider],
      });
      const problem = messageTextProblem(text);
      if (problem !== undefined) {
        return fail(
          "invalid_request",
          problem === "too-long"
            ? `With the passage, a message can have at most ${messageMaxLength.toLocaleString("en-US")} characters. Shorten yours.`
            : "It holds characters that can’t be sent.",
        );
      }

      const arrived = yield* Effect.gen(function* () {
        const channelId =
          to.kind === "person"
            ? (yield* sending.openDm(scope, to.userId).pipe(
                // Without it nobody can look for the earlier try either.
                Effect.mapError((failure) => (request.mayHaveArrived ? nobodyKnows : failure)),
              )).id
            : to.channelId;
        const message = yield* sending
          .send(scope, {
            channelId,
            clientMessageId: id,
            text,
            parentMessageId: null,
            alsoInChannel: false,
            sentByAgent: null,
          })
          .pipe(
            // Without an answer, now or before, it may have arrived all the same. That it is not
            // there yet settles nothing for one still on its way.
            Effect.catchIf(
              ({ reason }) => reason === "unknown" || request.mayHaveArrived,
              (failure) =>
                sending.findSent(scope, channelId, id).pipe(
                  Effect.mapError(() => nobodyKnows),
                  Effect.flatMap((found) =>
                    found === null
                      ? Effect.fail(failure.reason === "unknown" ? nobodyKnows : failure)
                      : Effect.succeed(found),
                  ),
                ),
            ),
          );
        return { channelId, message };
      }).pipe(
        Effect.catchTag("WorkspaceSendFailed", (failure) => {
          const { reason, message } = failure;
          return Effect.succeed(
            failure === nobodyKnows
              ? fail("outcome_unknown", message)
              : fail(
                  reason === "signed_out" ? "not_signed_in" : "invalid_state",
                  reason === "unknown" ? couldNotSend : message,
                ),
          );
        }),
      );
      if ("ok" in arrived) return arrived;

      const send: StudioPassageSend = {
        id,
        chatId,
        sourceMessageId: messageId,
        place: {
          kind: to.kind === "channel" ? "channel" : "dm",
          name: placeName,
          channelId: arrived.channelId,
        },
        messageId: arrived.message.id,
        sentAt: DateTime.formatIso(arrived.message.createdAt),
      };
      // It is sent, whether or not this computer can note that it was: the workspace may have been
      // closed, or the thread deleted, meanwhile.
      yield* withScopeLock(
        Effect.suspend(() =>
          isScopeOpen(scope) && !isChatDeleting(scope, chatId)
            ? store.recordPassageSend(scope, send).pipe(Effect.andThen(sent(scope, send)))
            : Effect.void,
        ),
      ).pipe(Effect.catch(() => Effect.logWarning("A passage that was sent could not be noted.")));
      return { ok: true as const, data: { send } };
    });

  return { sendPassage };
};
