import {
  CreateSpaceDocRequest,
  CreateSpaceRequest,
  Doc,
  SpaceDetails,
  spaceDocsPath,
  SpaceList,
  spacePath,
  workspaceSpacesPath,
} from "@zeke/shared";
import { Effect, Schema } from "effect";
import {
  noSuchSpace,
  noSuchWorkspace,
  spaceLastEditor,
  spaceMemberNotAddable,
  spaceNotAllowed,
} from "../serverRefusals.ts";
import { bearer, encodeBody, jsonRequest, type ServerApiTransport } from "./transport.ts";
import type { SpacesCallFailure } from "./types.ts";

const decodeSpaceList = Schema.decodeUnknownEffect(SpaceList);
const decodeSpaceDetails = Schema.decodeUnknownEffect(SpaceDetails);
const decodeDoc = Schema.decodeUnknownEffect(Doc);
const encodeCreateSpace = Schema.encodeEffect(CreateSpaceRequest);
const encodeCreateSpaceDoc = Schema.encodeEffect(CreateSpaceDocRequest);

/** What a route of one Space can refuse with, besides a role on the workspace and a bad request. */
const spaceRefusals = [
  noSuchWorkspace,
  noSuchSpace,
  spaceNotAllowed,
  spaceLastEditor,
  spaceMemberNotAddable,
];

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
}

export const makeSpacesApi = ({ sendReadingRefusals }: ServerApiTransport): SpacesApi => ({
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
});
