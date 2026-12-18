import {
  type Doc,
  InvalidWorkspaceRequest,
  NotSignedIn,
  SpaceActionNotAllowed,
  SpaceNotFound,
  type StudioDocumentEnvelope,
  type StudioScope,
  WorkspaceActionNotAllowed,
  WorkspaceNotFound,
} from "@zeke/shared";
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
  studioPublishMaxMegabytes,
  studioPublishTooLargeMessage,
} from "../../studioPublishKinds.ts";
import { Accounts } from "../accounts/Accounts.ts";
import { describeFailure, findSession } from "../accounts/accountSessions.ts";
import { callNotices } from "../docs/docNotices.ts";
import { Docs } from "../docs/Docs.ts";
import { ServerApi, ServerUnreachable, type SpacesCallFailure } from "../ServerApi.ts";
import { Spaces } from "../spaces/Spaces.ts";
import { StudioStore } from "./store/StudioStore.ts";
import { Studio } from "./Studio.ts";
import { buildStudioPublishSeed } from "./studioPublishSeeds.ts";

/**
 * Publishing a copy of a Studio document into a Space, the same way for
 * every kind (`studioPublishKinds.ts`, `studioPublishSeeds.ts`):
 *
 * 1. The file's latest saved version is read in the active Studio scope;
 *    the Space is in that scope's workspace, published with its account's
 *    session, which never leaves the main process.
 * 2. Its seed is built and its size checked before anything is sent.
 * 3. One request, under the window's request id. The same id sent again
 *    (Try again, or a second click while the first runs) answers the same
 *    document: here by joining the publish still running, on the server by
 *    the id itself (`SpacePublishes.ts` in `@zeke/shared`).
 * 4. Once the Space answers, where and when is recorded on the Studio file,
 *    on this computer only. Nothing syncs between the two copies after.
 *
 * Cancelling interrupts the request (its `fetch` is aborted). A request the
 * server had already taken may still finish there; publishing again with
 * the same request id then answers that document instead of a second one.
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
  ) => Effect.Effect<Doc, SpacesCallFailure>;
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
  /** The Space has a new document: the docs list reads it now. */
  readonly published: (scope: StudioScope) => Effect.Effect<void>;
  /** The person's role in the Space, or the Space itself, changed: the list reads again. */
  readonly spacesChanged: (scope: StudioScope) => Effect.Effect<void>;
  readonly now: () => Date;
}

export const studioPublishNotices = {
  notPublishable: "This file can't be published to a Space.",
  spaceGone: "This Space is not available any more. Nothing was published.",
  notAllowed: "You can no longer edit this Space, so nothing was published to it.",
  refused: `The Space could not take this copy. It must be under ${studioPublishMaxMegabytes} MB. Nothing was published.`,
  failed: "Publishing didn't work. Nothing was published. Try again in a moment.",
  unreachable: "Zeke could not reach the server. Nothing was published. Try again in a moment.",
} as const;

const failed = (reason: StudioPublishFailureReason, message: string): StudioPublishAnswer => ({
  status: "failed",
  reason,
  message,
});

/** The answer for a publish the server or the network refused. */
const failureAnswer = (failure: SpacesCallFailure): StudioPublishAnswer => {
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
    return failed("failed", studioPublishNotices.refused);
  }
  return failed("failed", studioPublishNotices.failed);
};

export interface StudioPublisher {
  readonly publish: (request: StudioPublishRequest) => Effect.Effect<StudioPublishAnswer>;
  readonly cancel: (requestId: string) => Effect.Effect<boolean>;
  readonly listCopies: (
    fileId: string,
    expectedScope: StudioScope | undefined,
  ) => Effect.Effect<ReadonlyArray<StudioPublishedCopy>>;
}

/** The publisher, with its running publishes kept in `scope`. */
export const makeStudioPublisher = (deps: StudioPublisherDeps, scope: Scope.Scope) => {
  const running = new Map<string, Fiber.Fiber<StudioPublishAnswer>>();

  const run = (request: StudioPublishRequest): Effect.Effect<StudioPublishAnswer> =>
    Effect.gen(function* () {
      const source = yield* deps.readSource(request.fileId, request.expectedScope);
      if (!source.ok) {
        return failed(source.reason, source.message);
      }
      const seed = buildStudioPublishSeed(source.envelope);
      if (!seed.ok) {
        const noun = studioPublishKindOf(source.envelope.kind)?.noun ?? "document";
        return seed.reason === "too-large"
          ? failed("too-large", studioPublishTooLargeMessage(noun))
          : failed("not-publishable", studioPublishNotices.notPublishable);
      }
      const { accountId, workspaceId } = source.scope;
      const session = yield* deps.tokenFor(accountId);
      if (!session.found) {
        return failed("not-signed-in", session.notice);
      }
      const title = request.title.trim();
      const sent = yield* deps
        .send(session.token, workspaceId, request.spaceId, {
          requestId: request.requestId,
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
        return failureAnswer(sent.failure);
      }
      const doc = sent.success;
      const copy: StudioPublishedCopy = {
        requestId: request.requestId,
        spaceId: doc.spaceId ?? request.spaceId,
        spaceName: (yield* deps.spaceNameOf(source.scope, request.spaceId)) ?? "",
        docId: doc.id,
        title: doc.title,
        publishedAt: deps.now().toISOString(),
      };
      yield* deps.recordCopy(source.scope, request.fileId, copy);
      yield* deps.published(source.scope);
      return { status: "published", copy } as const;
    });

  const publish = (request: StudioPublishRequest): Effect.Effect<StudioPublishAnswer> =>
    Effect.gen(function* () {
      let fiber = running.get(request.requestId);
      if (fiber === undefined) {
        fiber = yield* Effect.forkIn(run(request), scope);
        running.set(request.requestId, fiber);
      }
      const exit = yield* Fiber.await(fiber);
      // Done: a later publish under this id (Try again) starts afresh.
      if (running.get(request.requestId) === fiber) {
        running.delete(request.requestId);
      }
      if (Exit.isSuccess(exit)) {
        return exit.value;
      }
      return Exit.hasInterrupts(exit)
        ? ({ status: "cancelled" } as const)
        : failed("failed", studioPublishNotices.failed);
    });

  const cancel = (requestId: string): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const fiber = running.get(requestId);
      if (fiber === undefined) {
        return false;
      }
      yield* Fiber.interrupt(fiber);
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
): Pick<StudioPublisherDeps, "readSource" | "recordCopy" | "listCopies"> => ({
  readSource: (fileId, expectedScope) =>
    Effect.gen(function* () {
      // The document is read in the scope found here, so the workspace
      // it is published to is the one it was read in.
      const found = yield* studio.inActiveScope(expectedScope, (active) =>
        Effect.succeed({ ok: true as const, data: active }),
      );
      if (!found.ok) {
        return { ok: false, reason: "not-signed-in", message: found.message } as const;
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
          Effect.orElseSucceed(() => storeFailed),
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
          Effect.orElseSucceed(() => storeFailed),
        ),
      )
      .pipe(Effect.map((answer) => (answer.ok ? answer.data : []))),
});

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

const storeFailed = { ok: false, error: "storage_error", message: "" } as const;

export class StudioPublish extends Context.Service<StudioPublish, StudioPublisher>()(
  "@zeke/desktop/StudioPublish",
) {
  static readonly layer = Layer.effect(StudioPublish, makeStudioPublish);
}
