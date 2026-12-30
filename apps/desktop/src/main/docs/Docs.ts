import type {
  CreateDocCommentRequest,
  Doc,
  DocAgentRunDetail,
  DocAgentRunList,
  DocComment,
  DocCommentList,
  DocCommentReply,
  DocDetails,
  DocFolder,
  DocRole,
  DocShareTarget,
  DocsView,
  DocVersionDetail,
  DocVersionList,
  ExpectedDocPlace,
  PlacedItem,
  WorkspacePublicDocLinks,
} from "@zeke/shared";
import {
  DocFolderNotFound,
  DocNotFound,
  DocPlaceChanged,
  PublicDocLinkNotFound,
  PublicDocLinksDisabled,
  SpaceFolderNotFound,
  SpaceNotFound,
} from "@zeke/shared";
import {
  docCommentMaxMentions,
  normalizeDocCommentBody,
  normalizeDocCommentQuote,
  normalizeDocFolderName,
  normalizeDocTitle,
  truncateDocCommentQuote,
} from "@zeke/shared/docRules";
import { Context, Duration, Effect, Layer, Predicate, Result } from "effect";
import type {
  DocDetailsReadOptions,
  DocsAnswer,
  DocShareSlackPerson,
  SavedDocCopy,
} from "../../docsIpc.ts";
import type { AddedFilePlace } from "../../addedFilesIpc.ts";
import { boardNotDuplicated } from "../../whiteboardIpc.ts";
import { Accounts, type SignedInSession } from "../accounts/Accounts.ts";
import { describeFailure, findSession } from "../accounts/accountSessions.ts";
import { Cache } from "../cache/Cache.ts";
import {
  type DocsCallFailure,
  ServerApi,
  ServerUnreachable,
  type SpacesCallFailure,
} from "../ServerApi.ts";
import { makeSelectedWorkspaceCore } from "../workspaceLists/selectedWorkspaceList.ts";
import { Workspaces } from "../workspaces/Workspaces.ts";
import { docNotices, docsNoticeOf } from "./docNotices.ts";
import { DocSync } from "./DocSync.ts";
import type { CreatableDocKind } from "../../desktopDocKinds.ts";
import { newSpaceDocRequest } from "./newSpaceDocs.ts";
import {
  cachedListOf,
  type DocsState,
  docsFor,
  docsViewOf,
  isDocsOf,
  isOvertaken,
  isStaleLoad,
  noticeChangesDocs,
  withCached,
  withDetails,
  withDoc,
  withFolder,
  withActionApplied,
  withLoaded,
  withLoadFailed,
  withLoadStarted,
  withoutDoc,
  withoutFolder,
  withUnsentDocIds,
} from "./docsLists.ts";

/**
 * The selected workspace's docs and the person's folders, kept live, and
 * every action on them. The rules of the list are in `docsLists.ts`.
 *
 * - It follows the selected workspace and the accounts, and reads its
 *   list as the other lists of the selected workspace do
 *   (`workspaceLists/selectedWorkspaceList.ts`, which also keeps a token
 *   the server refused from the loads that start by themselves): a
 *   workspace shows at once from this computer's cache, then from the
 *   server, whose list the cache then keeps.
 * - It reads the list again on `DocsChanged`, and on each catch-up after
 *   a connection opened (a notice may have been lost): coalesced and a
 *   moment later, so a burst reads it once, never emptying what is shown
 *   meanwhile.
 * - An action (create, rename, move, arrange, delete, folders, sharing) asks the
 *   server and applies its answer to the list and the cache, and a load
 *   that started before it is not applied (`docsLists.ts`); it answers a
 *   calm sentence when it fails, never a thrown error. An action may name
 *   any workspace of a signed-in account (the server decides); only the
 *   one on screen has a list to change.
 * - Deleting a doc closes it if it is open, and forgets this computer's
 *   copies of it (`DocSync.closeAndForget`).
 * - A doc's comments are not kept here or in the cache: the window asks
 *   for them while it shows the doc to someone who may comment, and
 *   reads them again when `DocCommentsChanged` names the doc (or after a
 *   catch-up, when a notice may have been lost; `DocsListener`).
 * - What agents changed in a Space's doc is not kept here either: the window
 *   reads it while the doc is open, and again on `DocAgentRunsChanged`, as
 *   it does the comments.
 * - A doc's older versions are not kept here either: the window reads
 *   them while its History panel is open. Opening one as a new doc adds
 *   that new Private doc to the list; nothing here writes to the doc it
 *   came from.
 * - The workspace's public links (Settings › Docs, owners and admins) are
 *   not kept either: the window reads them while it shows them. Changing
 *   the switch reads the workspaces again, done or not, so the switch
 *   everyone's Share menu follows is the server's. A change that is done,
 *   and a doc's link found already off, read the docs again, whose
 *   public-link marks may have changed.
 *
 * Nothing here logs an id, a title or a name: fixed sentences, with at
 * most a failure's name.
 */

/** Which doc's comments changed; `docId` is `null` when any of the workspace's may have. */
export interface DocCommentsChange {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly docId: string | null;
}

/** Which doc's changes by agents are others now; `docId` as in {@link DocCommentsChange}. */
export type DocAgentRunsChange = DocCommentsChange;

/** Hears about every change, to pass it on to the window. */
export class DocsListener extends Context.Service<
  DocsListener,
  {
    changed(view: DocsView): Effect.Effect<void>;
    commentsChanged(change: DocCommentsChange): Effect.Effect<void>;
    agentRunsChanged(change: DocAgentRunsChange): Effect.Effect<void>;
  }
>()("@zeke/desktop/DocsListener") {}

/** The docs of one workspace as the server listed them, for the services that follow them. */
export interface ListedDocs {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly docIds: ReadonlySet<string>;
}

/** A new comment as the window sends it. */
export type NewDocComment = typeof CreateDocCommentRequest.Type;

/** A reply as the window sends it. */
export interface NewDocCommentReply {
  readonly body: string;
  readonly mentionedUserIds?: ReadonlyArray<string> | undefined;
}

/** How long a notice's reload waits, so a burst of notices reads the list once. */
export const docsReloadDelay = Duration.millis(400);

const refused = (message: string) => ({ status: "error", message }) as const;

/** `answer`, with the generic failure sentence replaced by `sentence`. */
const withFallback = <A>(answer: DocsAnswer<A>, sentence: string): DocsAnswer<A> =>
  answer.status === "done" || answer.message !== docNotices.failed ? answer : refused(sentence);

/** Runs `then` with the title as it is stored, or refuses one that cannot be. */
const withTitle = <A>(
  title: string,
  then: (normalized: string) => Effect.Effect<DocsAnswer<A>>,
) => {
  const normalized = normalizeDocTitle(title);
  return normalized === null ? Effect.succeed(refused(docNotices.badTitle)) : then(normalized);
};

/** Runs `then` with the comment's body as it is stored, or refuses one that cannot be. */
const withCommentBody = <A>(
  body: string,
  then: (normalized: string) => Effect.Effect<DocsAnswer<A>>,
) => {
  const normalized = normalizeDocCommentBody(body);
  return normalized === null ? Effect.succeed(refused(docNotices.badComment)) : then(normalized);
};

/** The people a comment mentions, each once, at most as many as the server keeps. */
const mentionsOf = (ids: ReadonlyArray<string> | undefined) =>
  [...new Set(ids ?? [])].slice(0, docCommentMaxMentions);

/** Runs `then` with the folder name as it is stored, or refuses one that cannot be. */
export const withFolderName = <A>(
  name: string,
  then: (normalized: string) => Effect.Effect<DocsAnswer<A>>,
) => {
  const normalized = normalizeDocFolderName(name);
  return normalized === null ? Effect.succeed(refused(docNotices.badFolderName)) : then(normalized);
};

const makeDocs = Effect.gen(function* () {
  const accounts = yield* Accounts;
  const server = yield* ServerApi;
  const cache = yield* Cache;
  const docSync = yield* DocSync;
  const listener = yield* DocsListener;
  const workspaces = yield* Workspaces;
  const scope = yield* Effect.scope;
  let lastLoad = 0;
  const followers: Array<(listed: ListedDocs) => Effect.Effect<void>> = [];

  /** The followers hear a list before the window does. */
  const tellFollowers = (latest: DocsState | undefined) => {
    if (latest === undefined || latest.status !== "loaded" || latest.fromCache) return Effect.void;
    const { accountId, workspaceId } = latest;
    const listed = { accountId, workspaceId, docIds: new Set(latest.docs.map(({ id }) => id)) };
    return Effect.forEach(followers, (follower) => follower(listed), { discard: true });
  };

  const list = yield* makeSelectedWorkspaceCore<DocsState>({
    name: "the docs",
    listFor: docsFor,
    reloadDelay: docsReloadDelay,
    publish: (latest) =>
      tellFollowers(latest).pipe(Effect.andThen(listener.changed(docsViewOf(latest)))),
    load: (held, session) => load(held, session),
    prepare: (accountId, workspaceId) =>
      Effect.gen(function* () {
        const cached = yield* cache.docList(accountId, workspaceId);
        const unsent = yield* cache.docIdsWithUnsent(accountId, workspaceId);
        yield* updateFor(
          accountId,
          workspaceId,
          (latest) => withUnsentDocIds(withCached(latest, cached), unsent),
          false,
        );
      }),
  });
  const current = list.current;

  /** `update` on the workspace, if it is the one held; the cache keeps the list it leaves. */
  const updateFor = (
    accountId: string,
    workspaceId: string,
    update: (latest: DocsState) => DocsState,
    save = true,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const saved = yield* list.modify((latest) => {
        if (!isDocsOf(latest, accountId, workspaceId)) {
          return [undefined, latest] as const;
        }
        const next = update(latest);
        return [next, next] as const;
      });
      if (save && saved !== undefined && saved.status === "loaded" && !saved.fromCache) {
        yield* cache.saveDocList(accountId, workspaceId, cachedListOf(saved));
      }
    });

  /** Reads which docs of the workspace have unsent edits again. */
  const refreshUnsent = (accountId: string, workspaceId: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (!isDocsOf(yield* current, accountId, workspaceId)) {
        return;
      }
      const ids = yield* cache.docIdsWithUnsent(accountId, workspaceId);
      yield* updateFor(accountId, workspaceId, (latest) => withUnsentDocIds(latest, ids), false);
    });

  /** Reads the list `held` from the server with `session`, and waits for it. */
  const load = (held: DocsState, session: SignedInSession): Effect.Effect<void> =>
    Effect.gen(function* () {
      const { accountId, workspaceId } = held;
      lastLoad += 1;
      const number = lastLoad;
      yield* updateFor(accountId, workspaceId, (latest) => withLoadStarted(latest, number), false);
      const answer = yield* server.listDocs(session.token, workspaceId).pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        yield* updateFor(accountId, workspaceId, (latest) =>
          withLoaded(latest, number, answer.success),
        );
        // Forked: the list's freshness never waits on an open or close of a
        // doc. Kinds never change which docs have unsent edits, so
        // `refreshUnsent` need not wait either.
        yield* Effect.forkIn(
          docSync.docsListed(accountId, workspaceId, answer.success.docs),
          scope,
        ).pipe(Effect.asVoid);
        const latest = yield* current;
        if (
          isDocsOf(latest, accountId, workspaceId) &&
          latest.load === number &&
          isStaleLoad(latest, number)
        ) {
          // An action changed the list while this load was out, so its answer
          // was dropped: read it again for any other change it held.
          yield* list.reloadSoon(accountId, workspaceId);
        }
      } else {
        yield* Effect.logWarning(`Loading the docs failed: ${describeFailure(answer.failure)}`);
        yield* list.noteRefusal(answer.failure, session);
        yield* updateFor(
          accountId,
          workspaceId,
          (latest) => withLoadFailed(latest, number, docNotices.notLoaded),
          false,
        );
      }
      yield* refreshUnsent(accountId, workspaceId);
    });

  /**
   * Runs `call` with the account's token, and answers its value or, when
   * it fails, a calm sentence. Nothing of the list changes.
   */
  const ask = <A>(
    accountId: string,
    workspaceId: string,
    what: string,
    call: (token: string) => Effect.Effect<A, DocsCallFailure | SpacesCallFailure>,
  ): Effect.Effect<DocsAnswer<A>> =>
    Effect.gen(function* () {
      const lookup = yield* findSession(accounts, accountId);
      if (!lookup.found) {
        return refused(lookup.notice);
      }
      const answer = yield* call(lookup.session.token).pipe(Effect.result);
      if (Result.isFailure(answer)) {
        yield* Effect.logWarning(`${what} failed: ${describeFailure(answer.failure)}`);
        yield* list.noteRefusal(answer.failure, lookup.session);
        if (
          answer.failure instanceof DocNotFound ||
          answer.failure instanceof DocFolderNotFound ||
          answer.failure instanceof SpaceNotFound ||
          answer.failure instanceof SpaceFolderNotFound ||
          answer.failure instanceof DocPlaceChanged ||
          answer.failure instanceof PublicDocLinkNotFound
        ) {
          // The list holds something gone (a doc, a folder, a public-link
          // mark) or no longer in its place: read it again.
          yield* list.reloadSoon(accountId, workspaceId);
        }
        if (answer.failure instanceof PublicDocLinksDisabled) {
          // The workspace's switch this app holds is out of date.
          yield* workspaces.reload(accountId);
        }
        return refused(docsNoticeOf(answer.failure));
      }
      return { status: "done", value: answer.success } as const;
    });

  /**
   * {@link ask}, then on success applies `apply` to the workspace's list
   * (and the cache). An answer overtaken while it was out (`isOvertaken`)
   * goes by `overtaken`: the list is read again instead, waited for, so the
   * window never sees the change go back and come again; a read of details
   * is not applied; a new doc, which opens at once, and a deleted one always are.
   */
  const act = <A>(
    accountId: string,
    workspaceId: string,
    what: string,
    call: (token: string) => Effect.Effect<A, DocsCallFailure | SpacesCallFailure>,
    apply: (latest: DocsState, answer: A) => DocsState,
    overtaken: "read-again" | "skip" | "apply" = "read-again",
  ): Effect.Effect<DocsAnswer<A>> =>
    Effect.gen(function* () {
      lastLoad += 1;
      const started = lastLoad;
      const answer = yield* ask(accountId, workspaceId, what, call);
      if (answer.status === "error") {
        return answer;
      }
      lastLoad += 1;
      const answered = lastLoad;
      let late = false;
      yield* updateFor(accountId, workspaceId, (latest) => {
        late = overtaken !== "apply" && isOvertaken(latest, started);
        if (late) return latest;
        const next = apply(latest, answer.value);
        // Reading changes nothing: an action out meanwhile is not overtaken by it.
        return overtaken === "skip" ? withActionApplied(next) : withActionApplied(next, answered);
      });
      if (late && overtaken === "read-again") {
        yield* list.refresh(accountId, workspaceId);
      }
      return answer;
    });

  /** A copy just saved joins the list. */
  const listCopy = (
    accountId: string,
    workspaceId: string,
    answer: DocsAnswer<SavedDocCopy<Doc>>,
  ) =>
    answer.status === "error"
      ? Effect.void
      : updateFor(accountId, workspaceId, (latest) =>
          withActionApplied(withDoc(latest, answer.value.doc)),
        ).pipe(Effect.andThen(list.reloadSoon(accountId, workspaceId)));

  /**
   * {@link ask} for a change of the workspace's public links; on success
   * the docs are read again, since their public-link marks may have
   * changed, and with `switched`, the workspaces too, for the switch.
   */
  const changePublicLinks = (
    accountId: string,
    workspaceId: string,
    what: string,
    call: (token: string) => Effect.Effect<WorkspacePublicDocLinks, DocsCallFailure>,
    switched: boolean,
  ): Effect.Effect<DocsAnswer<WorkspacePublicDocLinks>> =>
    Effect.gen(function* () {
      const answer = yield* ask(accountId, workspaceId, what, call);
      if (answer.status === "done") {
        yield* list.reloadSoon(accountId, workspaceId);
      }
      if (switched) {
        // Read again after a failure too: another admin may have moved it.
        yield* workspaces.reload(accountId);
      }
      return answer;
    });

  yield* docSync.followUnsent((accountId, workspaceId) =>
    Effect.forkIn(refreshUnsent(accountId, workspaceId), scope).pipe(Effect.asVoid),
  );
  yield* list.start((heard, held) =>
    Effect.gen(function* () {
      const { accountId, workspaceId } = held;
      if (Predicate.isTagged(heard.notice, "DocCommentsChanged")) {
        yield* listener.commentsChanged({ accountId, workspaceId, docId: heard.notice.docId });
        return;
      }
      if (Predicate.isTagged(heard.notice, "DocAgentRunsChanged")) {
        yield* listener.agentRunsChanged({ accountId, workspaceId, docId: heard.notice.docId });
        return;
      }
      if (heard.notice === "caught-up") {
        // Such a notice may have been lost too.
        yield* listener.commentsChanged({ accountId, workspaceId, docId: null });
        yield* listener.agentRunsChanged({ accountId, workspaceId, docId: null });
      }
      if (noticeChangesDocs(heard.notice)) {
        yield* list.reloadSoon(accountId, workspaceId);
      }
    }),
  );

  return Docs.of({
    view: Effect.map(current, docsViewOf),
    follow: (follower) =>
      Effect.suspend(() => {
        followers.push(follower);
        return Effect.flatMap(current, tellFollowers);
      }),
    refresh: list.refresh,
    createDoc: (accountId, workspaceId, { title: asked = "", folderId, kind = "doc" }) =>
      withTitle(asked, (title) =>
        act(
          accountId,
          workspaceId,
          "Creating a doc",
          (token) =>
            server.createDoc(token, workspaceId, {
              // A prose doc of the person's own starts untitled; the other kinds as in a Space.
              ...(kind === "doc" ? { title } : newSpaceDocRequest(kind)),
              ...(title === "" ? {} : { title }),
              ...(folderId === undefined ? {} : { folderId }),
            }),
          withDoc,
          "apply",
        ),
      ),
    createSpaceDoc: (accountId, workspaceId, spaceId, kind = "doc", folderId = null) =>
      act(
        accountId,
        workspaceId,
        "Creating a doc in a Space",
        (token) =>
          server.createSpaceDoc(token, workspaceId, spaceId, {
            ...newSpaceDocRequest(kind),
            ...(folderId === null ? {} : { folderId }),
          }),
        withDoc,
        "apply",
      ),
    readDocs: (accountId, workspaceId) =>
      Effect.gen(function* () {
        const answer = yield* ask(accountId, workspaceId, "Reading the docs for a file", (token) =>
          server.listDocs(token, workspaceId),
        );
        if (answer.status === "error") return answer;
        // It may hold a doc the list does not have yet.
        yield* list.reloadSoon(accountId, workspaceId);
        return { status: "done", value: answer.value.docs } as const;
      }),
    createDocFromState: (accountId, workspaceId, place, { title: asked, kind, update, after }) =>
      Effect.suspend(() => {
        let isLost = false;
        return withTitle(asked, (title) =>
          act(
            accountId,
            workspaceId,
            "Creating a doc from a file",
            (token) =>
              Effect.gen(function* () {
                const request = {
                  title,
                  kind,
                  seed: { snapshot: Buffer.from(update).toString("base64") },
                  ...(place.folderId === null ? {} : { folderId: place.folderId }),
                };
                const create: Effect.Effect<Doc, DocsCallFailure | SpacesCallFailure> =
                  place.kind === "personal"
                    ? server.createDoc(token, workspaceId, request)
                    : server.createSpaceDoc(token, workspaceId, place.spaceId, request);
                const doc = yield* create.pipe(
                  Effect.tapError((failure) =>
                    Effect.sync(() => {
                      isLost =
                        failure instanceof ServerUnreachable && failure.reason !== "no-server";
                    }),
                  ),
                );
                // It is on top already, and a server from before the order keeps none.
                if (after === null || doc.position === undefined) return doc;
                return yield* server
                  .arrangeDoc(token, workspaceId, doc.id, after, {
                    spaceId: place.kind === "space" ? place.spaceId : null,
                    folderId: place.folderId,
                  })
                  .pipe(Effect.orElseSucceed(() => doc));
              }),
            withDoc,
            "apply",
          ),
        ).pipe(Effect.map((answer) => (isLost ? ({ status: "lost" } as const) : answer)));
      }),
    renameDoc: (accountId, workspaceId, docId, title) =>
      withTitle(title, (normalized) =>
        act(
          accountId,
          workspaceId,
          "Renaming a doc",
          (token) => server.renameDoc(token, workspaceId, docId, normalized),
          withDoc,
        ),
      ),
    moveDoc: (accountId, workspaceId, docId, folderId) =>
      act(
        accountId,
        workspaceId,
        "Moving a doc",
        (token) => server.moveDoc(token, workspaceId, docId, folderId),
        withDoc,
      ),
    setDocSpaceFolder: (accountId, workspaceId, docId, folderId, spaceId) =>
      act(
        accountId,
        workspaceId,
        "Moving a doc in its Space",
        (token) => server.setDocSpaceFolder(token, workspaceId, docId, folderId, spaceId),
        withDoc,
      ),
    arrangeDoc: (accountId, workspaceId, docId, after, place) =>
      act(
        accountId,
        workspaceId,
        "Arranging a doc",
        (token) => server.arrangeDoc(token, workspaceId, docId, after, place),
        withDoc,
      ),
    deleteDoc: (accountId, workspaceId, docId) =>
      Effect.gen(function* () {
        const answer = yield* act(
          accountId,
          workspaceId,
          "Deleting a doc",
          (token) => server.deleteDoc(token, workspaceId, docId),
          (latest) => withoutDoc(latest, docId),
          "apply",
        );
        if (answer.status === "error") {
          return answer;
        }
        yield* docSync.closeAndForget(accountId, workspaceId, docId);
        return { status: "done", value: null } as const;
      }),
    createFolder: (accountId, workspaceId, name) =>
      withFolderName(name, (normalized) =>
        act(
          accountId,
          workspaceId,
          "Creating a doc folder",
          (token) => server.createDocFolder(token, workspaceId, normalized),
          withFolder,
        ),
      ),
    renameFolder: (accountId, workspaceId, folderId, name) =>
      withFolderName(name, (normalized) =>
        act(
          accountId,
          workspaceId,
          "Renaming a doc folder",
          (token) => server.renameDocFolder(token, workspaceId, folderId, normalized),
          withFolder,
        ),
      ),
    arrangeFolder: (accountId, workspaceId, folderId, after) =>
      act(
        accountId,
        workspaceId,
        "Arranging a doc folder",
        (token) => server.arrangeDocFolder(token, workspaceId, folderId, after),
        withFolder,
      ),
    deleteFolder: (accountId, workspaceId, folderId) =>
      Effect.map(
        act(
          accountId,
          workspaceId,
          "Deleting a doc folder",
          (token) => server.deleteDocFolder(token, workspaceId, folderId),
          (latest, deleted) => withoutFolder(latest, deleted.id, deleted.movedDocIds),
        ),
        (answer) =>
          answer.status === "error" ? answer : ({ status: "done", value: null } as const),
      ),
    getDocDetails: (accountId, workspaceId, docId, options) =>
      act(
        accountId,
        workspaceId,
        "Reading a doc's details",
        (token) => server.getDoc(token, workspaceId, docId, options),
        withDetails,
        "skip",
      ),
    shareDoc: (accountId, workspaceId, docId, target, role) =>
      act(
        accountId,
        workspaceId,
        "Sharing a doc",
        (token) => server.shareDoc(token, workspaceId, docId, { target, role }),
        withDetails,
      ),
    unshareDoc: (accountId, workspaceId, docId, target) =>
      act(
        accountId,
        workspaceId,
        "Unsharing a doc",
        (token) => server.unshareDoc(token, workspaceId, docId, { target }),
        withDetails,
      ),
    makeDocPrivate: (accountId, workspaceId, docId) =>
      act(
        accountId,
        workspaceId,
        "Moving a doc to Private",
        (token) => server.makeDocPrivate(token, workspaceId, docId),
        withDetails,
      ),
    moveDocToSpace: (accountId, workspaceId, docId, spaceId, folderId = null) =>
      act(
        accountId,
        workspaceId,
        "Moving a doc to a Space",
        (token) => server.moveDocToSpace(token, workspaceId, docId, spaceId, folderId),
        withDetails,
      ),
    setDocPublicLink: (accountId, workspaceId, docId, enabled) =>
      act(
        accountId,
        workspaceId,
        enabled ? "Turning on a doc's public link" : "Turning off a doc's public link",
        (token) => server.setDocPublicLink(token, workspaceId, docId, enabled),
        withDetails,
      ),
    searchShareSlackPeople: (accountId, workspaceId, query) =>
      Effect.gen(function* () {
        const lookup = yield* findSession(accounts, accountId);
        if (!lookup.found) {
          return [];
        }
        // The server refuses guests and a workspace with no Slack: both show no one.
        const page = yield* server
          .listSlackPeople(lookup.session.token, workspaceId, {
            query,
            cursor: null,
            show: { tab: "members", filter: "all" },
          })
          .pipe(Effect.result);
        if (Result.isFailure(page)) {
          return [];
        }
        return page.success.people.flatMap((person) =>
          person.match === null && !person.external && person.kind === "person"
            ? [{ id: person.id, name: person.name }]
            : [],
        );
      }),
    saveUnsentDocCopy: (accountId, workspaceId, docId, title) =>
      docSync
        .saveUnsentDocCopy(accountId, workspaceId, docId, title)
        .pipe(Effect.tap((answer) => listCopy(accountId, workspaceId, answer))),
    duplicateWhiteboard: ({ accountId, workspaceId, docId, title, update }) =>
      docSync.duplicateWhiteboard(accountId, workspaceId, docId, title, update).pipe(
        Effect.tap((answer) => listCopy(accountId, workspaceId, answer)),
        Effect.map((answer) =>
          answer.status === "error" && answer.message === docNotices.copyFailed
            ? refused(boardNotDuplicated)
            : answer,
        ),
      ),
    discardUnsentDocUpdates: (accountId, workspaceId, docId) =>
      docSync
        .discardUnsentDocUpdates(accountId, workspaceId, docId)
        .pipe(Effect.as({ status: "done", value: null } as const)),
    listComments: (accountId, workspaceId, docId) =>
      Effect.map(
        ask(accountId, workspaceId, "Loading a doc's comments", (token) =>
          server.listDocComments(token, workspaceId, docId),
        ),
        (answer) => withFallback(answer, docNotices.commentsNotLoaded),
      ),
    createComment: (accountId, workspaceId, docId, request) =>
      withCommentBody(request.body, (body) => {
        const quote = normalizeDocCommentQuote(truncateDocCommentQuote(request.quote)) ?? "";
        return ask(accountId, workspaceId, "Commenting on a doc", (token) =>
          server.createDocComment(token, workspaceId, docId, {
            body,
            quote,
            // A block's comment marks no text: the anchor is left out for it.
            ...(request.targetBlockId === undefined || request.targetBlockId === null
              ? { anchor: request.anchor ?? null }
              : { targetBlockId: request.targetBlockId }),
            mentionedUserIds: mentionsOf(request.mentionedUserIds),
          }),
        );
      }),
    replyToComment: (accountId, workspaceId, docId, commentId, request) =>
      withCommentBody(request.body, (body) =>
        ask(accountId, workspaceId, "Replying to a doc comment", (token) =>
          server.replyToDocComment(token, workspaceId, docId, commentId, {
            body,
            mentionedUserIds: mentionsOf(request.mentionedUserIds),
          }),
        ),
      ),
    setCommentResolved: (accountId, workspaceId, docId, commentId, resolved) =>
      ask(
        accountId,
        workspaceId,
        resolved ? "Resolving a doc comment" : "Reopening a doc comment",
        (token) => server.setDocCommentResolved(token, workspaceId, docId, commentId, resolved),
      ),
    listAgentRuns: (accountId, workspaceId, docId) =>
      Effect.map(
        ask(accountId, workspaceId, "Loading what agents changed in a doc", (token) =>
          server.listDocAgentRuns(token, workspaceId, docId),
        ),
        (answer) => withFallback(answer, docNotices.agentRunsNotLoaded),
      ),
    getAgentRun: (accountId, workspaceId, docId, runId) =>
      Effect.map(
        ask(accountId, workspaceId, "Reading what an agent changed in a doc", (token) =>
          server.getDocAgentRun(token, workspaceId, docId, runId),
        ),
        (answer) => withFallback(answer, docNotices.agentRunsNotLoaded),
      ),
    undoAgentRun: (accountId, workspaceId, docId, runId) =>
      Effect.gen(function* () {
        // The server keeps what people edited since, and can only know of edits it has.
        if (!(yield* docSync.flushPending(accountId, workspaceId, docId))) {
          return { status: "error", message: docNotices.agentUndoWaits } as const;
        }
        const answer = yield* ask(
          accountId,
          workspaceId,
          "Undoing what an agent changed in a doc",
          (token) => server.undoDocAgentRun(token, workspaceId, docId, runId),
        );
        return withFallback(answer, docNotices.agentUndoFailed);
      }),
    listVersions: (accountId, workspaceId, docId) =>
      Effect.map(
        ask(accountId, workspaceId, "Loading a doc's versions", (token) =>
          server.listDocVersions(token, workspaceId, docId),
        ),
        (answer) => withFallback(answer, docNotices.versionsNotLoaded),
      ),
    getVersion: (accountId, workspaceId, docId, versionId) =>
      Effect.map(
        ask(accountId, workspaceId, "Reading a doc version", (token) =>
          server.getDocVersion(token, workspaceId, docId, versionId),
        ),
        (answer) => withFallback(answer, docNotices.versionNotLoaded),
      ),
    copyVersion: (accountId, workspaceId, docId, versionId) =>
      Effect.gen(function* () {
        const answer = yield* act(
          accountId,
          workspaceId,
          "Opening a doc version as a new doc",
          (token) => server.copyDocVersion(token, workspaceId, docId, versionId),
          withDoc,
          "apply",
        );
        return withFallback(answer, docNotices.versionCopyFailed);
      }),
    listWorkspacePublicLinks: (accountId, workspaceId) =>
      Effect.map(
        ask(accountId, workspaceId, "Loading the workspace's public doc links", (token) =>
          server.listWorkspacePublicDocLinks(token, workspaceId),
        ),
        (answer) => withFallback(answer, docNotices.publicLinksNotLoaded),
      ),
    setWorkspacePublicLinks: (accountId, workspaceId, enabled) =>
      changePublicLinks(
        accountId,
        workspaceId,
        enabled
          ? "Turning on public doc links for a workspace"
          : "Turning off public doc links for a workspace",
        (token) => server.setWorkspacePublicDocLinks(token, workspaceId, enabled),
        true,
      ),
    revokeWorkspacePublicLink: (accountId, workspaceId, docId) =>
      changePublicLinks(
        accountId,
        workspaceId,
        "Turning off a doc's public link from Settings",
        (token) => server.revokeWorkspacePublicDocLink(token, workspaceId, docId),
        false,
      ),
  });
});

export class Docs extends Context.Service<
  Docs,
  {
    /** The selected workspace's docs, as the window gets them. */
    readonly view: Effect.Effect<DocsView>;
    /**
     * Runs `follower` with the docs of the workspace on screen, now and after
     * every change, once the server has listed them: never with a cached
     * list. It runs inside the change, so it must not wait for the server.
     */
    follow(follower: (listed: ListedDocs) => Effect.Effect<void>): Effect.Effect<void>;
    /** Reads the docs of the workspace on screen again, now (Try again). */
    refresh(accountId: string, workspaceId: string): Effect.Effect<void>;
    createDoc(
      accountId: string,
      workspaceId: string,
      request: {
        readonly title?: string | undefined;
        readonly folderId?: string | null | undefined;
        readonly kind?: CreatableDocKind | undefined;
      },
    ): Effect.Effect<DocsAnswer<Doc>>;
    /**
     * A new document of `kind` in a Space (its editors only): "Untitled
     * doc", or "Untitled sheet" with one empty sheet
     * (`newSpaceDocs.ts`). It joins this list at once, which a Space's
     * home, the sidebar and ⌘T all read.
     */
    createSpaceDoc(
      accountId: string,
      workspaceId: string,
      spaceId: string,
      kind?: CreatableDocKind,
      /** The Space's folder it is made in; its top without one. */
      folderId?: string | null,
    ): Effect.Effect<DocsAnswer<Doc>>;
    /** The workspace's docs as the server has them now, whatever is on screen. */
    readDocs(accountId: string, workspaceId: string): Effect.Effect<DocsAnswer<ReadonlyArray<Doc>>>;
    /**
     * A new document holding `update`, its whole Yjs state (a file of the
     * person's computer: `addedFiles/`), in Personal or in a Space they may
     * edit, right after `after` there, or on top when that is gone. `lost`:
     * no answer came, and the server may have made it all the same.
     */
    createDocFromState(
      accountId: string,
      workspaceId: string,
      place: AddedFilePlace,
      doc: {
        readonly title: string;
        readonly kind: "doc" | "sheets";
        readonly update: Uint8Array;
        readonly after: PlacedItem | null;
      },
    ): Effect.Effect<DocsAnswer<Doc> | { readonly status: "lost" }>;
    renameDoc(
      accountId: string,
      workspaceId: string,
      docId: string,
      title: string,
    ): Effect.Effect<DocsAnswer<Doc>>;
    moveDoc(
      accountId: string,
      workspaceId: string,
      docId: string,
      folderId: string | null,
    ): Effect.Effect<DocsAnswer<Doc>>;
    /**
     * Puts a document of the Space `spaceId` in one of its folders, or out of
     * any (its editors); refused once the doc is in another Space.
     */
    setDocSpaceFolder(
      accountId: string,
      workspaceId: string,
      docId: string,
      folderId: string | null,
      spaceId: string,
    ): Effect.Effect<DocsAnswer<Doc>>;
    /** Puts the doc right after another item of `place`, where the window has it, or on top. */
    arrangeDoc(
      accountId: string,
      workspaceId: string,
      docId: string,
      after: PlacedItem | null,
      place: ExpectedDocPlace,
    ): Effect.Effect<DocsAnswer<Doc>>;
    deleteDoc(
      accountId: string,
      workspaceId: string,
      docId: string,
    ): Effect.Effect<DocsAnswer<null>>;
    createFolder(
      accountId: string,
      workspaceId: string,
      name: string,
    ): Effect.Effect<DocsAnswer<DocFolder>>;
    renameFolder(
      accountId: string,
      workspaceId: string,
      folderId: string,
      name: string,
    ): Effect.Effect<DocsAnswer<DocFolder>>;
    /** Puts the folder right after another of the person's own docs and folders, or on top. */
    arrangeFolder(
      accountId: string,
      workspaceId: string,
      folderId: string,
      after: PlacedItem | null,
    ): Effect.Effect<DocsAnswer<DocFolder>>;
    deleteFolder(
      accountId: string,
      workspaceId: string,
      folderId: string,
    ): Effect.Effect<DocsAnswer<null>>;
    getDocDetails(
      accountId: string,
      workspaceId: string,
      docId: string,
      options?: DocDetailsReadOptions,
    ): Effect.Effect<DocsAnswer<DocDetails>>;
    shareDoc(
      accountId: string,
      workspaceId: string,
      docId: string,
      target: DocShareTarget,
      role: DocRole,
    ): Effect.Effect<DocsAnswer<DocDetails>>;
    unshareDoc(
      accountId: string,
      workspaceId: string,
      docId: string,
      target: DocShareTarget,
    ): Effect.Effect<DocsAnswer<DocDetails>>;
    /** Removes every entry from the doc's access list, or takes it out of its Space; it is Private again. */
    makeDocPrivate(
      accountId: string,
      workspaceId: string,
      docId: string,
    ): Effect.Effect<DocsAnswer<DocDetails>>;
    /** Moves a doc of the person's own into a Space where they can edit, or between Spaces. */
    moveDocToSpace(
      accountId: string,
      workspaceId: string,
      docId: string,
      spaceId: string,
      /** The Space's folder it goes in; its top without one. */
      folderId?: string | null,
    ): Effect.Effect<DocsAnswer<DocDetails>>;
    /** Turns the doc's public link on (a new address each time) or off; its owner and editors only. */
    setDocPublicLink(
      accountId: string,
      workspaceId: string,
      docId: string,
      enabled: boolean,
    ): Effect.Effect<DocsAnswer<DocDetails>>;
    /**
     * People only on Slack whose name holds `query`, matched to no member,
     * for the share picker to show greyed out. Empty when the server
     * refuses (a guest, no Slack).
     */
    searchShareSlackPeople(
      accountId: string,
      workspaceId: string,
      query: string,
    ): Effect.Effect<ReadonlyArray<DocShareSlackPerson>>;
    /** See `DocSync.saveUnsentDocCopy`; the new doc joins the list. */
    saveUnsentDocCopy(
      accountId: string,
      workspaceId: string,
      docId: string,
      title: string,
    ): Effect.Effect<DocsAnswer<SavedDocCopy<Doc>>>;
    /** See `DocSync.duplicateWhiteboard`; the new board joins the list. */
    duplicateWhiteboard(board: {
      readonly accountId: string;
      readonly workspaceId: string;
      readonly docId: string;
      readonly title: string;
      readonly update: Uint8Array;
    }): Effect.Effect<DocsAnswer<SavedDocCopy<Doc>>>;
    discardUnsentDocUpdates(
      accountId: string,
      workspaceId: string,
      docId: string,
    ): Effect.Effect<DocsAnswer<null>>;
    /** The doc's comments, open and resolved; a viewer is refused. */
    listComments(
      accountId: string,
      workspaceId: string,
      docId: string,
    ): Effect.Effect<DocsAnswer<DocCommentList>>;
    /** A new comment; the doc's room marks the anchored text, or it stands on a block. */
    createComment(
      accountId: string,
      workspaceId: string,
      docId: string,
      request: NewDocComment,
    ): Effect.Effect<DocsAnswer<DocComment>>;
    replyToComment(
      accountId: string,
      workspaceId: string,
      docId: string,
      commentId: string,
      request: NewDocCommentReply,
    ): Effect.Effect<DocsAnswer<DocCommentReply>>;
    /** Resolves the comment, or reopens it (`false`). */
    setCommentResolved(
      accountId: string,
      workspaceId: string,
      docId: string,
      commentId: string,
      resolved: boolean,
    ): Effect.Effect<DocsAnswer<DocComment>>;
    /** What agents changed in a Space's prose doc, the latest first; everyone who has the doc. */
    listAgentRuns(
      accountId: string,
      workspaceId: string,
      docId: string,
    ): Effect.Effect<DocsAnswer<DocAgentRunList>>;
    /** One of them with where its changes are. */
    getAgentRun(
      accountId: string,
      workspaceId: string,
      docId: string,
      runId: string,
    ): Effect.Effect<DocsAnswer<DocAgentRunDetail>>;
    /** Takes back what nobody edited since; editors only (`edit` role). */
    undoAgentRun(
      accountId: string,
      workspaceId: string,
      docId: string,
      runId: string,
    ): Effect.Effect<DocsAnswer<DocAgentRunDetail>>;
    /** The doc's older versions, newest first; editors only (`edit` role). */
    listVersions(
      accountId: string,
      workspaceId: string,
      docId: string,
    ): Effect.Effect<DocsAnswer<DocVersionList>>;
    /** One older version with its Yjs state, to show read-only. */
    getVersion(
      accountId: string,
      workspaceId: string,
      docId: string,
      versionId: string,
    ): Effect.Effect<DocsAnswer<DocVersionDetail>>;
    /** Opens the version as a new Private doc of the person's own; it joins the list. */
    copyVersion(
      accountId: string,
      workspaceId: string,
      docId: string,
      versionId: string,
    ): Effect.Effect<DocsAnswer<Doc>>;
    /** The workspace's public links switch and every doc with a link on; owners and admins. */
    listWorkspacePublicLinks(
      accountId: string,
      workspaceId: string,
    ): Effect.Effect<DocsAnswer<WorkspacePublicDocLinks>>;
    /** Turns public links on or off for the whole workspace; off turns every link off. */
    setWorkspacePublicLinks(
      accountId: string,
      workspaceId: string,
      enabled: boolean,
    ): Effect.Effect<DocsAnswer<WorkspacePublicDocLinks>>;
    /** Turns one doc's public link off, whether or not the person has the doc. */
    revokeWorkspacePublicLink(
      accountId: string,
      workspaceId: string,
      docId: string,
    ): Effect.Effect<DocsAnswer<WorkspacePublicDocLinks>>;
  }
>()("@zeke/desktop/Docs") {
  static readonly layer = Layer.effect(Docs, makeDocs);
}
