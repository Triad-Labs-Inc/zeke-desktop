import type { StudioScope } from "@zeke/shared";
import { Effect, Layer } from "effect";
import { Accounts } from "../accounts/Accounts.ts";
import { describeFailure, findSession } from "../accounts/accountSessions.ts";
import { ServerApi } from "../ServerApi.ts";
import type { DocsCallFailure } from "../serverApi/types.ts";
import { SpaceWriteFailed, StudioSpaceWriting } from "./StudioSpaceWriting.ts";

/** `StudioSpaceWriting` over the app's own server calls, signed in as the chat's account. */

const reasonOf = (failure: DocsCallFailure): SpaceWriteFailed["reason"] => {
  switch (failure.name) {
    case "DocNotFound":
    case "WorkspaceNotFound":
      return "not_found";
    case "DocActionNotAllowed":
    case "WorkspaceActionNotAllowed":
      return "view_only";
    case "DocPlaceChanged":
      return "place_changed";
    case "DocAgentChangeTooLarge":
      return "too_large";
    case "NotSignedIn":
      return "signed_out";
    case "ServerUnreachable":
      return "unknown";
    default:
      return "invalid";
  }
};

export const studioSpaceWritingLayer = Layer.effect(
  StudioSpaceWriting,
  Effect.gen(function* () {
    const accounts = yield* Accounts;
    const server = yield* ServerApi;

    const call = <A>(
      { accountId, workspaceId }: StudioScope,
      request: (token: string, workspaceId: string) => Effect.Effect<A, DocsCallFailure>,
    ): Effect.Effect<A, SpaceWriteFailed> =>
      findSession(accounts, accountId).pipe(
        Effect.flatMap((lookup) =>
          lookup.found
            ? request(lookup.session.token, workspaceId).pipe(
                Effect.tapError((failure) =>
                  Effect.logWarning(
                    `Changing a doc for an agent failed: ${describeFailure(failure)}`,
                  ),
                ),
                Effect.mapError((failure) => new SpaceWriteFailed({ reason: reasonOf(failure) })),
              )
            : Effect.fail(new SpaceWriteFailed({ reason: "signed_out" })),
        ),
      );

    return {
      edit: (scope, docId, request) =>
        call(scope, (token, id) => server.editDocWithAgent(token, id, docId, request)),
      editBoard: (scope, docId, request) =>
        call(scope, (token, id) => server.editBoardWithAgent(token, id, docId, request)),
      editDeck: (scope, docId, request) =>
        call(scope, (token, id) => server.editDeckWithAgent(token, id, docId, request)),
      editWorkbook: (scope, docId, request) =>
        call(scope, (token, id) => server.editWorkbookWithAgent(token, id, docId, request)),
      callState: (scope, docId, callId) =>
        call(scope, (token, id) => server.checkDocAgentCall(token, id, docId, callId)).pipe(
          Effect.map(({ state }) => state),
        ),
    };
  }),
);
