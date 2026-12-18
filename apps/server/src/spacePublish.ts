import type { DocSummary, SpaceAccess, WorkspaceMember } from "@zeke/db";
import { Doc, InvalidWorkspaceRequest, PublishToSpaceRequest } from "@zeke/shared";
import { canEditWithDocRole, normalizeDocTitle } from "@zeke/shared/docRules";
import { Effect, Schema } from "effect";
import { HttpServerError, RequestParseError } from "effect/http/HttpServerError";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Auth } from "./Auth.ts";
import { DocRooms } from "./DocRooms.ts";
import { docNotFound } from "./Docs.ts";
import { readSeed, seededCreateMaxBodySize, seedTooLarge } from "./docSeeding.ts";
import { docKindFormatOf } from "./docs/docKindFormats.ts";
import { toDoc } from "./docWire.ts";
import { privateResponse, requireJsonContentType } from "./jsonRoutes.ts";
import { liveUnavailable } from "./Rooms.ts";
import { invalidTitle, spaceActionNotAllowed, Spaces } from "./Spaces.ts";
import { tellDocsChanged } from "./tellRooms.ts";

/**
 * `POST /api/workspaces/<id>/spaces/<spaceId>/publish`
 * (`SpacePublishes.ts` in `@zeke/shared`): a copy of a document, of any
 * kind, published into a Space under a request id its client made. The
 * steps and what a retry picks up are at the top of `spacePublishes.ts` in
 * `@zeke/db`; in short:
 *
 * 1. The `edit` role is checked, then the title and the seed are read
 *    (`readSeed`), so a viewer's seed is never decoded, and a bad title or
 *    a document over the size limit is refused before anything is created.
 * 2. The publish is started, or found: its doc id comes from our row.
 * 3. That id's room is seeded (`DocRooms.seedSnapshot`). A room that
 *    refuses already holds a state: this publish's own, from a try that
 *    stopped after seeding, when its copy (`readSnapshot`) is this doc's.
 * 4. The publish is finished from the room's copy: the role is checked
 *    again, and the doc and its readable copy appear in the Space in one
 *    transaction, so search finds it before anyone opens it.
 *
 * A step that fails drops the publish and wipes its room, so nothing shows
 * in the Space and a retry starts over. A request stopped outright (the
 * Worker gone) leaves its unfinished publish for a retry to pick up.
 */

const encodeDoc = HttpServerResponse.schemaJson(Doc);

const invalidPublishRequest = new InvalidWorkspaceRequest({
  message:
    'Send JSON like { "requestId": "<uuid>", "kind": "sheets", "title": "…", "seed": { "snapshot": "<base64>" } }; the title is optional.',
});

const decodePublishRequest = Schema.decodeUnknownEffect(PublishToSpaceRequest);

/** Whether reading a body failed because it was over its `MaxBodySize`. */
const isBodyTooLarge = (error: unknown) =>
  error instanceof HttpServerError &&
  error.reason instanceof RequestParseError &&
  error.reason.reason === "BodyTooLarge";

/**
 * The publish body. One over the seeded-create limit can only carry a
 * document over the size limit, so it is answered as one, never as a bad
 * request.
 */
const readPublishBody = Effect.gen(function* () {
  yield* requireJsonContentType;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const raw = yield* request.text.pipe(
    Effect.provideService(HttpServerRequest.MaxBodySize, seededCreateMaxBodySize),
    Effect.mapError((error) => (isBodyTooLarge(error) ? seedTooLarge : invalidPublishRequest)),
  );
  const parsed = yield* Effect.try({
    try: (): unknown => JSON.parse(raw),
    catch: () => invalidPublishRequest,
  });
  return yield* decodePublishRequest(parsed).pipe(Effect.mapError(() => invalidPublishRequest));
});

/**
 * Publishes `body` into the Space `access` names, as the steps at the top
 * of this file say, and answers the doc as its publisher sees it.
 */
export const publishToSpace = (
  member: WorkspaceMember,
  access: SpaceAccess,
  body: PublishToSpaceRequest,
) =>
  Effect.gen(function* () {
    // The route checks this too; here for callers that skip the route.
    if (!canEditWithDocRole(access.spaceRole)) {
      return yield* spaceActionNotAllowed;
    }
    // Checked again when the publish finishes; first here, so a bad title
    // never leaves a seeded room behind.
    if (normalizeDocTitle(body.title ?? "") === null) {
      return yield* invalidTitle;
    }
    const read = yield* readSeed(body.kind, body.seed);
    const spaces = yield* Spaces;
    const docRooms = yield* DocRooms;
    const started = yield* spaces.startPublish(access, {
      requestId: body.requestId,
      kind: body.kind,
    });
    if (started.abandonedDocIds.length > 0) {
      yield* docRooms.inBackground(
        Effect.forEach(started.abandonedDocIds, (docId) => docRooms.docDeleted(docId), {
          discard: true,
        }),
      );
    }
    if (started.kind === "finished") {
      return started.doc ?? (yield* docNotFound);
    }
    const docId = started.docId;

    // Only failures: a request stopped outright leaves the publish for a retry.
    const giveUp = <E>(error: E) =>
      Effect.gen(function* () {
        const dropped = yield* spaces
          .dropPublish(access, { requestId: body.requestId, docId })
          .pipe(Effect.orElseSucceed(() => "unknown" as const));
        // A finished publish's room is its doc's; one still recorded is a retry's.
        if (dropped === "dropped" || dropped === "gone") {
          yield* docRooms.docDeleted(docId);
        }
        return yield* Effect.fail(error);
      });

    yield* docRooms
      .seedSnapshot({
        workspaceId: member.workspaceId,
        docId,
        formatVersion: read.formatVersion,
        update: read.update,
        kind: body.kind,
      })
      .pipe(Effect.catch(giveUp));
    // Whether the room took this seed or an earlier try's, its copy is
    // what the doc starts from and what search reads.
    const snapshot = yield* docRooms.readSnapshot(docId).pipe(Effect.catch(giveUp));
    if (
      snapshot === null ||
      snapshot.workspaceId !== member.workspaceId ||
      snapshot.docId !== docId ||
      snapshot.kind !== body.kind
    ) {
      return yield* giveUp(liveUnavailable);
    }
    const blocks = docKindFormatOf(snapshot.kind).readBlocks(snapshot.update);
    if (blocks === null) {
      return yield* giveUp(liveUnavailable);
    }
    const finished = yield* spaces
      .finishPublish(access, {
        requestId: body.requestId,
        docId,
        kind: body.kind,
        ...(body.title === undefined ? {} : { title: body.title }),
        formatVersion: snapshot.formatVersion,
        blocks,
        editedAt: new Date(snapshot.updatedAt),
        editedByUserId: snapshot.lastEditedBy,
        snapshot: snapshot.update,
      })
      .pipe(Effect.catch(giveUp));
    yield* tellDocsChanged(member.workspaceId, finished.affectedUserIds);
    return finished.doc satisfies DocSummary;
  });

/** `POST /api/workspaces/<id>/spaces/<spaceId>/publish`, routed by `spaceRoutes.ts`. */
export const publishToSpaceRoute = (rawWorkspaceId: string, rawSpaceId: string) =>
  Effect.gen(function* () {
    const user = yield* (yield* Auth).currentUser;
    const { member, access } = yield* (yield* Spaces).accessForUser(
      user,
      rawWorkspaceId,
      rawSpaceId,
    );
    // Checked again when the publish starts and when it finishes; first
    // here so a viewer never has a seed read.
    if (!canEditWithDocRole(access.spaceRole)) {
      return yield* spaceActionNotAllowed;
    }
    const body = yield* readPublishBody;
    const doc = yield* publishToSpace(member, access, body);
    return yield* encodeDoc(toDoc(doc), privateResponse);
  });
