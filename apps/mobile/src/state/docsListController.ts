import { type DocKind, normalizeDocFolderName, normalizeDocTitle } from "@zeke/shared/docRules";
import type { ApiClient, ApiFailure, ApiResult } from "../lib/apiClient.ts";
import type { CacheDb } from "../lib/cacheDb.ts";
import { docFailureSentence, failureSentence } from "../lib/failureCopy.ts";
import type { LiveStatus } from "../lib/liveRoom.ts";
import {
  type DocAnswers,
  type ListAnswers,
  newestDocs,
  newestItems,
  nextNumber,
  noAnswers,
  noDocAnswers,
  numberOf,
  withItem,
  withList,
  withSpaceDocs,
} from "../lib/newestAnswers.ts";
import type { Doc, DocFolder } from "../lib/wire.ts";
import { coalesced } from "./coalesced.ts";
import type { DocServices } from "./docServices.ts";
import {
  type ActionResult,
  sameBinding,
  switchedProblem,
  type WorkspaceBinding,
  type WorkspaceController,
} from "./workspaceController.ts";

/**
 * The docs and folders of the workspace the person is in, for the Docs
 * tab and a conversation's Docs tab. Bound with the
 * workspace for as long as the session lives, as the Inbox is.
 *
 * It opens from the phone's copy at once (`loadDocList`), then asks the
 * server; every list the server answers replaces the copy and is saved
 * again. A `DocsChanged` notice from the workspace's room, a reconnect,
 * and pull to refresh read the list again.
 *
 * Every bind grows `generation`, and every answer is checked against the
 * one it started in, so a list or a write of one workspace or account
 * never shows in another.
 *
 * What each opened Space's own list said (`keepSpaceDocs`) is held beside
 * the workspace's, with every confirmed write: of each doc and folder the
 * answer that started last shows (`newestAnswers.ts`). A write's answer
 * that a newer one has overtaken is not shown: what it holds may be gone,
 * or elsewhere, since, so the list is read again instead.
 */

export interface DocsListSnapshot {
  readonly status: "idle" | "loading" | "ready";
  /** Shown from the phone's copy: the server has not answered yet. */
  readonly fromCache: boolean;
  /** Most recently changed first, as the server lists them. */
  readonly docs: ReadonlyArray<Doc>;
  /** The person's own folders. */
  readonly folders: ReadonlyArray<DocFolder>;
  /** Docs with edits made here that have not reached the server. */
  readonly unsentDocIds: ReadonlyArray<string>;
  /** Why the list may be out of date, or `null`. */
  readonly problem: string | null;
  /** Whether a new doc is on its way. */
  readonly creating: boolean;
}

export interface DocsListServices {
  readonly api: Pick<
    ApiClient,
    | "listDocs"
    | "createDoc"
    | "renameDoc"
    | "moveDoc"
    | "deleteDoc"
    | "createDocFolder"
    | "renameDocFolder"
    | "deleteDocFolder"
  >;
  readonly cache: () => Pick<
    CacheDb,
    "loadDocList" | "saveDocList" | "docIdsWithUnsentUpdates"
  > | null;
  readonly workspace: Pick<WorkspaceController, "attach">;
  readonly docs: Pick<DocServices, "onDocsChanged" | "closeAndForget">;
  readonly now: () => number;
  readonly onSessionEnded: (accountId: string) => void;
}

const initialSnapshot: DocsListSnapshot = {
  status: "idle",
  fromCache: false,
  docs: [],
  folders: [],
  unsentDocIds: [],
  problem: null,
  creating: false,
};

const notInWorkspace = "You're no longer in this workspace.";
const titleTooLong = "A title can be at most 200 characters.";
const folderNameProblem = "A folder name needs 1 to 100 characters.";

export const createDocsListController = (services: DocsListServices) => {
  const { api } = services;
  let snapshot: DocsListSnapshot = initialSnapshot;
  let binding: WorkspaceBinding | null = null;
  let generation = 0;
  /** What the server said of the docs and folders; the snapshot shows the newest of it. */
  let docAnswers = noDocAnswers;
  let folderAnswers: ListAnswers<DocFolder> = noAnswers;
  /** Whether the server answered a list for this binding: the cache's copy then stays unread. */
  let serverAnswered = false;
  let connected = false;
  let creatingCount = 0;
  /** Grows when the account or workspace changes (not for a new token): `creating` starts over. */
  let placeVersion = 0;
  let detach: (() => void) | null = null;
  let stopDocsChanged: (() => void) | null = null;
  const listeners = new Set<() => void>();

  const update = (change: Partial<DocsListSnapshot>) => {
    snapshot = { ...snapshot, ...change };
    for (const listener of listeners) {
      listener();
    }
  };

  /** Takes what an answer said, and shows the newest of all of them. */
  const keep = (
    answers: { readonly docs?: DocAnswers; readonly folders?: ListAnswers<DocFolder> },
    change: Partial<DocsListSnapshot> = {},
  ) => {
    docAnswers = answers.docs ?? docAnswers;
    folderAnswers = answers.folders ?? folderAnswers;
    update({
      ...change,
      docs: newestDocs(docAnswers).docs,
      folders: newestItems(folderAnswers),
    });
  };

  const withDoc = (at: number, docId: string, doc: Doc | null): DocAnswers => ({
    ...docAnswers,
    ...withItem(docAnswers, docId, { at, value: doc }),
  });

  /** The binding, while it is still the one a call started with. */
  const current = (started: number) => (started === generation ? binding : null);

  const failed = (bound: WorkspaceBinding, failure: ApiFailure) => {
    if (failure.kind === "unauthorized") {
      services.onSessionEnded(bound.accountId);
    }
  };

  /** Reads which docs have unsent edits, for the list's quiet dot. */
  const readUnsent = async (started: number, bound: WorkspaceBinding) => {
    const cache = services.cache();
    if (cache === null) {
      return;
    }
    const unsent = await cache
      .docIdsWithUnsentUpdates(bound.accountId, bound.workspaceId)
      .catch(() => undefined);
    if (unsent !== undefined && current(started) !== null) {
      update({ unsentDocIds: unsent });
    }
  };

  /** Saves the list on screen as the phone's copy, while the binding is still `started`'s. */
  const saveCopy = async (started: number, bound: WorkspaceBinding) => {
    const cache = services.cache();
    if (cache === null || current(started) === null) {
      return;
    }
    await cache
      .saveDocList(
        bound.accountId,
        bound.workspaceId,
        { docs: snapshot.docs, folders: snapshot.folders },
        services.now(),
      )
      .catch(() => undefined);
  };

  const hydrate = async (started: number, bound: WorkspaceBinding) => {
    const cache = services.cache();
    if (cache === null) {
      return;
    }
    const saved = await cache
      .loadDocList(bound.accountId, bound.workspaceId)
      .catch(() => undefined);
    if (saved === undefined || current(started) === null || serverAnswered) {
      return;
    }
    keep(
      {
        docs: { ...docAnswers, ...withList(docAnswers, { at: 0, value: saved.docs }) },
        folders: withList(folderAnswers, { at: 0, value: saved.folders }),
      },
      { status: "ready", fromCache: true },
    );
  };

  const load = async () => {
    const started = generation;
    const bound = binding;
    if (bound === null) {
      return;
    }
    const at = nextNumber();
    const result = await api.listDocs(bound.token, bound.workspaceId);
    if (current(started) === null) {
      return;
    }
    if (!result.ok) {
      failed(bound, result.error);
      update({ status: "ready", problem: failureSentence(result.error) });
      return;
    }
    serverAnswered = true;
    keep(
      {
        docs: { ...docAnswers, ...withList(docAnswers, { at, value: result.value.docs }) },
        folders: withList(folderAnswers, { at, value: result.value.folders }),
      },
      { status: "ready", fromCache: false, problem: null },
    );
    await saveCopy(started, bound);
    await readUnsent(started, bound);
  };

  let refresh = coalesced(load);

  const bind = (next: WorkspaceBinding | null) => {
    if (sameBinding(binding, next)) {
      return;
    }
    const sameWorkspace =
      binding !== null &&
      next !== null &&
      binding.accountId === next.accountId &&
      binding.workspaceId === next.workspaceId;
    generation += 1;
    binding = next;
    // A new run of reads, so one of the old binding never holds up the new one.
    refresh = coalesced(load);
    if (!sameWorkspace) {
      placeVersion += 1;
      serverAnswered = false;
      docAnswers = noDocAnswers;
      folderAnswers = noAnswers;
      creatingCount = 0;
      update(next === null ? initialSnapshot : { ...initialSnapshot, status: "loading" });
    }
    if (next === null) {
      return;
    }
    const started = generation;
    void hydrate(started, next).then(() => readUnsent(started, next));
    void refresh();
  };

  const liveStatus = (status: LiveStatus) => {
    const reconnected = status === "connected" && !connected;
    connected = status === "connected";
    if (reconnected && binding !== null && snapshot.status === "ready") {
      void refresh();
    }
  };

  /**
   * Runs one write against the bound workspace: a confirmed one changes
   * the list at once (`apply`, with the number of its answer), is saved as
   * the phone's copy, and the list is read again. One whose doc or folder a
   * newer answer has decided on while it was out (`decidedAt`) waits for
   * that read instead; without `decidedAt` it always shows (a new doc, which
   * opens at once, and what takes something away for good).
   */
  const write = async <A>(
    send: (bound: WorkspaceBinding) => Promise<ApiResult<A>>,
    apply: (value: A, at: number) => Parameters<typeof keep>[0],
    decidedAt: (value: A) => number = () => -1,
  ): Promise<ActionResult<A>> => {
    const startedPlace = placeVersion;
    const bound = binding;
    if (bound === null) {
      return { ok: false, problem: notInWorkspace };
    }
    const sentAt = nextNumber();
    const result = await send(bound);
    // A new token alone (`generation` grew, `placeVersion` did not) is the same
    // workspace: the write still shows, saved under the binding of now.
    const now = binding;
    if (placeVersion !== startedPlace || now === null) {
      return { ok: false, problem: switchedProblem };
    }
    if (!result.ok) {
      failed(bound, result.error);
      // The list may have changed under the write (a doc deleted elsewhere).
      void refresh();
      return { ok: false, problem: docFailureSentence(result.error) };
    }
    if (decidedAt(result.value) > sentAt) {
      await refresh();
      return { ok: true, value: result.value };
    }
    keep(apply(result.value, nextNumber()));
    void saveCopy(generation, now);
    void refresh();
    return { ok: true, value: result.value };
  };

  const numberOfDoc = ({ id }: Doc) => newestDocs(docAnswers).numberOfDoc(id);
  const numberOfFolder = ({ id }: DocFolder) => numberOf(folderAnswers, id);
  const showDoc = (doc: Doc, at: number) => ({ docs: withDoc(at, doc.id, doc) });
  const showFolder = (folder: DocFolder, at: number) => ({
    folders: withItem(folderAnswers, folder.id, { at, value: folder }),
  });

  return {
    getSnapshot: () => snapshot,

    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    /** Binds the list with the workspace from now on, and reads it again on `DocsChanged`. */
    start: () => {
      if (detach === null) {
        detach = services.workspace.attach({ bind, heard: () => undefined, liveStatus });
      }
      if (stopDocsChanged === null) {
        stopDocsChanged = services.docs.onDocsChanged(() => {
          if (binding !== null) {
            void refresh();
          }
        });
      }
    },

    stop: () => {
      detach?.();
      detach = null;
      stopDocsChanged?.();
      stopDocsChanged = null;
      generation += 1;
      binding = null;
    },

    /** Reads the list again: pull to refresh. */
    refresh: () => refresh(),

    /**
     * A doc a change elsewhere answered (made in a Space, moved in one): it
     * shows at once, and is saved as the phone's copy. With `sentAt`, one a
     * newer answer has decided on since is not shown: the list is read again.
     */
    keepDoc: async (doc: Doc, sentAt?: number): Promise<void> => {
      const bound = binding;
      if (bound === null) {
        return;
      }
      if (sentAt !== undefined && numberOfDoc(doc) > sentAt) {
        await refresh();
        return;
      }
      keep(showDoc(doc, nextNumber()));
      void saveCopy(generation, bound);
      void refresh();
    },

    /**
     * What a Space's own list (`listSpaceDocs`) said, whose read had the
     * number `at`; empty for a Space that is gone for the person.
     */
    keepSpaceDocs: (spaceId: string, docs: ReadonlyArray<Doc>, at: number) => {
      if (binding === null) {
        return;
      }
      const before = snapshot.docs;
      keep({ docs: withSpaceDocs(docAnswers, spaceId, { at, value: docs }) });
      const shown = new Set(snapshot.docs.map(({ id }) => id));
      if (before.some(({ id }) => !shown.has(id))) {
        // It is not in that Space any more: the docs list says where it is.
        void refresh();
      }
    },

    /** Reads again which docs have unsent edits (a doc screen closed). */
    refreshUnsent: async () => {
      const bound = binding;
      if (bound !== null) {
        await readUnsent(generation, bound);
      }
    },

    /**
     * A new doc in Personal, in the person's folder `folderId` when given; a
     * deck or workbook with `kind`. The answer opens it.
     */
    createDoc: async (
      request: { readonly folderId?: string | null; readonly kind?: DocKind } = {},
    ): Promise<ActionResult<Doc>> => {
      const body = {
        ...(request.folderId === undefined || request.folderId === null
          ? {}
          : { folderId: request.folderId }),
        ...(request.kind === undefined || request.kind === "doc" ? {} : { kind: request.kind }),
      };
      const place = placeVersion;
      creatingCount += 1;
      update({ creating: true });
      try {
        return await write((bound) => api.createDoc(bound.token, bound.workspaceId, body), showDoc);
      } finally {
        if (place === placeVersion) {
          creatingCount -= 1;
          update({ creating: creatingCount > 0 });
        }
      }
    },

    /** Renames the doc for everyone who has it; an editor only. Empty is "Untitled". */
    renameDoc: (docId: string, title: string): Promise<ActionResult<Doc>> => {
      const normalized = normalizeDocTitle(title);
      if (normalized === null) {
        return Promise.resolve({ ok: false, problem: titleTooLong });
      }
      return write(
        (bound) => api.renameDoc(bound.token, bound.workspaceId, docId, normalized),
        showDoc,
        numberOfDoc,
      );
    },

    /** Moves a doc of the person's own, shared or not, into one of their folders, or out of every one (`null`). */
    moveDoc: (docId: string, folderId: string | null): Promise<ActionResult<Doc>> =>
      write(
        (bound) => api.moveDoc(bound.token, bound.workspaceId, docId, folderId),
        showDoc,
        numberOfDoc,
      ),

    /**
     * Deletes the doc for everyone who has it. An open screen of it closes
     * writing nothing, and the phone forgets its copy and unsent edits.
     */
    deleteDoc: async (docId: string): Promise<ActionResult> => {
      const place = placeVersion;
      const result = await write(
        (bound) => api.deleteDoc(bound.token, bound.workspaceId, docId),
        (_deleted, at) => ({ docs: withDoc(at, docId, null) }),
      );
      if (!result.ok) {
        return result;
      }
      update({ unsentDocIds: snapshot.unsentDocIds.filter((id) => id !== docId) });
      await services.docs.closeAndForget(docId);
      const bound = binding;
      if (bound !== null && place === placeVersion) {
        // A list read while the doc's edits were still on the phone would show its dot again.
        await readUnsent(generation, bound);
      }
      return { ok: true, value: undefined };
    },

    createFolder: (name: string): Promise<ActionResult<DocFolder>> => {
      const normalized = normalizeDocFolderName(name);
      if (normalized === null) {
        return Promise.resolve({ ok: false, problem: folderNameProblem });
      }
      return write(
        (bound) => api.createDocFolder(bound.token, bound.workspaceId, normalized),
        showFolder,
        numberOfFolder,
      );
    },

    renameFolder: (folderId: string, name: string): Promise<ActionResult<DocFolder>> => {
      const normalized = normalizeDocFolderName(name);
      if (normalized === null) {
        return Promise.resolve({ ok: false, problem: folderNameProblem });
      }
      return write(
        (bound) => api.renameDocFolder(bound.token, bound.workspaceId, folderId, normalized),
        showFolder,
        numberOfFolder,
      );
    },

    /** Deletes one of the person's folders; its docs stay in Personal, in no folder. */
    deleteFolder: async (folderId: string): Promise<ActionResult> => {
      const result = await write(
        (bound) => api.deleteDocFolder(bound.token, bound.workspaceId, folderId),
        (_deleted, at) => ({
          docs: snapshot.docs
            .filter((doc) => doc.folderId === folderId)
            .reduce<DocAnswers>(
              (answers, doc) => ({
                ...answers,
                ...withItem(answers, doc.id, { at, value: { ...doc, folderId: null } }),
              }),
              docAnswers,
            ),
          folders: withItem(folderAnswers, folderId, { at, value: null }),
        }),
      );
      return result.ok ? { ok: true, value: undefined } : result;
    },
  };
};

export type DocsListController = ReturnType<typeof createDocsListController>;
