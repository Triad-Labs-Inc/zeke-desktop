import type { StartedConversation, WorkspaceMember } from "@zeke/db";
import {
  AddConversationPeopleRequest,
  ConversationCandidateList,
  ConversationHidden,
  conversationPeopleLimit,
  FindConversationRequest,
  FoundConversation,
  InvalidWorkspaceRequest,
  OpenedConversation,
  StartConversationRequest,
} from "@zeke/shared";
import { Effect } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { toConversation } from "./channelLists.ts";
import { channelNotFound, Channels } from "./Channels.ts";
import { Conversations } from "./Conversations.ts";
import {
  answerFailures,
  decodeJsonBody,
  decodeSegment,
  privateResponse,
  requireJsonContentType,
} from "./jsonRoutes.ts";
import { signedInMember } from "./signedInRequests.ts";
import {
  tellConversationHidden,
  tellConversationOpened,
  tellConversationPeopleAdded,
} from "./tellRooms.ts";

/**
 * The conversation routes, under `/api/workspaces/<id>`; `workspaceRoutes.ts`
 * hands them every path that starts with `conversations` or
 * `conversation-candidates`. A conversation is a channel row, so its
 * messages and its people's list are the channel routes'
 * (`channels/<channelId>/messages` and `…/members`), and the person's
 * conversations arrive with their channels (`GET channels`). These are the
 * few that only a conversation has:
 *
 * - `GET conversation-candidates`: the people the person may start a
 *   one-to-one with (`ConversationCandidateList`).
 * - `POST conversations/find` with `{ "userIds": […] }`: the conversation
 *   of the person and those people, or `null` (`FoundConversation`).
 * - `POST conversations` with `{ "userIds": […] }`: starts it, or opens the
 *   one they have (`OpenedConversation`). No one else means their notes.
 * - `POST conversations/<channelId>/people` with
 *   `{ "userIds": […], "history": "shared" | "none" }`: makes, or opens, the
 *   conversation of the larger set (`OpenedConversation`).
 * - `POST conversations/<channelId>/hide`, no body: hides it from the
 *   person's own list until its next message (`ConversationHidden`).
 *
 * Checks run in the order of every workspace route: sign-in, then
 * `Workspaces.memberOf`, then for `conversations/<channelId>/…` the channel
 * check (`Channels.accessTo`), then the body (or the JSON content type),
 * then the rules inside the write. A conversation the person is not in, a
 * channel that is not a conversation, and an id that names nothing are the
 * one `ChannelNotFound`, owners and admins included.
 *
 * After every write, the workspace's room hears who must reload what
 * (`tellRooms.ts`).
 */

const encodeCandidates = HttpServerResponse.schemaJson(ConversationCandidateList);
const encodeFound = HttpServerResponse.schemaJson(FoundConversation);
const encodeOpened = HttpServerResponse.schemaJson(OpenedConversation);
const encodeHidden = HttpServerResponse.schemaJson(ConversationHidden);

const peopleRule = `the ids of the other people, each once, at most ${conversationPeopleLimit - 1}`;

const invalidStartRequest = new InvalidWorkspaceRequest({
  message: `Send JSON like { "userIds": ["…"] } with ${peopleRule}; none means your notes.`,
});

const invalidAddRequest = new InvalidWorkspaceRequest({
  message: `Send JSON like { "userIds": ["…"], "history": "shared" | "none" } with ${peopleRule}, and at least one.`,
});

const openedResponse = (opened: StartedConversation) =>
  encodeOpened(
    {
      _tag: "OpenedConversation",
      conversation: toConversation(opened.conversation),
      created: opened.created,
    },
    privateResponse,
  );

/**
 * The channel check for the conversation the path names, after sign-in and
 * membership: a channel that is not a conversation is refused here with the
 * one `ChannelNotFound`, before the body is read.
 */
const conversationAccess = (member: WorkspaceMember, rawChannelId: string) =>
  Effect.gen(function* () {
    const access = yield* (yield* Channels).accessTo(member, rawChannelId);
    if (access.kind !== "conversation") {
      return yield* channelNotFound;
    }
    return access;
  });

/** `GET /api/workspaces/<id>/conversation-candidates`. */
const listCandidates = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const people = yield* (yield* Conversations).candidates(member);
    return yield* encodeCandidates(
      {
        _tag: "ConversationCandidateList",
        people: people.map((person) => ({ _tag: "ConversationCandidate", ...person })),
      },
      privateResponse,
    );
  });

/** `POST /api/workspaces/<id>/conversations/find`. */
const findConversation = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const body = yield* decodeJsonBody(FindConversationRequest, invalidStartRequest);
    const found = yield* (yield* Conversations).find(member, body.userIds);
    return yield* encodeFound(
      { _tag: "FoundConversation", conversation: found === null ? null : toConversation(found) },
      privateResponse,
    );
  });

/** `POST /api/workspaces/<id>/conversations`. */
const startConversation = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const body = yield* decodeJsonBody(StartConversationRequest, invalidStartRequest);
    const started = yield* (yield* Conversations).start(member, body.userIds);
    yield* tellConversationOpened(member);
    return yield* openedResponse(started);
  });

/** `POST /api/workspaces/<id>/conversations/<channelId>/people`. */
const addPeople = (rawWorkspaceId: string, rawChannelId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const access = yield* conversationAccess(member, rawChannelId);
    const body = yield* decodeJsonBody(AddConversationPeopleRequest, invalidAddRequest);
    const added = yield* (yield* Conversations).addPeople(access, body.userIds, body.history);
    yield* tellConversationPeopleAdded(access, added);
    return yield* openedResponse(added);
  });

/** `POST /api/workspaces/<id>/conversations/<channelId>/hide`. */
const hideConversation = (rawWorkspaceId: string, rawChannelId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const access = yield* conversationAccess(member, rawChannelId);
    yield* requireJsonContentType;
    yield* (yield* Conversations).hide(access);
    yield* tellConversationHidden(access);
    return yield* encodeHidden({ _tag: "ConversationHidden" }, privateResponse);
  });

/**
 * The route for `method` and the segments after `/api/workspaces/<id>/`,
 * which start with `conversations` or `conversation-candidates`, with its
 * failures answered, or `undefined` when there is none.
 */
export const routeConversations = (
  method: string,
  workspaceId: string,
  segments: ReadonlyArray<string>,
) => {
  const [collection, item, action, ...rest] = segments;
  if (rest.length > 0) {
    return undefined;
  }
  if (collection === "conversation-candidates") {
    return item === undefined && method === "GET"
      ? answerFailures(listCandidates(workspaceId))
      : undefined;
  }
  if (collection !== "conversations" || method !== "POST") {
    return undefined;
  }
  if (item === undefined) {
    return answerFailures(startConversation(workspaceId));
  }
  if (action === undefined) {
    return item === "find" ? answerFailures(findConversation(workspaceId)) : undefined;
  }
  const channelId = decodeSegment(item);
  if (action === "people") return answerFailures(addPeople(workspaceId, channelId));
  if (action === "hide") return answerFailures(hideConversation(workspaceId, channelId));
  return undefined;
};
