import {
  DocRole,
  SpaceDetails,
  spaceFirstMembersMax,
  SpacesView,
  type SpacesViewEncoded,
} from "@zeke/shared";
import { Effect, Option, Schema } from "effect";
import type { DocsAnswer } from "../../docsIpc.ts";
import { IpcChannel } from "../../ipc.ts";
import type { SpaceDetailsEncoded } from "../../spacesIpc.ts";
import { decodeSpaceCall, decodeWorkspace, notValidSentence, Workspace } from "../docs/docsIpc.ts";
import { Spaces } from "./Spaces.ts";

/**
 * The main process's answers to the window's Space calls, without
 * Electron, like `docs/docsIpc.ts`: the window is not trusted, so its
 * arguments are decoded here once, and a bad one changes nothing.
 */

/** The view as it crosses IPC, for answers and for pushes. */
export const encodeSpacesView = Schema.encodeSync(SpacesView);
const encodeDetails = Schema.encodeSync(SpaceDetails);

/** Sizes are checked loosely here; `Spaces` and the server apply the real limits. */
const decodeCreate = Schema.decodeUnknownOption(
  Schema.Struct({
    ...Workspace,
    request: Schema.Struct({
      name: Schema.String.check(Schema.isMaxLength(2_000)),
      description: Schema.NullOr(Schema.String.check(Schema.isMaxLength(10_000))),
      memberIds: Schema.Array(Schema.String.check(Schema.isMaxLength(100))).check(
        Schema.isMaxLength(spaceFirstMembersMax),
      ),
      role: DocRole,
    }),
  }),
);

/** What each Space channel answers the window. */
interface SpacesIpcAnswers {
  readonly [IpcChannel.getSpaces]: SpacesViewEncoded;
  readonly [IpcChannel.refreshSpaces]: SpacesViewEncoded;
  readonly [IpcChannel.openSpaceHome]: void;
  readonly [IpcChannel.createSpace]: DocsAnswer<SpaceDetailsEncoded>;
}

export type SpacesIpcHandlers = {
  readonly [Channel in keyof SpacesIpcAnswers]: (
    input: unknown,
  ) => Effect.Effect<SpacesIpcAnswers[Channel]>;
};

const notValid = { status: "error", message: notValidSentence } as const;

export const makeSpacesIpcHandlers = Effect.gen(function* () {
  const spaces = yield* Spaces;
  const viewNow = Effect.map(spaces.view, encodeSpacesView);
  const handlers: SpacesIpcHandlers = {
    [IpcChannel.getSpaces]: () => viewNow,
    [IpcChannel.refreshSpaces]: (input) =>
      Option.match(decodeWorkspace(input), {
        onNone: () => viewNow,
        onSome: ({ accountId, workspaceId }) =>
          spaces.refresh(accountId, workspaceId).pipe(Effect.andThen(viewNow)),
      }),
    [IpcChannel.openSpaceHome]: (input) =>
      Option.match(decodeSpaceCall(input), {
        onNone: () => Effect.void,
        onSome: ({ accountId, workspaceId, spaceId }) =>
          spaces.openHome(accountId, workspaceId, spaceId),
      }),
    [IpcChannel.createSpace]: (input) =>
      Option.match(decodeCreate(input), {
        onNone: () => Effect.succeed(notValid),
        onSome: ({ accountId, workspaceId, request }) =>
          Effect.map(spaces.createSpace(accountId, workspaceId, request), (answer) =>
            answer.status === "error"
              ? answer
              : { status: "done" as const, value: encodeDetails(answer.value) },
          ),
      }),
  };
  return handlers;
});
