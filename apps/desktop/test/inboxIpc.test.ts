import { assert, describe, it } from "@effect/vitest";
import type { MarkInboxItemReadRequest } from "@zeke/shared";
import { Effect, Layer } from "effect";
import { IpcChannel } from "../src/ipc.ts";
import { Inbox } from "../src/main/inbox/Inbox.ts";
import { makeInboxIpcHandlers } from "../src/main/inbox/inboxIpc.ts";

/**
 * The window's call to mark an Inbox item read (`inboxIpc.ts`): a doc
 * comment item by its doc and comment, both uuids; anything else changes
 * nothing.
 */

const accountId = "u-ada";
const workspaceId = "30000000-0000-4000-8000-000000000003";
const docId = "50000000-0000-4000-8000-000000000001";
const commentId = "40000000-0000-4000-8000-000000000002";

/** An `Inbox` that records each mark and holds nothing. */
const recordingInbox = (marks: Array<MarkInboxItemReadRequest>) =>
  Layer.succeed(
    Inbox,
    Inbox.of({
      view: Effect.succeed({ _tag: "InboxView", workspace: null }),
      refresh: () => Effect.void,
      setFilter: () => Effect.void,
      setUnreadsOnly: () => Effect.void,
      loadMore: () => Effect.void,
      markItemRead: (_account, _workspace, request) =>
        Effect.sync(() => {
          marks.push(request);
        }),
      markAllRead: () => Effect.void,
      reminderSettled: () => Effect.void,
      openItem: () => Effect.void,
    }),
  );

describe("Marking an Inbox item read from the window", () => {
  it.effect("passes a doc comment on by its doc and comment, and refuses ones not uuids", () =>
    Effect.gen(function* () {
      const marks: Array<MarkInboxItemReadRequest> = [];
      yield* Effect.gen(function* () {
        const handlers = yield* makeInboxIpcHandlers;
        const mark = handlers[IpcChannel.markInboxItemRead];
        yield* mark({ accountId, workspaceId, request: { kind: "doc_comment", docId, commentId } });
        for (const request of [
          { kind: "doc_comment", docId: "d-board", commentId },
          { kind: "doc_comment", docId, commentId: "c-1" },
          { kind: "doc_comment", docId },
          { kind: "doc_comment", channelId: docId, messageId: commentId },
          { kind: "comment", docId, commentId },
        ]) {
          yield* mark({ accountId, workspaceId, request });
        }
      }).pipe(Effect.provide(recordingInbox(marks)));
      assert.deepStrictEqual(marks, [{ kind: "doc_comment", docId, commentId }]);
    }),
  );
});
