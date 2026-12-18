import type { WorkspaceMember } from "@zeke/db";
import { type DocSeed, InvalidWorkspaceRequest } from "@zeke/shared";
import {
  type DocKind,
  docKinds,
  docStartFormatVersion,
  newestDocFormatVersionOf,
} from "@zeke/shared/docRules";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import { ByteSize, Effect, Result } from "effect";
import { Base64 } from "effect/encoding";
import { DocRooms } from "./DocRooms.ts";
import { Docs } from "./Docs.ts";
import { docKindFormatOf } from "./docs/docKindFormats.ts";
import { liveUnavailable } from "./Rooms.ts";

/**
 * Starting a brand-new document from a given state rather than empty: a
 * kept version's copy (`docVersionRoutes.ts`) and a create with a seed
 * (`docRoutes.ts`, `spaceRoutes.ts`). The state goes to the new doc's
 * empty room only (`DocRooms.seedSnapshot`, which refuses any room that
 * already holds state), read by the doc's kind (`docKindFormats.ts`). A
 * new doc that could not be started is deleted, never left blank or half
 * made.
 */

/**
 * The largest body of a create that may carry a seed: a whole doc in
 * base64, with room for the rest of the JSON.
 */
export const seededCreateMaxBodySize = ByteSize.bytes(
  Math.ceil(docMaxEncodedBytes / 3) * 4 + 16 * 1024,
);

const invalidSeed = new InvalidWorkspaceRequest({
  message:
    "The seed could not be read: send a document's whole state in base64, in a format this server knows for its kind, without images or link previews.",
});

/** A seed as the new doc's room takes it. */
export interface ReadSeed {
  readonly update: Uint8Array;
  readonly formatVersion: number;
}

/**
 * The seed of a new doc of `kind`, read and checked before the doc is
 * created: a non-empty Yjs state of at most `docMaxEncodedBytes`, in a
 * stored format the server knows for the kind, holding no images or link
 * previews (those belong to another doc). Its comment marks are taken off
 * by the kind's step, as a version's copy's are. Anything else is a bad
 * request.
 */
export const readSeed = (kind: DocKind, seed: DocSeed) =>
  Effect.gen(function* () {
    const decoded = Base64.decode(seed.snapshot);
    if (Result.isFailure(decoded)) {
      return yield* invalidSeed;
    }
    const update = decoded.success;
    if (update.byteLength === 0 || update.byteLength > docMaxEncodedBytes) {
      return yield* invalidSeed;
    }
    const format = docKindFormatOf(kind);
    const read = format.inspectUpdate(update);
    if (read === null || read.empty) {
      return yield* invalidSeed;
    }
    const formatVersion = Math.max(
      seed.formatVersion ?? docStartFormatVersion,
      read.requiredFormatVersion,
    );
    if (formatVersion < docStartFormatVersion || formatVersion > newestDocFormatVersionOf(kind)) {
      return yield* invalidSeed;
    }
    const stripped = yield* Effect.try({
      try: () =>
        format.collectImageIds(update).length === 0 &&
        format.collectLinkPreviewUrls(update).length === 0
          ? format.stripCommentAnchors(update)
          : null,
      catch: () => invalidSeed,
    });
    if (stripped === null) {
      return yield* invalidSeed;
    }
    return { update: stripped, formatVersion } satisfies ReadSeed;
  });

/**
 * Deletes a new doc that could not be started. Its room may have stored
 * a seed after all, so it is wiped, but only once the doc is gone, or the
 * doc would stay pointing at an empty room. Never fails; a failure is
 * logged.
 */
export const removeUnstartedDoc = (member: WorkspaceMember, docId: string) =>
  Effect.gen(function* () {
    const deleted = yield* (yield* Docs).delete(member, docId, docKinds).pipe(
      Effect.as(true),
      Effect.catch(() =>
        Effect.logWarning("A new doc could not be removed after it failed to start.").pipe(
          Effect.as(false),
        ),
      ),
    );
    if (deleted) {
      yield* (yield* DocRooms).docDeleted(docId);
    }
  });

/**
 * Gives the new doc `docId` of `kind` its first state in its room; when
 * the room refuses or cannot be reached, deletes the doc
 * ({@link removeUnstartedDoc}) and fails with `liveUnavailable`. Answers
 * the doc's id once its room holds the state.
 */
export const seedNewDocRoom = (
  member: WorkspaceMember,
  input: {
    readonly docId: string;
    readonly kind: DocKind;
    readonly formatVersion: number;
    readonly update: Uint8Array;
  },
) =>
  Effect.gen(function* () {
    const seeded = yield* (yield* DocRooms)
      .seedSnapshot({
        workspaceId: member.workspaceId,
        docId: input.docId,
        formatVersion: input.formatVersion,
        update: input.update,
        kind: input.kind,
      })
      .pipe(Effect.orElseSucceed(() => false));
    if (!seeded) {
      yield* removeUnstartedDoc(member, input.docId);
      return yield* liveUnavailable;
    }
    return input.docId;
  });

/**
 * Starts the doc just created, `created`, from `seed` (read by
 * {@link readSeed}): its stored format rises to the seed's first, so an
 * app that cannot read it opens it read-only, then its room takes the
 * state. Answers the doc's stored format now. On any failure the doc is
 * deleted.
 */
export const startSeededDoc = (
  member: WorkspaceMember,
  created: { readonly id: string; readonly kind: DocKind; readonly formatVersion: number },
  seed: ReadSeed,
) =>
  Effect.gen(function* () {
    const formatVersion =
      seed.formatVersion <= created.formatVersion
        ? created.formatVersion
        : yield* Effect.gen(function* () {
            const docs = yield* Docs;
            const access = yield* docs.accessOf(member, created.id, docKinds);
            const raised = yield* docs.raiseFormat(access, seed.formatVersion);
            return raised.formatVersion;
          }).pipe(Effect.onError(() => removeUnstartedDoc(member, created.id)));
    yield* seedNewDocRoom(member, {
      docId: created.id,
      kind: created.kind,
      formatVersion,
      update: seed.update,
    });
    return formatVersion;
  });
