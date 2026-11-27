import { AccountId, JoinView, type JoinViewEncoded } from "@zeke/shared";
import { Effect, Option, Schema } from "effect";
import { IpcChannel, type JoinChannel } from "../../ipc.ts";
import { Join, notices } from "./Join.ts";
import { readPastedInviteCode } from "./inviteCode.ts";

/**
 * The main process's answers to the window's requests for joining with an
 * invite, without Electron, like `membersIpc.ts`. Every argument is decoded
 * before use; a bad one changes nothing. Every answer is the encoded
 * `JoinView`.
 */

/** The view as it crosses IPC, for answers and for pushes. */
export const encodeJoinView = Schema.encodeSync(JoinView);

const decodeAccountId = Schema.decodeUnknownOption(AccountId);

export type JoinIpcHandlers = Record<
  JoinChannel,
  (input: unknown) => Effect.Effect<JoinViewEncoded>
>;

export const makeJoinIpcHandlers = Effect.gen(function* () {
  const join = yield* Join;

  const answer = (action: Effect.Effect<void>) =>
    action.pipe(Effect.andThen(join.view), Effect.map(encodeJoinView));

  const pasteInviteCode = (input: unknown) => {
    // Only the code is taken from the text, never an address.
    const code = typeof input === "string" ? readPastedInviteCode(input) : undefined;
    return code === undefined ? join.showNotice(notices.notACode) : join.receive(code);
  };

  const joinWorkspace = (input: unknown) => {
    const accountId = decodeAccountId(input);
    return Option.isSome(accountId)
      ? join.join(accountId.value)
      : Effect.logWarning("The window asked to join with an account id that is not valid.");
  };

  const handlers: JoinIpcHandlers = {
    [IpcChannel.getJoin]: () => answer(Effect.void),
    [IpcChannel.pasteInviteCode]: (input) => answer(pasteInviteCode(input)),
    [IpcChannel.retryInvite]: () => answer(join.retry),
    [IpcChannel.joinWorkspace]: (input) => answer(joinWorkspace(input)),
    [IpcChannel.dismissInvite]: () => answer(join.dismiss),
  };
  return handlers;
});
