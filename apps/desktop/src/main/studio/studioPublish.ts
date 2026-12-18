import {
  type Doc,
  DocNotFound,
  InvalidWorkspaceRequest,
  NotSignedIn,
  SpaceActionNotAllowed,
  SpaceNotFound,
  type StudioDocumentEnvelope,
  type StudioScope,
  WorkspaceActionNotAllowed,
  WorkspaceNotFound,
} from "@zeke/shared";
import { isDocSeedTooLargeMessage } from "@zeke/shared/docSyncProtocol";
import { Context, Effect, Exit, Fiber, Layer, Result, type Scope } from "effect";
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
import { buildStudioPublishSeed } from "./studioPublishSeeds.ts";

/**
 * Publishing a copy of a Studio document into a Space, the same way for
 * every kind (`studioPublishKinds.ts`, `studioPublishSeeds.ts`):
 *
 * 1. The file's latest saved version is read in the active Studio scope;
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
 * Nothing here logs a title, a name or an id.
 */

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
  failure: SpacesCallFailure | DocNotFound,
  noun: string,
): StudioPublishAnswer => {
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

/** A running publish, and its sure answer once the server gave one. */
interface RunningPublish {
  readonly fiber: Fiber.Fiber<StudioPublishAnswer>;
  readonly settled: { answer: StudioPublishAnswer | null };
}

/** The publisher, with its running publishes kept in `scope`. */
export const makeStudioPublisher = (deps: StudioPublisherDeps, scope: Scope.Scope) => {
  const running = new Map<string, RunningPublish>();

  // `settled` takes the sure answer before the kept request id is
  // forgotten: a Cancel after that answers it, not `cancelled`, so the
  // window never keeps an id that nothing on this computer guards anymore.
  const run = (
    request: StudioPublishRequest,
    settled: RunningPublish["settled"],
  ): Effect.Effect<StudioPublishAnswer> =>
    Effect.gen(function* () {
      const source = yield* deps.readSource(request.fileId, request.expectedScope);
      if (!source.ok) {
        return failed(source.reason, source.message);
      }
      const seed = buildStudioPublishSeed(source.envelope);
      const noun = studioPublishKindOf(source.envelope.kind)?.noun ?? "document";
      if (!seed.ok) {
        return seed.reason === "too-large"
          ? failed("too-large", studioPublishTooLargeMessage(noun))
          : failed("not-publishable", studioPublishNotices.notPublishable);
      }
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
        seedSha256: seed.sha256,
        startedAt: deps.now(),
      });
      const sent = yield* deps
        .send(session.token, workspaceId, request.spaceId, {
          requestId,
          kind: seed.kind.docKind,
          title,
          seed: {
            snapshot: Buffer.from(seed.update).toString("base64"),
            formatVersion: seed.formatVersion,
          },
        })
        .pipe(Effect.result);
      if (Result.isFailure(sent)) {
        yield* Effect.logWarning(`Publishing to a Space failed: ${describeFailure(sent.failure)}`);
        if (
          sent.failure instanceof SpaceNotFound ||
          sent.failure instanceof SpaceActionNotAllowed
        ) {
          yield* deps.spacesChanged(source.scope);
        }
        const answer = failureAnswer(sent.failure, noun);
        if (isSure(answer)) {
          settled.answer = answer;
          yield* deps.forgetPending(source.scope, key, requestId);
        }
        return answer;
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
  "readSource" | "recordCopy" | "listCopies" | "claimPending" | "forgetPending"
> => ({
  readSource: (fileId, expectedScope) =>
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
      const read = yield* studio.readDocument({ fileId, expectedScope: active });
      if (!read.ok) {
        return { ok: false, reason: "not-publishable", message: read.message } as const;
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
