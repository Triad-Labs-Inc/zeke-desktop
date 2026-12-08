import {
  type FollowedThreadsCursor,
  FollowedThreadList,
  SetThreadFollowRequest,
  threadFollowPath,
  ThreadFollowState,
  workspaceThreadsPath,
} from "@zeke/shared";
import { Effect, Schema } from "effect";
import { noSuchChannel, noSuchMessage, noSuchWorkspace } from "../serverRefusals.ts";
import { bearer, encodeBody, jsonRequest, type ServerApiTransport } from "./transport.ts";
import type { ThreadCallFailure, WorkspaceCallFailure } from "./types.ts";

const decodeThreadFollowState = Schema.decodeUnknownEffect(ThreadFollowState);
const encodeSetThreadFollow = Schema.encodeEffect(SetThreadFollowRequest);
const decodeFollowedThreadList = Schema.decodeUnknownEffect(FollowedThreadList);

export interface ThreadsApi {
  /**
   * Follows or unfollows the thread of message `parentMessageId`, at
   * `PUT …/threads/<parentMessageId>/follow`, and answers what the server
   * now holds. A 404 `MessageNotFound` means the message is not a thread
   * parent of this channel.
   */
  setThreadFollow(
    token: string,
    workspaceId: string,
    channelId: string,
    parentMessageId: string,
    following: boolean,
  ): Effect.Effect<ThreadFollowState, ThreadCallFailure>;

  /**
   * A page of the threads the token's person follows in the workspace,
   * at `GET …/workspaces/<workspaceId>/threads`, newest last reply first
   * (see `workspaceThreadsPath`).
   */
  listFollowedThreads(
    token: string,
    workspaceId: string,
    options: {
      readonly unreadsOnly: boolean;
      readonly limit: number;
      readonly before?: FollowedThreadsCursor | undefined;
    },
  ): Effect.Effect<FollowedThreadList, WorkspaceCallFailure>;
}

export const makeThreadsApi = ({ sendReadingRefusals }: ServerApiTransport): ThreadsApi => ({
  setThreadFollow: (token, workspaceId, channelId, parentMessageId, following) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeSetThreadFollow({ following }));
      return yield* sendReadingRefusals(
        threadFollowPath(workspaceId, channelId, parentMessageId),
        jsonRequest("PUT", body, bearer(token)),
        [noSuchWorkspace, noSuchChannel, noSuchMessage],
        decodeThreadFollowState,
      );
    }),

  listFollowedThreads: (token, workspaceId, options) =>
    sendReadingRefusals(
      workspaceThreadsPath(workspaceId, {
        unreadsOnly: options.unreadsOnly,
        limit: options.limit,
        ...(options.before === undefined ? {} : { before: options.before }),
      }),
      { method: "GET", headers: bearer(token) },
      [noSuchWorkspace],
      decodeFollowedThreadList,
    ),
});
