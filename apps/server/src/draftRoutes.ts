import type { MessageDraftDetails } from "@zeke/db";
import {
  InvalidWorkspaceRequest,
  type MessageDraft,
  MessageDraftEnded,
  MessageDraftId,
  MessageDraftSaved,
  MessageDraftsList,
  messageMaxLength,
  SaveMessageDraftRequest,
} from "@zeke/shared/Server";
import { maxMentionedPeople } from "@zeke/shared/mentionTokens";
import { formatCharacterCount } from "@zeke/shared/messageText";
import { ByteSize, DateTime, Effect, Schema } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { wireConversationSlackPeople } from "./channelLists.ts";
import {
  answerFailures,
  decodeJsonBody,
  decodeSegment,
  privateResponse,
  requireJsonContentType,
} from "./jsonRoutes.ts";
import { MessageDrafts } from "./MessageDrafts.ts";
import { signedInAccess, signedInMember } from "./signedInRequests.ts";
import { tellMessageDraftChanged } from "./tellOwnRooms.ts";

/**
 * The routes of a person's own drafts (`MessageDrafts.ts` in `@zeke/shared`
 * says what each answers and why a sent draft never comes back):
 *
 * - `GET /api/workspaces/<id>/drafts`: answers `MessageDraftsList`, whole.
 * - `PUT …/channels/<channelId>/drafts/<draftId>` with
 *   `SaveMessageDraftRequest`: answers `MessageDraftSaved`, or
 *   `MessageDraftEnded` for a text with nothing in it and for a draft sent
 *   or deleted before. An id that is a draft of another box is 400
 *   `InvalidWorkspaceRequest`, a place they may not write in 403
 *   `WorkspaceActionNotAllowed`, one draft too many 409
 *   `MessageDraftLimitReached`.
 * - `DELETE /api/workspaces/<id>/drafts/<draftId>`: answers
 *   `MessageDraftEnded`.
 *
 * Every write needs `content-type: application/json` and tells the person's
 * own connections `MessageDraftChanged`; nobody else hears of a draft.
 */

const encodeMessageDraftsList = HttpServerResponse.schemaJson(MessageDraftsList);
const encodeMessageDraftSaved = HttpServerResponse.schemaJson(MessageDraftSaved);
const encodeMessageDraftEnded = HttpServerResponse.schemaJson(MessageDraftEnded);

/**
 * The most body bytes a draft may take: a message's 60,000
 * (`maxMessageBodySize` in `messageRoutes.ts`), and 50 picked people with an
 * id and a name of 500 characters, each six bytes at most in JSON: 300,000.
 */
const maxDraftBodySize = ByteSize.kibibytes(384);

const invalidSaveRequest = new InvalidWorkspaceRequest({
  message: `Send JSON like { "text": "…" } with a text of at most ${formatCharacterCount(messageMaxLength)} characters that holds no NUL character or lone surrogate. For a thread's draft, add "parentMessageId": "<uuid>". For the people picked in it, add "picked": [{ "userId": "…", "name": "…" }], at most ${maxMentionedPeople}.`,
});

const invalidDraftId = new InvalidWorkspaceRequest({
  message: "Name the draft by the uuid its device gave it.",
});

const isDraftId = Schema.is(MessageDraftId);

/**
 * The draft id of a path, in the lower case Postgres answers it in. Checked
 * with the Schema that answers it: Postgres also takes uuids of no known
 * version, which could then never be answered.
 */
const readDraftId = (draftId: string) =>
  isDraftId(draftId) ? Effect.succeed(draftId.toLowerCase()) : Effect.fail(invalidDraftId);

const toWireDraft = (draft: MessageDraftDetails): MessageDraft => ({
  _tag: "MessageDraft",
  id: draft.id,
  channelId: draft.channelId,
  channelKind: draft.channelKind,
  channelName: draft.channelName,
  channelVisibility: draft.channelVisibility,
  people: draft.people,
  slackPeople: wireConversationSlackPeople(draft.slackPeople),
  parentMessageId: draft.parentMessageId,
  text: draft.text,
  picked: draft.picked,
  updatedAt: DateTime.fromDateUnsafe(draft.updatedAt),
});

/** `GET /api/workspaces/<id>/drafts`. */
const listDrafts = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const drafts = yield* (yield* MessageDrafts).list(member);
    return yield* encodeMessageDraftsList(
      { _tag: "MessageDraftsList", drafts: drafts.map(toWireDraft) },
      privateResponse,
    );
  });

/** `PUT /api/workspaces/<id>/channels/<channelId>/drafts/<draftId>`. */
const saveDraft = (rawWorkspaceId: string, rawChannelId: string, rawDraftId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInAccess(rawWorkspaceId, rawChannelId);
    const draftId = yield* readDraftId(rawDraftId);
    const body = yield* decodeJsonBody(SaveMessageDraftRequest, invalidSaveRequest, {
      maxBodySize: maxDraftBodySize,
    });
    const updatedAt = yield* (yield* MessageDrafts).save(access, {
      draftId,
      parentMessageId: body.parentMessageId ?? null,
      text: body.text,
      picked: body.picked ?? [],
    });
    yield* tellMessageDraftChanged(access, draftId, updatedAt);
    return updatedAt === null
      ? yield* encodeMessageDraftEnded({ _tag: "MessageDraftEnded", draftId }, privateResponse)
      : yield* encodeMessageDraftSaved(
          {
            _tag: "MessageDraftSaved",
            draftId,
            updatedAt: DateTime.fromDateUnsafe(updatedAt),
          },
          privateResponse,
        );
  });

/** `DELETE /api/workspaces/<id>/drafts/<draftId>`. */
const deleteDraft = (rawWorkspaceId: string, rawDraftId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    yield* requireJsonContentType;
    const draftId = yield* readDraftId(rawDraftId);
    yield* (yield* MessageDrafts).remove(member, draftId);
    yield* tellMessageDraftChanged(member, draftId, null);
    return yield* encodeMessageDraftEnded({ _tag: "MessageDraftEnded", draftId }, privateResponse);
  });

/**
 * The route for `method` on `/api/workspaces/<id>/drafts` and the paths
 * under it (`draftPath`, not yet decoded), or `undefined`.
 */
export const routeWorkspaceDrafts = (
  method: string,
  rawWorkspaceId: string,
  draftPath: ReadonlyArray<string>,
) => {
  const [draftId, ...rest] = draftPath;
  if (rest.length > 0) {
    return undefined;
  }
  if (draftId === undefined) {
    return method === "GET" ? answerFailures(listDrafts(rawWorkspaceId)) : undefined;
  }
  return method === "DELETE"
    ? answerFailures(deleteDraft(rawWorkspaceId, decodeSegment(draftId)))
    : undefined;
};

/** The route for `method` on `…/channels/<channelId>/drafts/<draftId>`, or `undefined`. */
export const routeChannelDraft = (
  method: string,
  rawWorkspaceId: string,
  rawChannelId: string,
  draftPath: ReadonlyArray<string>,
) => {
  const [draftId, ...rest] = draftPath;
  return method === "PUT" && draftId !== undefined && rest.length === 0
    ? answerFailures(saveDraft(rawWorkspaceId, rawChannelId, decodeSegment(draftId)))
    : undefined;
};
