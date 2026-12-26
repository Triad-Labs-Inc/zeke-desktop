import {
  type Doc,
  DocNotFound,
  InvalidWorkspaceRequest,
  NotSignedIn,
  SpaceActionNotAllowed,
  SpaceNotFound,
  type SpacePublishImageResult,
  StoragePoolFull,
  type StudioDocumentEnvelope,
  type StudioScope,
  WorkspaceActionNotAllowed,
  WorkspaceNotFound,
} from "@zeke/shared";
import type { DocKind } from "@zeke/shared/docRules";
import { isDocSeedTooLargeMessage } from "@zeke/shared/docSyncProtocol";
import { Context, Effect, Exit, Fiber, Layer, Predicate, Result, type Scope } from "effect";
import type { PublishToSpaceRequest } from "@zeke/shared";
import type {
  StudioPublishAnswer,
  StudioPublishedCopy,
  StudioPublishFailureReason,
  StudioPublishRequest,
} from "../../studioPublishIpc.ts";
import {
  studioPublishKindOf,
  studioPublishNotices,
  studioPublishTooLargeMessage,
} from "../../studioPublishKinds.ts";
import { Accounts } from "../accounts/Accounts.ts";
import { describeFailure, findSession } from "../accounts/accountSessions.ts";
import { callNotices } from "../docs/docNotices.ts";
import { Docs } from "../docs/Docs.ts";
import { ServerApi, ServerUnreachable, type SpacesCallFailure } from "../ServerApi.ts";
import { Spaces } from "../spaces/Spaces.ts";
import { StudioStore } from "./store/StudioStore.ts";
import type { PendingPublishKey } from "./store/studioPublishOps.ts";
import { Studio } from "./Studio.ts";
import { studioStoreFailed } from "./studioCallParts.ts";
import { sha256Hex } from "./studioDocImages.ts";
import { readMarkdownAsDoc } from "./studioMarkdownDoc.ts";
import { buildStudioPublishSeed } from "./studioPublishSeeds.ts";

/**
 * Publishing a copy of a Studio document into a Space, the same way for
 * every kind (`studioPublishKinds.ts`, `studioPublishSeeds.ts`):
 *
 * 1. The file's latest saved version is read in the active Studio scope
 *    (a Markdown file as the doc it makes, `studioMarkdownDoc.ts`);
 *    the Space is in that scope's workspace, published with its account's
 *    session, which never leaves the main process.
 * 2. Its seed is built and its size checked before anything is sent.
 * 3. One request, under the window's request id, or under the request id
 *    of an earlier publish of this file into this Space, with the same
 *    title and content, that ended without a sure answer less than a day
 *    ago (kept in Studio's SQLite, `studioPublishOps.ts`). The same id
 *    sent again (Try again, a second click while the first runs, or the
 *    dialog opened again) answers the same document: here by joining the
 *    publish still running, on the server by the id itself
 *    (`SpacePublishes.ts` in `@zeke/shared`). A changed title or content
 *    is a new copy, under an id minted here when the kept one was sent
 *    with the old content: Try again resends the window's id. Running
 *    publishes and Cancel stay keyed by the window's id.
 * 4. Once the Space answers, where and when is recorded on the Studio file,
 *    on this computer only, and the kept request id is forgotten. Nothing
 *    syncs between the two copies after.
 *
 * The request id is kept until the server answers for sure: the copy, or a
 * refusal that says nothing was made, or that the copy it made was
 * deleted since (`DocNotFound`). Cancelling interrupts the request
 * (its `fetch` is aborted), and the network can fail after the server took
 * it; either way the server may still finish it, and the next publish of
 * the file into that Space finds that document instead of making a second.
 *
 * A document with images (a kind whose seed names some,
 * `studioPublishSeeds.ts`) has each image the document shows read from
 * the library and checked before anything is sent; a missing or invalid
 * one stops the publish here. Each image's SHA-256 is part of the seed's
 * (`seedSha256`), so a changed image is a new copy. After the request id
 * is claimed, each distinct image is staged on the server, one at a time,
 * under a slot id worked out from the request id and the image's hash
 * alone ({@link publishImageSlotId}), so Try again stages the same slots
 * and the server answers the images it already has. Then the seed is
 * built with the ids the server gave and sent. Only the bytes leave: never
 * the library file id, the asset id or a file name.
 *
 * Nothing here logs a title, a name or an id.
 */

/**
 * The slot id of the image whose SHA-256 is `imageSha256` in the publish
 * `requestId`: a uuid made from both alone (as a version 5 uuid lays one
 * out), the same on every retry and saying nothing of the file.
 */
export const publishImageSlotId = (requestId: string, imageSha256: string) => {
  const hex = sha256Hex(`zeke-space-publish-image\n${requestId}\n${imageSha256}`).slice(0, 32);
  const variant = ((Number.parseInt(hex[16] ?? "0", 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

export type StudioPublishSource =
  | {
      readonly ok: true;
      readonly scope: StudioScope;
      readonly envelope: StudioDocumentEnvelope;
    }
  | { readonly ok: false; readonly reason: StudioPublishFailureReason; readonly message: string };

export interface StudioPublisherDeps {
  /** The active Studio scope, and the file's latest saved document read in it. */
  readonly readSource: (
    fileId: string,
    expectedScope: StudioScope | undefined,
    contentSha256: string | undefined,
  ) => Effect.Effect<StudioPublishSource>;
  readonly tokenFor: (
    accountId: string,
  ) => Effect.Effect<
    | { readonly found: true; readonly token: string }
    | { readonly found: false; readonly notice: string }
  >;
  readonly send: (
    token: string,
    workspaceId: string,
    spaceId: string,
    request: PublishToSpaceRequest,
  ) => Effect.Effect<Doc, SpacesCallFailure | DocNotFound>;
  /**
   * The checked bytes of a library image the seed names, read in `scope`;
   * `null` when it is gone or not an image a doc takes. Needed only for a
   * kind whose seed names images.
   */
  readonly readLibraryImage?: (
    scope: StudioScope,
    libraryFileId: string,
  ) => Effect.Effect<Uint8Array | null>;
  /** Stages one image of the publish on the server (`stageSpacePublishImage`). */
  readonly stageImage?: (
    token: string,
    workspaceId: string,
    spaceId: string,
    requestId: string,
    slotId: string,
    kind: DocKind,
    bytes: Uint8Array,
  ) => Effect.Effect<SpacePublishImageResult, SpacesCallFailure | StoragePoolFull>;
  /**
   * Drops the publish's unfinished request on the server with every image
   * staged for it (`spacePublishRequestPath`). Only ever called before the
   * seed is sent: once it is, the same request id must stay for a retry.
   */
  readonly dropStaged?: (
    token: string,
    workspaceId: string,
    spaceId: string,
    requestId: string,
  ) => Effect.Effect<void, SpacesCallFailure>;
  /** Each kind's seed builder; the app's own when left out. */
  readonly seedBuilders?: Parameters<typeof buildStudioPublishSeed>[1];
  readonly spaceNameOf: (scope: StudioScope, spaceId: string) => Effect.Effect<string | undefined>;
  /** Records the copy on the Studio file, if `scope` is still the active one. */
  readonly recordCopy: (
    scope: StudioScope,
    fileId: string,
    copy: StudioPublishedCopy,
  ) => Effect.Effect<void>;
  readonly listCopies: (
    fileId: string,
    expectedScope: StudioScope | undefined,
  ) => Effect.Effect<ReadonlyArray<StudioPublishedCopy>>;
  /**
   * The request id to send, kept for the file's publish into the Space
   * before it is sent: the one kept for an earlier attempt with the same
   * title and seed whose outcome is not known, a fresh one when the kept
   * one was sent with another title or seed, or else `attempt.requestId`.
   */
  readonly claimPending: (
    scope: StudioScope,
    key: PendingPublishKey,
    attempt: PendingPublishAttempt,
  ) => Effect.Effect<string>;
  /** Forgets the kept request id once the server answered `requestId` for sure. */
  readonly forgetPending: (
    scope: StudioScope,
    key: PendingPublishKey,
    requestId: string,
  ) => Effect.Effect<void>;
  /** The Space has a new document: the docs list reads it now. */
  readonly published: (scope: StudioScope) => Effect.Effect<void>;
  /** The person's role in the Space, or the Space itself, changed: the list reads again. */
  readonly spacesChanged: (scope: StudioScope) => Effect.Effect<void>;
  readonly now: () => Date;
}

export interface PendingPublishAttempt {
  readonly requestId: string;
  readonly title: string;
  readonly seedSha256: string;
  readonly startedAt: Date;
}

/**
 * How long a kept request id is reused: a bound on how long this computer
 * remembers a publish it never heard back about. The server does not need
 * it: it keeps a finished publish's id for good, and drops an unfinished
 * one after `spacePublishAbandonedAfterMs` in `@zeke/db`, so the same id
 * sent later answers the same copy or starts over.
 */
export const pendingPublishReusedForMs = 24 * 60 * 60 * 1000;

const failed = (reason: StudioPublishFailureReason, message: string): StudioPublishAnswer => ({
  status: "failed",
  reason,
  message,
});

/** Whether the server refused the seed for its size (`seedTooLarge` in the server's `docSeeding.ts`). */
const isSizeRefusal = (failure: InvalidWorkspaceRequest) =>
  isDocSeedTooLargeMessage(failure.message);

/** The answer for a publish the server or the network refused. */
const failureAnswer = (
  failure: SpacesCallFailure | DocNotFound | StoragePoolFull,
  noun: string,
): StudioPublishAnswer => {
  if (failure instanceof StoragePoolFull) {
    return failed("refused", studioPublishNotices.storageFull);
  }
  // Only a request id the server finished before answers this: its copy
  // was deleted since. Sent again it would say so again; a new one publishes.
  if (failure instanceof DocNotFound) {
    return failed("copy-deleted", studioPublishNotices.copyDeleted);
  }
  if (failure instanceof NotSignedIn) {
    return failed("not-signed-in", callNotices.signedOut);
  }
  if (failure instanceof ServerUnreachable) {
    return failed("unreachable", studioPublishNotices.unreachable);
  }
  if (failure instanceof SpaceNotFound || failure instanceof WorkspaceNotFound) {
    return failed("space-gone", studioPublishNotices.spaceGone);
  }
  if (failure instanceof SpaceActionNotAllowed || failure instanceof WorkspaceActionNotAllowed) {
    return failed("not-allowed", studioPublishNotices.notAllowed);
  }
  if (failure instanceof InvalidWorkspaceRequest) {
    return isSizeRefusal(failure)
      ? failed("too-large", studioPublishTooLargeMessage(noun))
      : failed("refused", studioPublishNotices.refused);
  }
  return failed("failed", studioPublishNotices.failed);
};

/**
 * Whether the server's answer says for sure what became of the publish: a
 * copy, or a refusal before anything was made. Anything else (the network,
 * a sign-in, a server error, Cancel) may have left a copy there.
 */
const isSure = (answer: StudioPublishAnswer) =>
  answer.status === "published" ||
  (answer.status === "failed" &&
    (answer.reason === "too-large" ||
      answer.reason === "refused" ||
      answer.reason === "space-gone" ||
      answer.reason === "copy-deleted" ||
      answer.reason === "not-allowed"));

export interface StudioPublisher {
  readonly publish: (request: StudioPublishRequest) => Effect.Effect<StudioPublishAnswer>;
  readonly cancel: (requestId: string) => Effect.Effect<boolean>;
  readonly listCopies: (
    fileId: string,
    expectedScope: StudioScope | undefined,
  ) => Effect.Effect<ReadonlyArray<StudioPublishedCopy>>;
}

/** What staging a publish's images came to. */
type PublishImagesStaging =
  | { readonly kind: "staged"; readonly serverIdOfHash: ReadonlyMap<string, string> }
  | { readonly kind: "image-unavailable" }
  | { readonly kind: "server-failed"; readonly failure: SpacesCallFailure | StoragePoolFull };

/** A running publish, and its sure answer once the server gave one. */
interface RunningPublish {
  readonly fiber: Fiber.Fiber<StudioPublishAnswer>;
  readonly settled: { answer: StudioPublishAnswer | null };
}

/** The publisher, with its running publishes kept in `scope`. */
export const makeStudioPublisher = (deps: StudioPublisherDeps, scope: Scope.Scope) => {
  const running = new Map<string, RunningPublish>();

  /**
   * Stages each distinct image once, in turn (one image's bytes in memory
   * at a time), and answers the server's id of each by hash. A staging
   * stopped here, by an image that changed or vanished since it was read
   * or by Cancel, drops what it staged (`dropStaged`), so the images stop
   * counting toward the workspace's storage now, not a day later. Within
   * this attempt the seed is never sent after a drop, so it cuts no retry
   * short; on a retry after an unknown outcome, the server's `DELETE` never
   * touches a publish that already finished.
   */
  const stagePublishImages = (input: {
    readonly scope: StudioScope;
    readonly token: string;
    readonly spaceId: string;
    readonly requestId: string;
    readonly kind: DocKind;
    readonly libraryFileOfHash: ReadonlyMap<string, string>;
  }): Effect.Effect<PublishImagesStaging> => {
    const { readLibraryImage, stageImage } = deps;
    if (
      input.libraryFileOfHash.size === 0 ||
      readLibraryImage === undefined ||
      stageImage === undefined
    ) {
      return Effect.succeed({ kind: "staged", serverIdOfHash: new Map() });
    }
    const dropStaged = Effect.suspend(() =>
      deps.dropStaged === undefined
        ? Effect.void
        : deps.dropStaged(input.token, input.scope.workspaceId, input.spaceId, input.requestId),
    ).pipe(
      Effect.catchCause(() =>
        Effect.logWarning("Images staged for a stopped publish could not be dropped now."),
      ),
    );
    return Effect.gen(function* () {
      const serverIdOfHash = new Map<string, string>();
      for (const [hash, libraryFileId] of input.libraryFileOfHash) {
        const bytes = yield* readLibraryImage(input.scope, libraryFileId);
        if (bytes === null || sha256Hex(bytes) !== hash) {
          // Changed or gone since it was read: the next publish reads it afresh.
          yield* dropStaged;
          return { kind: "image-unavailable" } as const;
        }
        const staged = yield* stageImage(
          input.token,
          input.scope.workspaceId,
          input.spaceId,
          input.requestId,
          publishImageSlotId(input.requestId, hash),
          input.kind,
          bytes,
        ).pipe(Effect.result);
        if (Result.isFailure(staged)) {
          return { kind: "server-failed", failure: staged.failure } as const;
        }
        const result = staged.success;
        if (!Predicate.isTagged(result, "SpacePublishImageStaged")) {
          // An earlier try finished it (`SpacePublishImageFinished`): the publish answers that copy.
          break;
        }
        serverIdOfHash.set(hash, result.imageId);
      }
      return { kind: "staged", serverIdOfHash } as const;
    }).pipe(
      // In the background: Cancel answers at once, and the drop outlives it.
      Effect.onInterrupt(() => Effect.asVoid(Effect.forkIn(dropStaged, scope))),
    );
  };

  // `settled` takes the sure answer before the kept request id is
  // forgotten: a Cancel after that answers it, not `cancelled`, so the
  // window never keeps an id that nothing on this computer guards anymore.
  const run = (
    request: StudioPublishRequest,
    settled: RunningPublish["settled"],
  ): Effect.Effect<StudioPublishAnswer> =>
    Effect.gen(function* () {
      const source = yield* deps.readSource(
        request.fileId,
        request.expectedScope,
        request.contentSha256,
      );
      if (!source.ok) {
        return failed(source.reason, source.message);
      }
      const seed = buildStudioPublishSeed(source.envelope, deps.seedBuilders);
      const noun = studioPublishKindOf(source.envelope.kind)?.noun ?? "document";
      if (!seed.ok) {
        return seed.reason === "too-large"
          ? failed("too-large", studioPublishTooLargeMessage(noun))
          : failed("not-publishable", studioPublishNotices.notPublishable);
      }
      // Every image the document shows, read and checked before anything
      // is sent; its bytes are read again when staged, one at a time.
      const imageHashByLocalId = new Map<string, string>();
      const libraryFileOfHash = new Map<string, string>();
      if (seed.images.length > 0) {
        const readImage = deps.readLibraryImage;
        if (readImage === undefined || deps.stageImage === undefined) {
          return failed("not-publishable", studioPublishNotices.notPublishable);
        }
        const hashOfFile = new Map<string, string>();
        for (const image of seed.images) {
          let hash = hashOfFile.get(image.libraryFileId);
          if (hash === undefined) {
            const bytes = yield* readImage(source.scope, image.libraryFileId);
            if (bytes === null) {
              return failed("not-publishable", studioPublishNotices.imageUnavailable);
            }
            hash = sha256Hex(bytes);
            hashOfFile.set(image.libraryFileId, hash);
            libraryFileOfHash.set(hash, image.libraryFileId);
          }
          imageHashByLocalId.set(image.localId, hash);
        }
      }
      const seedSha256 =
        seed.images.length === 0
          ? seed.sha256
          : sha256Hex(
              [
                seed.sha256,
                ...[...imageHashByLocalId]
                  .map(([localId, hash]) => `${localId}=${hash}`)
                  .toSorted(),
              ].join("\n"),
            );
      const { accountId, workspaceId } = source.scope;
      const session = yield* deps.tokenFor(accountId);
      if (!session.found) {
        return failed("not-signed-in", session.notice);
      }
      const key = { fileId: request.fileId, spaceId: request.spaceId };
      const title = request.title.trim();
      // Kept before it is sent: a Cancel or a crash may come before any answer.
      const requestId = yield* deps.claimPending(source.scope, key, {
        requestId: request.requestId,
        title,
        seedSha256,
        startedAt: deps.now(),
      });
      const answerFailure = (failure: SpacesCallFailure | DocNotFound | StoragePoolFull) =>
        Effect.gen(function* () {
          yield* Effect.logWarning(`Publishing to a Space failed: ${describeFailure(failure)}`);
          if (failure instanceof SpaceNotFound || failure instanceof SpaceActionNotAllowed) {
            yield* deps.spacesChanged(source.scope);
          }
          const answer = failureAnswer(failure, noun);
          if (isSure(answer)) {
            settled.answer = answer;
            yield* deps.forgetPending(source.scope, key, requestId);
          }
          return answer;
        });

      const staging = yield* stagePublishImages({
        scope: source.scope,
        token: session.token,
        spaceId: request.spaceId,
        requestId,
        kind: seed.kind.docKind,
        libraryFileOfHash,
      });
      if (staging.kind === "image-unavailable") {
        return failed("not-publishable", studioPublishNotices.imageUnavailable);
      }
      if (staging.kind === "server-failed") {
        return yield* answerFailure(staging.failure);
      }
      const { serverIdOfHash } = staging;
      // Each image the seed names: its staged id, or, when the publish had
      // finished before every image was staged, its slot id (the server
      // answers the finished copy without reading it).
      const imageIdOfLocalId = new Map<string, string>();
      for (const image of seed.images) {
        const hash = imageHashByLocalId.get(image.localId);
        if (hash === undefined) {
          return failed("not-publishable", studioPublishNotices.imageUnavailable);
        }
        imageIdOfLocalId.set(
          image.localId,
          serverIdOfHash.get(hash) ?? publishImageSlotId(requestId, hash),
        );
      }
      const update =
        seed.images.length === 0
          ? seed.update
          : // Every local id the builder asks for is one of `seed.images`, all mapped above.
            seed.withImageIds((localId) => imageIdOfLocalId.get(localId) ?? localId);
      if (update === null) {
        return failed("too-large", studioPublishTooLargeMessage(noun));
      }
      const sent = yield* deps
        .send(session.token, workspaceId, request.spaceId, {
          requestId,
          kind: seed.kind.docKind,
          title,
          seed: {
            snapshot: Buffer.from(update).toString("base64"),
            formatVersion: seed.formatVersion,
          },
        })
        .pipe(Effect.result);
      if (Result.isFailure(sent)) {
        return yield* answerFailure(sent.failure);
      }
      const doc = sent.success;
      const copy: StudioPublishedCopy = {
        requestId,
        spaceId: doc.spaceId ?? request.spaceId,
        spaceName: (yield* deps.spaceNameOf(source.scope, request.spaceId)) ?? "",
        docId: doc.id,
        title: doc.title,
        publishedAt: deps.now().toISOString(),
      };
      yield* deps.recordCopy(source.scope, request.fileId, copy);
      const answer = { status: "published", copy } as const;
      settled.answer = answer;
      yield* deps.forgetPending(source.scope, key, requestId);
      yield* deps.published(source.scope);
      return answer;
    });

  const publish = (request: StudioPublishRequest): Effect.Effect<StudioPublishAnswer> =>
    Effect.gen(function* () {
      let current = running.get(request.requestId);
      if (current === undefined) {
        const settled: RunningPublish["settled"] = { answer: null };
        current = { fiber: yield* Effect.forkIn(run(request, settled), scope), settled };
        running.set(request.requestId, current);
      }
      const exit = yield* Fiber.await(current.fiber);
      // Done: a later publish under this id (Try again) starts afresh.
      if (running.get(request.requestId) === current) {
        running.delete(request.requestId);
      }
      if (Exit.isSuccess(exit)) {
        return exit.value;
      }
      if (current.settled.answer !== null) {
        return current.settled.answer;
      }
      return Exit.hasInterrupts(exit)
        ? ({ status: "cancelled" } as const)
        : failed("failed", studioPublishNotices.failed);
    });

  const cancel = (requestId: string): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const current = running.get(requestId);
      if (current === undefined) {
        return false;
      }
      yield* Fiber.interrupt(current.fiber);
      return true;
    });

  return { publish, cancel, listCopies: deps.listCopies } satisfies StudioPublisher;
};

/**
 * The deps that touch Studio: reading the file in the active scope, and
 * the record of where it was published, which is kept in that scope only.
 */
export const makeStudioSourceDeps = (
  studio: Studio["Service"],
  store: StudioStore["Service"],
): Pick<
  StudioPublisherDeps,
  "readSource" | "readLibraryImage" | "recordCopy" | "listCopies" | "claimPending" | "forgetPending"
> => ({
  readLibraryImage: (studioScope, libraryFileId) =>
    studio
      .readLibraryDocImage({ expectedScope: studioScope, libraryFileId })
      .pipe(Effect.map((answer) => (answer.ok ? answer.data : null))),
  readSource: (fileId, expectedScope, contentSha256) =>
    Effect.gen(function* () {
      // The document is read in the scope found here, so the workspace
      // it is published to is the one it was read in.
      const found = yield* studio.inActiveScope(expectedScope, (active) =>
        Effect.succeed({ ok: true as const, data: active }),
      );
      if (!found.ok) {
        return {
          ok: false,
          reason: "studio-unavailable",
          message: studioPublishNotices.studioUnavailable,
        } as const;
      }
      const active = found.data;
      const markdown = yield* readMarkdownAsDoc(studio, store, active, {
        fileId,
        contentSha256,
      });
      if (markdown !== null) {
        return markdown.ok ? { ...markdown, scope: active } : markdown;
      }
      const read = yield* studio.readDocument({ fileId, expectedScope: active });
      if (!read.ok) {
        return { ok: false, reason: "not-publishable", message: read.message } as const;
      }
      if (contentSha256 !== undefined && read.data.version.sha256 !== contentSha256) {
        const message = studioPublishNotices.docChanged;
        return { ok: false, reason: "changed", message } as const;
      }
      return { ok: true, scope: active, envelope: read.data.document } as const;
    }),
  recordCopy: (studioScope, fileId, copy) =>
    studio
      .inActiveScope(studioScope, (active) =>
        store.recordPublishedCopy(active, { ...copy, fileId }).pipe(
          Effect.as({ ok: true as const, data: null }),
          Effect.orElseSucceed(() => studioStoreFailed),
        ),
      )
      .pipe(
        Effect.flatMap((answer) =>
          answer.ok
            ? Effect.void
            : Effect.logWarning("Where a Studio file was published could not be recorded."),
        ),
      ),
  listCopies: (fileId, expectedScope) =>
    studio
      .inActiveScope(expectedScope, (active) =>
        store.listPublishedCopies(active, fileId).pipe(
          Effect.map((copies) => ({ ok: true as const, data: copies })),
          Effect.orElseSucceed(() => studioStoreFailed),
        ),
      )
      .pipe(Effect.map((answer) => (answer.ok ? answer.data : []))),
  // A kept request id is only ever a help: when Studio cannot read or keep
  // it, the publish goes on under the window's own.
  claimPending: (studioScope, key, attempt) =>
    studio
      .inActiveScope(studioScope, (active) =>
        store
          .claimPendingPublish(active, {
            ...key,
            requestId: attempt.requestId,
            title: attempt.title,
            seedSha256: attempt.seedSha256,
            startedAt: attempt.startedAt.toISOString(),
            keptSince: new Date(
              attempt.startedAt.getTime() - pendingPublishReusedForMs,
            ).toISOString(),
          })
          .pipe(
            Effect.map((requestId) => ({ ok: true as const, data: requestId })),
            Effect.orElseSucceed(() => studioStoreFailed),
          ),
      )
      .pipe(
        Effect.flatMap((answer) =>
          answer.ok
            ? Effect.succeed(answer.data)
            : Effect.as(
                Effect.logWarning("A pending Studio publish could not be kept."),
                attempt.requestId,
              ),
        ),
      ),
  forgetPending: (studioScope, key, requestId) =>
    keptInStudio(
      studio.inActiveScope(studioScope, (active) =>
        store.forgetPendingPublish(active, { ...key, requestId }).pipe(
          Effect.as({ ok: true as const, data: null }),
          Effect.orElseSucceed(() => studioStoreFailed),
        ),
      ),
    ),
});

/** Logs, without any id, a pending publish Studio could not forget. */
const keptInStudio = (work: Effect.Effect<{ readonly ok: boolean }>) =>
  Effect.flatMap(work, (answer) =>
    answer.ok ? Effect.void : Effect.logWarning("A pending Studio publish could not be forgotten."),
  );

const makeStudioPublish = Effect.gen(function* () {
  const studio = yield* Studio;
  const store = yield* StudioStore;
  const accounts = yield* Accounts;
  const server = yield* ServerApi;
  const docs = yield* Docs;
  const spaces = yield* Spaces;
  const scope = yield* Effect.scope;

  const deps: StudioPublisherDeps = {
    ...makeStudioSourceDeps(studio, store),
    tokenFor: (accountId) =>
      Effect.map(findSession(accounts, accountId), (lookup) =>
        lookup.found
          ? ({ found: true, token: lookup.session.token } as const)
          : ({ found: false, notice: lookup.notice } as const),
      ),
    send: (token, workspaceId, spaceId, request) =>
      server.publishToSpace(token, workspaceId, spaceId, request),
    stageImage: (token, workspaceId, spaceId, requestId, slotId, kind, bytes) =>
      server.stageSpacePublishImage(token, workspaceId, spaceId, requestId, slotId, kind, bytes),
    dropStaged: (token, workspaceId, spaceId, requestId) =>
      server.dropSpacePublish(token, workspaceId, spaceId, requestId),
    spaceNameOf: (studioScope, spaceId) =>
      Effect.map(spaces.view, (view) =>
        view.workspace !== null &&
        view.workspace.accountId === studioScope.accountId &&
        view.workspace.workspaceId === studioScope.workspaceId
          ? view.workspace.spaces.find((space) => space.id === spaceId)?.name
          : undefined,
      ),
    published: (studioScope) => docs.refresh(studioScope.accountId, studioScope.workspaceId),
    spacesChanged: (studioScope) => spaces.refresh(studioScope.accountId, studioScope.workspaceId),
    now: () => new Date(),
  };
  return StudioPublish.of(makeStudioPublisher(deps, scope));
});

export class StudioPublish extends Context.Service<StudioPublish, StudioPublisher>()(
  "@zeke/desktop/StudioPublish",
) {
  static readonly layer = Layer.effect(StudioPublish, makeStudioPublish);
}
