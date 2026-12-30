import type { StudioScope } from "@zeke/shared";
import { type Duration, Effect, Layer } from "effect";
import { Accounts } from "../accounts/Accounts.ts";
import { describeFailure, findSession } from "../accounts/accountSessions.ts";
import { DocSocket } from "../docs/DocSocket.ts";
import { readRoomDocState } from "../docs/docRescue.ts";
import { ServerApi } from "../ServerApi.ts";
import {
  StudioWorkspace,
  WorkspaceReadFailed,
  type StudioWorkspaceService,
} from "./StudioWorkspace.ts";

/** `StudioWorkspace` over the app's own server calls and doc rooms, signed in as the chat's account. */

type Read<A> = Effect.Effect<A, WorkspaceReadFailed>;

/** Shorter than an agent waits for a tool (`zekeToolTimeoutMillis`), the calls before it included. */
const docStateWithin: Duration.Input = "12 seconds";

const notThere: ReadonlySet<string> = new Set([
  "WorkspaceNotFound",
  "ChannelNotFound",
  "MessageNotFound",
  "SpaceNotFound",
  "DocNotFound",
]);

const reasonOf = (failure: { readonly name: string }): WorkspaceReadFailed["reason"] =>
  notThere.has(failure.name)
    ? "not_found"
    : failure.name === "InvalidWorkspaceRequest"
      ? "invalid"
      : failure.name === "NotSignedIn"
        ? "signed_out"
        : "unreachable";

export const studioWorkspaceLayer = (options: { readonly serverAddress: string | undefined }) =>
  Layer.effect(
    StudioWorkspace,
    Effect.gen(function* () {
      const accounts = yield* Accounts;
      const server = yield* ServerApi;
      const docSocket = yield* DocSocket;
      const { serverAddress } = options;

      const tokenOf = (scope: StudioScope): Read<string> =>
        findSession(accounts, scope.accountId).pipe(
          Effect.flatMap((lookup) =>
            lookup.found
              ? Effect.succeed(lookup.session.token)
              : Effect.fail(new WorkspaceReadFailed({ reason: "signed_out" })),
          ),
        );

      const read = <A, Failure extends { readonly name: string }>(
        scope: StudioScope,
        call: (token: string, workspaceId: string) => Effect.Effect<A, Failure>,
      ): Read<A> =>
        tokenOf(scope).pipe(
          Effect.flatMap((token) =>
            call(token, scope.workspaceId).pipe(
              Effect.tapError((failure) =>
                reasonOf(failure) === "unreachable"
                  ? Effect.logWarning(
                      `Reading the workspace for an agent failed: ${describeFailure(failure)}`,
                    )
                  : Effect.void,
              ),
              Effect.mapError((failure) => new WorkspaceReadFailed({ reason: reasonOf(failure) })),
            ),
          ),
        );

      return {
        origin: serverAddress === undefined ? undefined : new URL(serverAddress).origin,
        channels: (scope) =>
          read(scope, (token, workspaceId) => server.listChannels(token, workspaceId)),
        messages: (scope, channelId, page) =>
          read(scope, (token, workspaceId) =>
            server.listMessagesByPosition(token, workspaceId, channelId, page),
          ),
        replies: (scope, channelId, messageId, page) =>
          read(scope, (token, workspaceId) =>
            server.listThreadReplies(token, workspaceId, channelId, messageId, page),
          ),
        search: (scope, search) =>
          read(scope, (token, workspaceId) => server.searchWorkspace(token, workspaceId, search)),
        members: (scope) =>
          read(scope, (token, workspaceId) => server.listMembers(token, workspaceId)),
        spaces: (scope) =>
          read(scope, (token, workspaceId) => server.listSpaces(token, workspaceId)),
        docs: (scope) => read(scope, (token, workspaceId) => server.listDocs(token, workspaceId)),
        doc: (scope, docId) =>
          read(scope, (token, workspaceId) => server.getDoc(token, workspaceId, docId)),
        docState: (scope, docId) =>
          Effect.gen(function* () {
            const token = yield* tokenOf(scope);
            const state =
              serverAddress === undefined
                ? undefined
                : yield* readRoomDocState(
                    docSocket,
                    serverAddress,
                    { token, workspaceId: scope.workspaceId, docId },
                    docStateWithin,
                  );
            return state ?? (yield* new WorkspaceReadFailed({ reason: "unreachable" }));
          }),
      } satisfies StudioWorkspaceService;
    }),
  );
