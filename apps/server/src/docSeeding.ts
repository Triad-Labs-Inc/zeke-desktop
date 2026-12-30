import type { WorkspaceMember } from "@zeke/db";
import { type DocSeed, InvalidWorkspaceRequest } from "@zeke/shared/Server";
import {
  type DocKind,
  docKinds,
  docStartFormatVersion,
  newestDocFormatVersionOf,
} from "@zeke/shared/docRules";
import { docMaxEncodedBytes, docSeedTooLargePrefix } from "@zeke/shared/docSyncProtocol";
import { ByteSize, Effect, Result } from "effect";
import { Base64 } from "effect/encoding";
import { DocRooms } from "./DocRooms.ts";
import { Docs } from "./Docs.ts";
import { type DocKindFormat, docKindFormatOf, readWholeState } from "./docs/docKindFormats.ts";
import { liveUnavailable } from "./Rooms.ts";

/**
 * Starting a brand-new document from a given state rather than empty: a
 * kept version's copy (`docVersionRoutes.ts`) and a create with a seed
 * (`docRoutes.ts`, `spaceRoutes.ts`). The state goes to the new doc's
 * empty room only (`DocRooms.seedSnapshot`, which refuses any room that
 * already holds state), read by the doc's kind (`docKindFormats.ts`). On
 * these routes the doc exists before its room holds state, and a new doc
 * that could not be started is deleted, never left blank or half made.
 *
 * Publishing into a Space (`spacePublish.ts`) reads its seed here too, but
 * goes the other way round: it reserves the doc id in `space_publishes`,
 * seeds the room first, and only then inserts the doc.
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

/**
 * A seed over `docMaxEncodedBytes`, refused before anything is created,
 * whether its own size or its size without comment marks is over.
 */
export const seedTooLarge = new InvalidWorkspaceRequest({
  message: `${docSeedTooLargePrefix}: its saved state is over ${docMaxEncodedBytes / 1_000_000} MB, the most one shared document can hold. Make it smaller and try again.`,
});

/** A seed as the new doc's room takes it. */
export interface ReadSeed {
  readonly update: Uint8Array;
  readonly formatVersion: number;
  /** The images the seed names, each once: always none unless `isPublish`. */
  readonly imageIds: ReadonlyArray<string>;
}

/** Whether `update` without its comment marks is over `docMaxEncodedBytes`, for a seed that did not read. */
const strippedTooLarge = (format: DocKindFormat, update: Uint8Array) => {
  try {
    return format.stripCommentAnchors(update).byteLength > docMaxEncodedBytes;
  } catch {
    return false;
  }
};

const onlyKnownOf = (format: DocKindFormat, update: Uint8Array) => {
  try {
    return format.onlyKnown(update);
  } catch {
    return null;
  }
};

/**
 * The seed of a new doc of `kind`, read and checked before the doc is
 * created: a non-empty Yjs state of at most `docMaxEncodedBytes`, before
 * and after its comment marks are taken off by the kind's step (as a
 * version's copy's are), in a stored format the server knows for the
 * kind, holding no images or link previews (those belong to another doc).
 * Anything else is a bad request. A Space publish (`isPublish`) keeps only
 * what the kind's format has (`onlyKnown`), and may name images: they were
 * staged for it first, and are checked against its own when it finishes
 * (`spacePublish.ts`); link previews are never taken.
 */
export const readSeed = (
  kind: DocKind,
  seed: DocSeed,
  options: { readonly isPublish?: boolean } = {},
) =>
  Effect.gen(function* () {
    const decoded = Base64.decode(seed.snapshot);
    if (Result.isFailure(decoded)) {
      return yield* invalidSeed;
    }
    const update = decoded.success;
    if (update.byteLength > docMaxEncodedBytes) {
      return yield* seedTooLarge;
    }
    if (update.byteLength === 0) {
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
    const kept = options.isPublish === true ? onlyKnownOf(format, update) : update;
    const whole = kept === null ? null : readWholeState(format, kept);
    if (whole === null) {
      return yield* strippedTooLarge(format, update) ? seedTooLarge : invalidSeed;
    }
    if ((whole.imageIds.length > 0 && options.isPublish !== true) || whole.previewUrls.length > 0) {
      return yield* invalidSeed;
    }
    return {
      update: whole.stripped,
      formatVersion,
      imageIds: [...new Set(whole.imageIds)],
    } satisfies ReadSeed;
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
 * A create as both create routes take it (`docRoutes.ts`, `spaceRoutes.ts`):
 * a doc of `requestedKind` (a prose doc when left out), empty or started
 * from `seed`, which is read ({@link readSeed}) before anything is
 * created. `create` makes the doc at the seed's stored format, so an app
 * that cannot read it opens it read-only; the new doc's room then takes
 * the seed ({@link seedNewDocRoom}), and a doc whose room refuses it is
 * deleted. On this route the doc exists before its room holds state, as
 * a version's copy does: a room is only ever seeded for a doc Postgres
 * already has (a Space publish, `spacePublish.ts`, reserves its id in
 * `space_publishes` and seeds first instead).
 */
export const createDocFromRequest = <
  Created extends { readonly doc: { readonly id: string; readonly kind: DocKind } },
  E,
  R,
>(
  member: WorkspaceMember,
  requestedKind: DocKind | undefined,
  seed: DocSeed | undefined,
  create: (start: {
    readonly kind: DocKind;
    readonly formatVersion?: number;
  }) => Effect.Effect<Created, E, R>,
) =>
  Effect.gen(function* () {
    const kind = requestedKind ?? "doc";
    if (seed === undefined) {
      return yield* create({ kind });
    }
    const read = yield* readSeed(kind, seed);
    const created = yield* create({ kind, formatVersion: read.formatVersion });
    yield* seedNewDocRoom(member, {
      docId: created.doc.id,
      kind: created.doc.kind,
      formatVersion: read.formatVersion,
      update: read.update,
    });
    return created;
  });
