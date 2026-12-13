import type { DocAccess, DocVersionSummaryRow, WorkspaceMember } from "@zeke/db";
import {
  collectDocImageIdsFromYjsUpdate,
  collectDocLinkPreviewUrlsFromYjsUpdate,
  rewriteDocImageIdsInYjsUpdate,
  stripCommentMarksFromYjsUpdate,
} from "@zeke/doc-format";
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
import { DocMedia } from "./DocMedia.ts";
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
 *
 * A copy owns its images: each image the version names is copied, row and
 * bytes, under a new id (`DocMedia.copyImages`, counted toward the pool),
 * and the copy's text names the new ids. A copy that cannot get its
 * images (the pool is full, the store fails) is never left half made: the
 * new doc is deleted (its image rows then go to the sweep) and the copy
 * answers that refusal. The link previews the version names that the
 * original lists are listed on the copy too, best effort, so their cards
 * still show.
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

/**
 * Deletes a version's copy that could not be finished: never leave a
 * blank or half-made doc behind. Its room may have stored a seed after
 * all, so it is wiped, but only once the doc is gone, or the doc would
 * stay pointing at an empty room. Never fails; a failure is logged.
 */
const removeCopy = (member: WorkspaceMember, docId: string) =>
  Effect.gen(function* () {
    const deleted = yield* (yield* Docs).delete(member, docId).pipe(
      Effect.as(true),
      Effect.catch(() =>
        Effect.logWarning("A version copy could not be removed after it failed.").pipe(
          Effect.as(false),
        ),
      ),
    );
    if (deleted) {
      yield* (yield* DocRooms).docDeleted(docId);
    }
  });

/**
 * The copy's images and link previews: the images the version names
 * copied into the new doc under new ids, and the copy's text naming
 * them; the previews it names listed on it. The new doc's stored format
 * rises to the version's, so its room never holds text in a newer format
 * than Postgres says (the projection would refuse it) and an app that
 * cannot read it opens the copy read-only. Answers the text to seed and
 * the new doc's stored format.
 */
const copyMedia = (
  member: WorkspaceMember,
  source: DocAccess,
  copy: { readonly id: string; readonly formatVersion: number },
  read: {
    readonly stripped: Uint8Array;
    readonly imageIds: ReadonlyArray<string>;
    readonly previewUrls: ReadonlyArray<string>;
    readonly formatVersion: number;
  },
) =>
  Effect.gen(function* () {
    if (
      read.imageIds.length === 0 &&
      read.previewUrls.length === 0 &&
      read.formatVersion <= copy.formatVersion
    ) {
      return { update: read.stripped, formatVersion: copy.formatVersion };
    }
    const docs = yield* Docs;
    const target = yield* docs.accessOf(member, copy.id);
    const docMedia = yield* DocMedia;
    const images =
      read.imageIds.length === 0
        ? undefined
        : yield* docMedia.copyImages(source, target, read.imageIds);
    const previews = yield* docMedia.copyLinkPreviews(source, target, read.previewUrls);
    // Throws only on bytes a Y.Doc cannot apply, which were applied above.
    const update =
      images === undefined
        ? read.stripped
        : yield* Effect.try({
            try: () => rewriteDocImageIdsInYjsUpdate(read.stripped, images.imageIds),
            catch: () => unreadableVersion,
          });
    const formatVersion = Math.max(
      target.formatVersion,
      images?.formatVersion ?? target.formatVersion,
      previews.formatVersion,
    );
    if (read.formatVersion <= formatVersion) {
      return { update, formatVersion };
    }
    const raised = yield* docs.raiseFormat(target, read.formatVersion);
    return { update, formatVersion: raised.formatVersion };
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
    const read = yield* Effect.try({
      try: () => ({
        stripped: stripCommentMarksFromYjsUpdate(version.snapshot),
        imageIds: collectDocImageIdsFromYjsUpdate(version.snapshot),
        previewUrls: collectDocLinkPreviewUrlsFromYjsUpdate(version.snapshot),
      }),
      catch: () => unreadableVersion,
    });
    const created = yield* docs.create(member, {
      title: copyTitleOf(version.title),
      folderId: null,
    });
    const media = yield* copyMedia(member, access, created, {
      ...read,
      formatVersion: version.formatVersion,
    }).pipe(Effect.tapError(() => removeCopy(member, created.id)));
    const seeded = yield* (yield* DocRooms)
      .seedSnapshot({
        workspaceId: member.workspaceId,
        docId: created.id,
        formatVersion: media.formatVersion,
        update: media.update,
      })
      .pipe(Effect.catch(() => Effect.succeed(false)));
    if (!seeded) {
      yield* removeCopy(member, created.id);
      return yield* liveUnavailable;
    }
    // A new Private doc: only its owner's list changed.
    yield* tellDocsChanged(member.workspaceId, [member.userId]);
    return yield* encodeDoc(
      toDoc({ ...created, formatVersion: media.formatVersion }),
      privateResponse,
    );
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
