import {
  CreateSpaceDocRequest,
  CreateSpaceRequest,
  Doc,
  DocDetails,
  type DocNotFound,
  docSpacePlacePath,
  MoveDocToSpaceRequest,
  PublishToSpaceRequest,
  SetSpaceMemberRequest,
  SpaceDeleted,
  SpaceDetails,
  spaceDocsPath,
  spaceLeavePath,
  SpaceLeft,
  SpaceList,
  spaceMemberPath,
  spaceMembersPath,
  spacePath,
  SpacePublishImageResult,
  spacePublishImagePath,
  spacePublishPath,
  spacePublishRequestPath,
  type StoragePoolFull,
  UpdateSpaceRequest,
  workspaceSpacesPath,
} from "@zeke/shared";
import type { DocKind } from "@zeke/shared/docRules";
import { Effect, Schema } from "effect";
import {
  docNotAllowed,
  noSuchDoc,
  noSuchSpace,
  noSuchWorkspace,
  spaceLastEditor,
  spaceMemberNotAddable,
  spaceNotAllowed,
  storagePoolFull,
  withPublishRefusalSentence,
} from "../serverRefusals.ts";
import {
  bearer,
  bodylessJsonRequest,
  encodeBody,
  jsonRequest,
  pieceTimeout,
  type ServerApiTransport,
  unexpectedAnswer,
} from "./transport.ts";
import type { DocsCallFailure, SpacesCallFailure } from "./types.ts";

const decodeSpaceList = Schema.decodeUnknownEffect(SpaceList);
const decodeSpaceDetails = Schema.decodeUnknownEffect(SpaceDetails);
const decodeDoc = Schema.decodeUnknownEffect(Doc);
const decodePublishImage = Schema.decodeUnknownEffect(SpacePublishImageResult);
const decodeDocDetails = Schema.decodeUnknownEffect(DocDetails);
const decodeSpaceDeleted = Schema.decodeUnknownEffect(SpaceDeleted);
const decodeSpaceLeft = Schema.decodeUnknownEffect(SpaceLeft);
const encodeCreateSpace = Schema.encodeEffect(CreateSpaceRequest);
const encodeCreateSpaceDoc = Schema.encodeEffect(CreateSpaceDocRequest);
const encodeUpdateSpace = Schema.encodeEffect(UpdateSpaceRequest);
const encodeSetSpaceMember = Schema.encodeEffect(SetSpaceMemberRequest);
const encodeMoveDocToSpace = Schema.encodeEffect(MoveDocToSpaceRequest);
const encodePublishToSpace = Schema.encodeEffect(PublishToSpaceRequest);

/**
 * How long a publish may take: its body holds a whole document (up to
 * `docMaxEncodedBytes`, in base64), and the server seeds the new
 * document's room before it answers.
 */
export const publishToSpaceTimeout = "60 seconds";

/** What a route of one Space can refuse with, besides a role on the workspace and a bad request. */
const spaceRefusals = [
  noSuchWorkspace,
  noSuchSpace,
  spaceNotAllowed,
  spaceLastEditor,
  spaceMemberNotAddable,
];

/** What moving a doc to a Space can refuse with: the doc's refusals, then the Space's. */
const moveRefusals = [noSuchWorkspace, noSuchDoc, docNotAllowed, noSuchSpace, spaceNotAllowed];

/**
 * The Space routes (`packages/shared/src/Spaces.ts`) the desktop uses to
 * browse and create Spaces. The server decides who is in a Space; a Space
 * the person is not in answers `SpaceNotFound`, never a different refusal.
 * A Space's documents come with the docs list (`docsApi.ts`), which holds
 * every doc the person can open.
 */
export interface SpacesApi {
  /** The Spaces the person is in, by name. */
  listSpaces(token: string, workspaceId: string): Effect.Effect<SpaceList, SpacesCallFailure>;
  /** One Space with its members. */
  getSpace(
    token: string,
    workspaceId: string,
    spaceId: string,
  ): Effect.Effect<SpaceDetails, SpacesCallFailure>;
  /** A new Space with the person as its editor and, in the same write, its first members. */
  createSpace(
    token: string,
    workspaceId: string,
    request: typeof CreateSpaceRequest.Type,
  ): Effect.Effect<SpaceDetails, SpacesCallFailure>;
  /** A new prose doc in the Space (editors only). */
  createSpaceDoc(
    token: string,
    workspaceId: string,
    spaceId: string,
    request: typeof CreateSpaceDocRequest.Type,
  ): Effect.Effect<Doc, SpacesCallFailure>;
  /** Renames or describes the Space (editors): a field left out stays. */
  updateSpace(
    token: string,
    workspaceId: string,
    spaceId: string,
    request: typeof UpdateSpaceRequest.Type,
  ): Effect.Effect<SpaceDetails, SpacesCallFailure>;
  /** Deletes the Space; its documents go back to their owners' Private docs. */
  deleteSpace(
    token: string,
    workspaceId: string,
    spaceId: string,
  ): Effect.Effect<SpaceDeleted, SpacesCallFailure>;
  /** Adds a member with a role, or changes a member's role (editors). */
  setSpaceMember(
    token: string,
    workspaceId: string,
    spaceId: string,
    request: typeof SetSpaceMemberRequest.Type,
  ): Effect.Effect<SpaceDetails, SpacesCallFailure>;
  /** Removes another member (editors). */
  removeSpaceMember(
    token: string,
    workspaceId: string,
    spaceId: string,
    userId: string,
  ): Effect.Effect<SpaceDetails, SpacesCallFailure>;
  /** Leaves the Space; refused for its last editor. */
  leaveSpace(
    token: string,
    workspaceId: string,
    spaceId: string,
  ): Effect.Effect<SpaceLeft, SpacesCallFailure>;
  /** Moves a doc of the person's own into a Space where they can edit, or between Spaces. */
  moveDocToSpace(
    token: string,
    workspaceId: string,
    docId: string,
    spaceId: string,
  ): Effect.Effect<DocDetails, DocsCallFailure | SpacesCallFailure>;
  /**
   * Publishes a copy of a document into the Space (editors), under the
   * client's request id: the same id sent again answers the same document,
   * or `DocNotFound` once that document was deleted.
   */
  publishToSpace(
    token: string,
    workspaceId: string,
    spaceId: string,
    request: PublishToSpaceRequest,
  ): Effect.Effect<Doc, SpacesCallFailure | DocNotFound>;
  /**
   * Stages one image of a publish (editors), before the seed that names it
   * is sent: its raw bytes under the publish's request id and the
   * client's slot id for it, nothing else. The same slot sent again
   * answers the same image; a publish already finished stores nothing.
   */
  stageSpacePublishImage(
    token: string,
    workspaceId: string,
    spaceId: string,
    requestId: string,
    slotId: string,
    kind: DocKind,
    bytes: Uint8Array,
  ): Effect.Effect<SpacePublishImageResult, SpacesCallFailure | StoragePoolFull>;
  /**
   * Drops the person's own unfinished publish of `requestId` with every
   * image staged for it, for a publish stopped before its seed was sent.
   * A finished publish is never touched.
   */
  dropSpacePublish(
    token: string,
    workspaceId: string,
    spaceId: string,
    requestId: string,
  ): Effect.Effect<void, SpacesCallFailure>;
}

export const makeSpacesApi = ({ send, sendReadingRefusals }: ServerApiTransport): SpacesApi => ({
  listSpaces: (token, workspaceId) =>
    sendReadingRefusals(
      workspaceSpacesPath(workspaceId),
      { method: "GET", headers: bearer(token) },
      [noSuchWorkspace],
      decodeSpaceList,
    ),

  getSpace: (token, workspaceId, spaceId) =>
    sendReadingRefusals(
      spacePath(workspaceId, spaceId),
      { method: "GET", headers: bearer(token) },
      spaceRefusals,
      decodeSpaceDetails,
    ),

  createSpace: (token, workspaceId, request) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeCreateSpace(request));
      return yield* sendReadingRefusals(
        workspaceSpacesPath(workspaceId),
        jsonRequest("POST", body, bearer(token)),
        [noSuchWorkspace, spaceMemberNotAddable],
        decodeSpaceDetails,
      );
    }),

  createSpaceDoc: (token, workspaceId, spaceId, request) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeCreateSpaceDoc(request));
      return yield* sendReadingRefusals(
        spaceDocsPath(workspaceId, spaceId),
        jsonRequest("POST", body, bearer(token)),
        spaceRefusals,
        decodeDoc,
      );
    }),

  updateSpace: (token, workspaceId, spaceId, request) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeUpdateSpace(request));
      return yield* sendReadingRefusals(
        spacePath(workspaceId, spaceId),
        jsonRequest("PATCH", body, bearer(token)),
        spaceRefusals,
        decodeSpaceDetails,
      );
    }),

  deleteSpace: (token, workspaceId, spaceId) =>
    sendReadingRefusals(
      spacePath(workspaceId, spaceId),
      bodylessJsonRequest("DELETE", bearer(token)),
      spaceRefusals,
      decodeSpaceDeleted,
    ),

  setSpaceMember: (token, workspaceId, spaceId, request) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeSetSpaceMember(request));
      return yield* sendReadingRefusals(
        spaceMembersPath(workspaceId, spaceId),
        jsonRequest("POST", body, bearer(token)),
        spaceRefusals,
        decodeSpaceDetails,
      );
    }),

  removeSpaceMember: (token, workspaceId, spaceId, userId) =>
    sendReadingRefusals(
      spaceMemberPath(workspaceId, spaceId, userId),
      bodylessJsonRequest("DELETE", bearer(token)),
      spaceRefusals,
      decodeSpaceDetails,
    ),

  leaveSpace: (token, workspaceId, spaceId) =>
    sendReadingRefusals(
      spaceLeavePath(workspaceId, spaceId),
      bodylessJsonRequest("POST", bearer(token)),
      spaceRefusals,
      decodeSpaceLeft,
    ),

  moveDocToSpace: (token, workspaceId, docId, spaceId) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodeMoveDocToSpace({ spaceId }));
      return yield* sendReadingRefusals(
        docSpacePlacePath(workspaceId, docId),
        jsonRequest("PUT", body, bearer(token)),
        moveRefusals,
        decodeDocDetails,
      );
    }),

  publishToSpace: (token, workspaceId, spaceId, request) =>
    Effect.gen(function* () {
      const body = yield* encodeBody(encodePublishToSpace(request));
      return yield* sendReadingRefusals(
        spacePublishPath(workspaceId, spaceId),
        { ...jsonRequest("POST", body, bearer(token)), timeout: publishToSpaceTimeout },
        [...spaceRefusals, noSuchDoc],
        decodeDoc,
        withPublishRefusalSentence,
      );
    }),

  stageSpacePublishImage: (token, workspaceId, spaceId, requestId, slotId, kind, bytes) =>
    sendReadingRefusals(
      spacePublishImagePath(workspaceId, spaceId, requestId, slotId, kind),
      {
        method: "POST",
        headers: { "content-type": "application/octet-stream", ...bearer(token) },
        body: bytes,
        // Up to `docImageMaxBytes` in one request, as long as a file's piece.
        timeout: pieceTimeout,
      },
      [...spaceRefusals, storagePoolFull],
      decodePublishImage,
    ),

  dropSpacePublish: (token, workspaceId, spaceId, requestId) =>
    send(
      spacePublishRequestPath(workspaceId, spaceId, requestId),
      bodylessJsonRequest("DELETE", bearer(token)),
    ).pipe(
      Effect.flatMap(({ status }) =>
        status === 204 || status === 200 ? Effect.void : Effect.fail(unexpectedAnswer),
      ),
    ),
});
