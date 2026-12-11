import type { DocVersionSummaryRow } from "@zeke/db";
import { stripCommentMarksFromYjsUpdate } from "@zeke/doc-format";
import {
  Doc,
  DocVersionDetail,
  DocVersionList,
  type DocVersionSummary,
  InvalidWorkspaceRequest,
} from "@zeke/shared";
import { docFormatVersion, docTitleMaxLength } from "@zeke/shared/docRules";
import { DateTime, Effect } from "effect";
import { Base64 } from "effect/encoding";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { DocRooms } from "./DocRooms.ts";
import { Docs } from "./Docs.ts";
import { toDoc } from "./docWire.ts";
import {
  answerFailures,
  decodeSegment,
  privateResponse,
  requireJsonContentType,
} from "./jsonRoutes.ts";
import { liveUnavailable } from "./Rooms.ts";
import { signedInMember } from "./signedInRequests.ts";
import { tellDocsChanged } from "./tellRooms.ts";

/**
 * The routes of one doc's kept versions, under
 * `/api/workspaces/<id>/docs/<docId>` (the paths are in `DocVersions.ts`
 * of `@zeke/shared`):
 *
 * - `GET versions`: the doc's versions, newest first, without their state.
 * - `GET versions/<versionId>`: one version with its Yjs state in base64.
 * - `POST versions/<versionId>/copy`: opens the version as a brand-new
 *   Private doc of the caller's own.
 *
 * Only those who may edit the doc may use them: an older version can hold
 * text removed before the doc was shared, so a viewer or commenter gets
 * `DocActionNotAllowed`, and everyone else `DocNotFound`, as for the doc
 * itself. Nothing
 * here writes to the live doc or its room: a copy creates a new doc
 * (`Docs.create`, the same check as `POST docs`) and seeds only that new
 * doc's empty room (`DocRooms.seedSnapshot`, which refuses any room that
 * already holds state). The copy keeps every node and mark of the version
 * but its comment marks: its comments stay with the original doc.
 */

const encodeDoc = HttpServerResponse.schemaJson(Doc);
const encodeDocVersionList = HttpServerResponse.schemaJson(DocVersionList);
const encodeDocVersionDetail = HttpServerResponse.schemaJson(DocVersionDetail);

const unknownFormat = new InvalidWorkspaceRequest({
  message: "This version was saved in a newer doc format than this server knows.",
});

const unreadableVersion = new InvalidWorkspaceRequest({
  message: "This version could not be read.",
});

const copySuffix = " (copy)";

/**
 * The title of a version's copy: `<title> (copy)`, or `Untitled (copy)`
 * for an empty one, with the title cut by Unicode code points so the
 * whole stays within `docTitleMaxLength`.
 */
export const copyTitleOf = (title: string): string => {
  const base = title.trim() === "" ? "Untitled" : title.trim();
  const room = docTitleMaxLength - Array.from(copySuffix).length;
  return `${Array.from(base).slice(0, room).join("").trimEnd()}${copySuffix}`;
};

const summaryFields = (version: DocVersionSummaryRow) => ({
  id: version.id,
  docId: version.docId,
  versionNumber: version.versionNumber,
  title: version.title,
  formatVersion: version.formatVersion,
  createdAt: DateTime.fromDateUnsafe(version.createdAt),
});

const toSummary = (version: DocVersionSummaryRow): DocVersionSummary => ({
  _tag: "DocVersionSummary",
  ...summaryFields(version),
});

/** Sign-in, membership, then the doc check for the doc the path names. */
const signedInDocAccess = (rawWorkspaceId: string, rawDocId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const access = yield* (yield* Docs).accessOf(member, rawDocId);
    return { member, access };
  });

/** `GET /api/workspaces/<id>/docs/<docId>/versions`. */
const listVersions = (rawWorkspaceId: string, rawDocId: string) =>
  Effect.gen(function* () {
    const { access } = yield* signedInDocAccess(rawWorkspaceId, rawDocId);
    const versions = yield* (yield* Docs).listVersions(access);
    return yield* encodeDocVersionList(
      { _tag: "DocVersionList", versions: versions.map(toSummary) },
      privateResponse,
    );
  });

/** `GET /api/workspaces/<id>/docs/<docId>/versions/<versionId>`. */
const readVersion = (rawWorkspaceId: string, rawDocId: string, rawVersionId: string) =>
  Effect.gen(function* () {
    const { access } = yield* signedInDocAccess(rawWorkspaceId, rawDocId);
    const version = yield* (yield* Docs).getVersion(access, rawVersionId);
    return yield* encodeDocVersionDetail(
      {
        _tag: "DocVersionDetail",
        ...summaryFields(version),
        snapshot: Base64.encode(version.snapshot),
      },
      privateResponse,
    );
  });

/** `POST /api/workspaces/<id>/docs/<docId>/versions/<versionId>/copy`. */
const copyVersion = (rawWorkspaceId: string, rawDocId: string, rawVersionId: string) =>
  Effect.gen(function* () {
    const { member, access } = yield* signedInDocAccess(rawWorkspaceId, rawDocId);
    yield* requireJsonContentType;
    const docs = yield* Docs;
    const version = yield* docs.getVersion(access, rawVersionId);
    if (version.formatVersion > docFormatVersion) {
      return yield* unknownFormat;
    }
    // Throws only on bytes a Y.Doc cannot apply; retrying would not help.
    const update = yield* Effect.try({
      try: () => stripCommentMarksFromYjsUpdate(version.snapshot),
      catch: () => unreadableVersion,
    });
    const created = yield* docs.create(member, {
      title: copyTitleOf(version.title),
      folderId: null,
    });
    const docRooms = yield* DocRooms;
    const seeded = yield* docRooms
      .seedSnapshot({
        workspaceId: member.workspaceId,
        docId: created.id,
        formatVersion: version.formatVersion,
        update,
      })
      .pipe(Effect.catch(() => Effect.succeed(false)));
    if (!seeded) {
      // Never leave a blank doc behind; the room may have stored it after all.
      // Wipe the room only once the doc is gone, or the doc would stay
      // pointing at an empty room.
      const deleted = yield* docs.delete(member, created.id).pipe(
        Effect.as(true),
        Effect.catch(() =>
          Effect.logWarning("A version copy could not be removed after its seed failed.").pipe(
            Effect.as(false),
          ),
        ),
      );
      if (deleted) {
        yield* docRooms.docDeleted(created.id);
      }
      return yield* liveUnavailable;
    }
    // A new Private doc: only its owner's list changed.
    yield* tellDocsChanged(member.workspaceId, [member.userId]);
    return yield* encodeDoc(toDoc(created), privateResponse);
  });

/**
 * The route for `rest`, the segments after `docs/<docId>/versions`, with
 * its failures answered, or `undefined` when there is none.
 */
export const routeDocVersions = (
  method: string,
  workspaceId: string,
  docId: string,
  rest: ReadonlyArray<string>,
) => {
  const [rawVersionId, action, ...more] = rest;
  if (rawVersionId === undefined) {
    return method === "GET" ? answerFailures(listVersions(workspaceId, docId)) : undefined;
  }
  if (more.length > 0) {
    return undefined;
  }
  const versionId = decodeSegment(rawVersionId);
  if (action === undefined) {
    return method === "GET"
      ? answerFailures(readVersion(workspaceId, docId, versionId))
      : undefined;
  }
  if (action === "copy") {
    return method === "POST"
      ? answerFailures(copyVersion(workspaceId, docId, versionId))
      : undefined;
  }
  return undefined;
};
