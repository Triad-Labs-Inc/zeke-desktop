import type { StudioScope } from "@zeke/shared";
import {
  defaultExtensionForDocumentKind,
  sanitizeDocumentFileStem,
  studioMaxDocumentTitleLength,
} from "@zeke/shared/studioDocumentContracts";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import { Context, Effect, Layer } from "effect";
import type {
  StudioCopiedFrom,
  StudioPrivateCopyAnswer,
  StudioPrivateCopyFailureReason,
  StudioPrivateCopyRequest,
} from "../../studioPrivateCopyIpc.ts";
import { studioPrivateCopyKindOf, studioPrivateCopyNotices } from "../../studioPrivateCopyKinds.ts";
import type { StudioStoreService } from "./store/StudioStore.ts";
import { StudioStore } from "./store/StudioStore.ts";
import { Studio, type StudioService } from "./Studio.ts";
import { studioStoreFailed } from "./studioCallParts.ts";
import { convertForPrivateCopy } from "./studioPrivateCopyConverters.ts";

/**
 * Taking a private copy of a Space document into Studio, the same way for
 * every kind (`studioPrivateCopyKinds.ts`, `studioPrivateCopyConverters.ts`):
 *
 * 1. The window's Yjs state is converted to a Studio body before Studio is
 *    touched; a state that does not read as its kind is refused here.
 * 2. A file name free in the active scope's library is picked from the
 *    document's title.
 * 3. The document is created through Studio's document ops, which
 *    calculate it with Studio's engine, stage it, and promote it into the
 *    library atomically (`promoteFileVersionToLibrary`): a failure leaves no
 *    file, row or staged copy behind, and a success is an ordinary Studio
 *    file, in the library list at once, that chats and agents can work on.
 * 4. Where it came from is recorded on the new file, on this computer only.
 *
 * Nothing here calls the server: the Space never learns a copy was taken.
 * Nothing here logs a title, a name or an id.
 */

/** The most a window's state may hold: a Space document is at most `docMaxEncodedBytes`, plus unsent edits. */
export const studioPrivateCopyMaxStateBytes = 2 * docMaxEncodedBytes;

export interface StudioPrivateCopierDeps {
  readonly studio: Pick<StudioService, "inActiveScope" | "createDocument">;
  readonly store: Pick<
    StudioStoreService,
    "listActiveRelativePathsEndingWith" | "recordCopiedFrom" | "getCopiedFrom"
  >;
  readonly now: () => Date;
}

export interface StudioPrivateCopier {
  readonly take: (request: StudioPrivateCopyRequest) => Effect.Effect<StudioPrivateCopyAnswer>;
  readonly copiedFrom: (
    fileId: string,
    expectedScope: StudioScope | undefined,
  ) => Effect.Effect<StudioCopiedFrom | null>;
}

const failed = (
  reason: StudioPrivateCopyFailureReason,
  message: string,
): StudioPrivateCopyAnswer => ({ status: "failed", reason, message });

/** The title the copy keeps: the document's, cut to Studio's limit. */
const copyTitleOf = (title: string) => {
  const trimmed = title.trim().slice(0, studioMaxDocumentTitleLength).trim();
  return trimmed === "" ? "Untitled" : trimmed;
};

/** `<stem><extension>`, or `<stem>-copy-<n><extension>` when a live file in the library has it. */
const pickFreeRelativePath = (
  store: StudioPrivateCopierDeps["store"],
  scope: StudioScope,
  stem: string,
  extension: string,
) =>
  Effect.gen(function* () {
    // Every candidate ends with the (ASCII) extension, so this reads every
    // live file it could collide with, however large the library.
    const paths = yield* store.listActiveRelativePathsEndingWith(scope, extension);
    const taken = new Set(paths.map((path) => path.toLowerCase()));
    const first = `${stem}${extension}`;
    if (!taken.has(first.toLowerCase())) {
      return first;
    }
    for (let n = 2; n <= 1_000; n += 1) {
      const candidate = `${stem}-copy-${n}${extension}`;
      if (!taken.has(candidate.toLowerCase())) {
        return candidate;
      }
    }
    return `${stem}-${Date.now()}${extension}`;
  });

export const makeStudioPrivateCopier = (deps: StudioPrivateCopierDeps): StudioPrivateCopier => {
  const { studio, store } = deps;

  const take = (request: StudioPrivateCopyRequest): Effect.Effect<StudioPrivateCopyAnswer> =>
    Effect.gen(function* () {
      const noun = studioPrivateCopyKindOf(request.docKind)?.noun ?? "document";
      if (request.state.byteLength > studioPrivateCopyMaxStateBytes) {
        return failed("not-copyable", studioPrivateCopyNotices.notCopyable(noun));
      }
      const converted = convertForPrivateCopy(request.docKind, request.state);
      if (!converted.ok) {
        yield* Effect.logWarning("A Space document could not be read for a private copy.");
        return failed("not-copyable", studioPrivateCopyNotices.notCopyable(noun));
      }
      const studioKind = converted.kind.studioKind;
      const title = copyTitleOf(request.title);

      const picked = yield* studio.inActiveScope(request.expectedScope, (scope) =>
        pickFreeRelativePath(
          store,
          scope,
          sanitizeDocumentFileStem(title),
          defaultExtensionForDocumentKind(studioKind),
        ).pipe(
          Effect.map((relativePath) => ({ ok: true as const, data: relativePath })),
          Effect.orElseSucceed(() => studioStoreFailed),
        ),
      );
      if (!picked.ok) {
        return picked === studioStoreFailed
          ? failed("failed", studioPrivateCopyNotices.failed)
          : failed("studio-unavailable", studioPrivateCopyNotices.studioUnavailable);
      }

      const created = yield* studio.createDocument({
        expectedScope: request.expectedScope,
        kind: studioKind,
        title,
        relativePath: picked.data,
        initialBody: converted.initialBody,
      });
      if (!created.ok) {
        yield* Effect.logWarning(`A private copy was not saved to Studio: ${created.error}`);
        return created.error === "invalid_payload" || created.error === "limit_exceeded"
          ? failed("not-copyable", studioPrivateCopyNotices.notCopyable(noun))
          : failed("failed", studioPrivateCopyNotices.failed);
      }
      const file = created.data.file;

      const recorded = yield* studio.inActiveScope(request.expectedScope, (scope) =>
        store
          .recordCopiedFrom(scope, {
            fileId: file.fileId,
            docId: request.docId,
            spaceId: request.spaceId,
            spaceName: request.spaceName,
            title: request.title.slice(0, 1_000),
            copiedAt: deps.now().toISOString(),
          })
          .pipe(
            Effect.as({ ok: true as const, data: null }),
            Effect.orElseSucceed(() => studioStoreFailed),
          ),
      );
      if (!recorded.ok) {
        // The copy is saved; only the note of where it came from is missing.
        yield* Effect.logWarning("Where a private copy came from could not be recorded.");
      }
      return { status: "saved", fileId: file.fileId, displayName: file.displayName } as const;
    });

  const copiedFrom = (fileId: string, expectedScope: StudioScope | undefined) =>
    studio
      .inActiveScope(expectedScope, (scope) =>
        store.getCopiedFrom(scope, fileId).pipe(
          Effect.map((from) => ({ ok: true as const, data: from })),
          Effect.orElseSucceed(() => studioStoreFailed),
        ),
      )
      .pipe(Effect.map((answer) => (answer.ok ? answer.data : null)));

  return { take, copiedFrom };
};

export class StudioPrivateCopy extends Context.Service<StudioPrivateCopy, StudioPrivateCopier>()(
  "@zeke/desktop/StudioPrivateCopy",
) {
  static readonly layer = Layer.effect(
    StudioPrivateCopy,
    Effect.gen(function* () {
      const studio = yield* Studio;
      const store = yield* StudioStore;
      return StudioPrivateCopy.of(
        makeStudioPrivateCopier({ studio, store, now: () => new Date() }),
      );
    }),
  );
}
