import type { Doc, DocDetails, DocFolder, DocRole, DocShareTarget, DocsView } from "@zeke/shared";
import { DocFolderNotFound, DocNotFound } from "@zeke/shared";
import { normalizeDocFolderName, normalizeDocTitle } from "@zeke/shared/docRules";
import { Context, Duration, Effect, Layer, Result } from "effect";
import type { DocsAnswer, DocShareSlackPerson } from "../../docsIpc.ts";
import { Accounts, type SignedInSession } from "../accounts/Accounts.ts";
import { describeFailure, findSession } from "../accounts/accountSessions.ts";
import { Cache } from "../cache/Cache.ts";
import { type DocsCallFailure, ServerApi } from "../ServerApi.ts";
import { makeSelectedWorkspaceCore } from "../workspaceLists/selectedWorkspaceList.ts";
import { docNotices, docsNoticeOf } from "./docNotices.ts";
import { DocSync } from "./DocSync.ts";
import {
  cachedListOf,
  type DocsState,
  docsFor,
  docsViewOf,
  isDocsOf,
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
 * - An action (create, rename, move, delete, folders, sharing) asks the
 *   server and applies its answer to the list and the cache, and a load
 *   that started before it is not applied (`docsLists.ts`); it answers a
 *   calm sentence when it fails, never a thrown error. An action may name
 *   any workspace of a signed-in account (the server decides); only the
 *   one on screen has a list to change.
 * - Deleting a doc closes it if it is open, and forgets this computer's
 *   copies of it (`DocSync.closeAndForget`).
 *
 * Nothing here logs an id, a title or a name: fixed sentences, with at
 * most a failure's name.
 */

/** Hears about every change, to pass it on to the window. */
export class DocsListener extends Context.Service<
  DocsListener,
  { changed(view: DocsView): Effect.Effect<void> }
>()("@zeke/desktop/DocsListener") {}

/** How long a notice's reload waits, so a burst of notices reads the list once. */
export const docsReloadDelay = Duration.millis(400);

const refused = (message: string) => ({ status: "error", message }) as const;

/** Runs `then` with the title as it is stored, or refuses one that cannot be. */
const withTitle = <A>(
  title: string,
  then: (normalized: string) => Effect.Effect<DocsAnswer<A>>,
) => {
  const normalized = normalizeDocTitle(title);
  return normalized === null ? Effect.succeed(refused(docNotices.badTitle)) : then(normalized);
};

/** Runs `then` with the folder name as it is stored, or refuses one that cannot be. */
const withFolderName = <A>(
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
  const scope = yield* Effect.scope;
  let lastLoad = 0;

  const list = yield* makeSelectedWorkspaceCore<DocsState>({
    name: "the docs",
    listFor: docsFor,
    reloadDelay: docsReloadDelay,
    publish: (latest) => listener.changed(docsViewOf(latest)),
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
   * Runs `call` with the account's token; on success applies `apply` to the
   * workspace's list (and the cache), on failure answers a calm sentence.
   */
  const act = <A>(
    accountId: string,
    workspaceId: string,
    what: string,
    call: (token: string) => Effect.Effect<A, DocsCallFailure>,
    apply: (latest: DocsState, answer: A) => DocsState,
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
        if (answer.failure instanceof DocNotFound || answer.failure instanceof DocFolderNotFound) {
          // The list holds something gone: read it again.
          yield* list.reloadSoon(accountId, workspaceId);
        }
        return refused(docsNoticeOf(answer.failure));
      }
      yield* updateFor(accountId, workspaceId, (latest) =>
        withActionApplied(apply(latest, answer.success)),
      );
      return { status: "done", value: answer.success } as const;
    });

  yield* docSync.followUnsent((accountId, workspaceId) =>
    Effect.forkIn(refreshUnsent(accountId, workspaceId), scope).pipe(Effect.asVoid),
  );
  yield* list.start((heard, held) =>
    noticeChangesDocs(heard.notice)
      ? list.reloadSoon(held.accountId, held.workspaceId)
      : Effect.void,
  );

  return Docs.of({
    view: Effect.map(current, docsViewOf),
    refresh: list.refresh,
    createDoc: (accountId, workspaceId, request) =>
      withTitle(request.title ?? "", (title) =>
        act(
          accountId,
          workspaceId,
          "Creating a doc",
          (token) =>
            server.createDoc(token, workspaceId, {
              title,
              ...(request.folderId === undefined ? {} : { folderId: request.folderId }),
            }),
          withDoc,
        ),
      ),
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
    deleteDoc: (accountId, workspaceId, docId) =>
      Effect.gen(function* () {
        const answer = yield* act(
          accountId,
          workspaceId,
          "Deleting a doc",
          (token) => server.deleteDoc(token, workspaceId, docId),
          (latest) => withoutDoc(latest, docId),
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
    getDocDetails: (accountId, workspaceId, docId) =>
      act(
        accountId,
        workspaceId,
        "Reading a doc's details",
        (token) => server.getDoc(token, workspaceId, docId),
        withDetails,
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
      Effect.gen(function* () {
        const answer = yield* docSync.saveUnsentDocCopy(accountId, workspaceId, docId, title);
        if (answer.status === "done") {
          yield* updateFor(accountId, workspaceId, (latest) =>
            withActionApplied(withDoc(latest, answer.value)),
          );
          yield* list.reloadSoon(accountId, workspaceId);
        }
        return answer;
      }),
    discardUnsentDocUpdates: (accountId, workspaceId, docId) =>
      docSync
        .discardUnsentDocUpdates(accountId, workspaceId, docId)
        .pipe(Effect.as({ status: "done", value: null } as const)),
  });
});

export class Docs extends Context.Service<
  Docs,
  {
    /** The selected workspace's docs, as the window gets them. */
    readonly view: Effect.Effect<DocsView>;
    /** Reads the docs of the workspace on screen again, now (Try again). */
    refresh(accountId: string, workspaceId: string): Effect.Effect<void>;
    createDoc(
      accountId: string,
      workspaceId: string,
      request: {
        readonly title?: string | undefined;
        readonly folderId?: string | null | undefined;
      },
    ): Effect.Effect<DocsAnswer<Doc>>;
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
    deleteFolder(
      accountId: string,
      workspaceId: string,
      folderId: string,
    ): Effect.Effect<DocsAnswer<null>>;
    getDocDetails(
      accountId: string,
      workspaceId: string,
      docId: string,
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
    /** Removes every entry from the doc's access list; it is Private again. */
    makeDocPrivate(
      accountId: string,
      workspaceId: string,
      docId: string,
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
    ): Effect.Effect<DocsAnswer<Doc>>;
    discardUnsentDocUpdates(
      accountId: string,
      workspaceId: string,
      docId: string,
    ): Effect.Effect<DocsAnswer<null>>;
  }
>()("@zeke/desktop/Docs") {
  static readonly layer = Layer.effect(Docs, makeDocs);
}
