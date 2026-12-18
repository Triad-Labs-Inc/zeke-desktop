import {
  type InboxCursor,
  type InboxFilter,
  InboxItemRead,
  InboxMarkedAllRead,
  InboxPage,
  MarkInboxItemReadRequest,
  workspaceInboxMarkAllReadPath,
  workspaceInboxPath,
  workspaceInboxReadPath,
} from "@zeke/shared";
import { Effect, Schema } from "effect";
import { desktopDocKinds } from "../../desktopDocKinds.ts";
import { noSuchChannel, noSuchMessage, noSuchWorkspace } from "../serverRefusals.ts";
import {
  bearer,
  bodylessJsonRequest,
  encodeBody,
  jsonRequest,
  type ServerApiTransport,
} from "./transport.ts";
import type { ThreadCallFailure, WorkspaceCallFailure } from "./types.ts";

const decodeInboxPage = Schema.decodeUnknownEffect(InboxPage);
const decodeInboxItemRead = Schema.decodeUnknownEffect(InboxItemRead);
const decodeInboxMarkedAllRead = Schema.decodeUnknownEffect(InboxMarkedAllRead);
const encodeMarkInboxItemRead = Schema.encodeEffect(MarkInboxItemReadRequest);

/** What a page of the Inbox asks for (see `workspaceInboxPath`). */
export interface InboxQuery {
  readonly filter: InboxFilter;
  readonly unreadsOnly: boolean;
  readonly limit: number;
  readonly before?: InboxCursor | undefined;
}

export interface InboxApi {
  /**
   * A page of the token's person's Inbox in the workspace, at
   * `GET …/workspaces/<workspaceId>/inbox`, newest activity first.
   */
  inbox(
    token: string,
    workspaceId: string,
    query: InboxQuery,
  ): Effect.Effect<InboxPage, WorkspaceCallFailure>;

  /**
   * Marks one Inbox item read, at `POST …/inbox/read`. A 404
   * `ChannelNotFound` is a channel the person may not see now;
   * `MessageNotFound`, an item that is not theirs there.
   */
  markInboxItemRead(
    token: string,
    workspaceId: string,
    request: MarkInboxItemReadRequest,
  ): Effect.Effect<InboxItemRead, ThreadCallFailure>;

  /** "Mark all read", at `POST …/inbox/mark-all-read`. */
  markAllInboxRead(
    token: string,
    workspaceId: string,
  ): Effect.Effect<InboxMarkedAllRead, WorkspaceCallFailure>;
}

export const makeInboxApi = ({ sendReadingRefusals }: ServerApiTransport): InboxApi => ({
  inbox: (token, workspaceId, query) =>
    sendReadingRefusals(
      workspaceInboxPath(workspaceId, {
        filter: query.filter,
        unreadsOnly: query.unreadsOnly,
        // This build shows doc comment and doc public link items, so it asks for them.
        includeDocs: true,
        includePublicDocLinks: true,
        kinds: desktopDocKinds,
        limit: query.limit,
        ...(query.before === undefined ? {} : { before: query.before }),
      }),
      { method: "GET", headers: bearer(token) },
      [noSuchWorkspace],
      decodeInboxPage,
    ),

  markInboxItemRead: (token, workspaceId, request) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(
        encodeMarkInboxItemRead(
          request.kind === "doc_comment"
            ? { ...request, includePublicDocLinks: true }
            : request.kind === "doc_public_link"
              ? { ...request, includeDocs: true }
              : { ...request, includeDocs: true, includePublicDocLinks: true },
        ),
      );
      return yield* sendReadingRefusals(
        workspaceInboxReadPath(workspaceId),
        jsonRequest("POST", body, bearer(token)),
        [noSuchWorkspace, noSuchChannel, noSuchMessage],
        decodeInboxItemRead,
      );
    }),

  markAllInboxRead: (token, workspaceId) =>
    sendReadingRefusals(
      workspaceInboxMarkAllReadPath(workspaceId, {
        includeDocs: true,
        includePublicDocLinks: true,
        kinds: desktopDocKinds,
      }),
      bodylessJsonRequest("POST", bearer(token)),
      [noSuchWorkspace],
      decodeInboxMarkedAllRead,
    ),
});
