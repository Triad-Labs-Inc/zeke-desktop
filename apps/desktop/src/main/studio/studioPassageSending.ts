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
import { fail } from "./studioPersonsPress.ts";
import type { StudioSending } from "./StudioSending.ts";

/**
 * The person sends one passage of a reply to a channel or direct message. It is theirs, as if
 * typed there, so unlike what an agent sends (`studioWorkspaceSending.ts`) nothing is asked, and
 * the message names the agent only as the source of the quote. The server decides whether they
 * may post there, and saves one id once, so trying again never posts twice.
 */

const couldNotSend = "Couldn’t send it. Try again.";

export const makeStudioPassageSending = ({
  store,
  sending,
  sent,
}: {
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
    { id, chatId, messageId, passage, words, to, placeName }: StudioSendPassageRequest,
  ): Effect.Effect<StudioAnswer<{ readonly send: StudioPassageSend }>, StudioStoreError> =>
    Effect.gen(function* () {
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
          to.kind === "person" ? (yield* sending.openDm(scope, to.userId)).id : to.channelId;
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
            // Without an answer it may have arrived all the same.
            Effect.catchIf(
              ({ reason }) => reason === "unknown",
              (failure) =>
                sending
                  .findSent(scope, channelId, id)
                  .pipe(
                    Effect.flatMap((found) =>
                      found === null ? Effect.fail(failure) : Effect.succeed(found),
                    ),
                  ),
            ),
          );
        return { channelId, message };
      }).pipe(
        Effect.catchTag("WorkspaceSendFailed", ({ reason, message }) =>
          Effect.succeed(
            fail(
              reason === "signed_out" ? "not_signed_in" : "invalid_state",
              reason === "unknown" ? couldNotSend : message,
            ),
          ),
        ),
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
      // It is sent, whether or not this computer can note that it was.
      yield* store
        .recordPassageSend(scope, send)
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning(`Noting a passage that was sent failed: ${error._tag}`),
          ),
        );
      yield* sent(scope, send);
      return { ok: true as const, data: { send } };
    });

  return { sendPassage };
};
