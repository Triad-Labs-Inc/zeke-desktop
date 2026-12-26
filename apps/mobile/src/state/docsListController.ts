import { type DocKind, normalizeDocFolderName, normalizeDocTitle } from "@zeke/shared/docRules";
import type { ApiClient, ApiFailure, ApiResult } from "../lib/apiClient.ts";
import type { CacheDb } from "../lib/cacheDb.ts";
import { docFailureSentence, failureSentence } from "../lib/failureCopy.ts";
import type { LiveStatus } from "../lib/liveRoom.ts";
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
 * never shows in another. A write the server confirmed shows at once; a
 * list read that started before that is dropped and read again, so an older
 * list never undoes it. A write's answer that a newer read or write has
 * overtaken is not shown either: what it holds may be gone, or elsewhere,
 * since, so the list is read again instead.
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

const replaced = <A extends { readonly id: string }>(items: ReadonlyArray<A>, item: A) =>
  items.map((each) => (each.id === item.id ? item : each));

export const createDocsListController = (services: DocsListServices) => {
  const { api } = services;
  let snapshot: DocsListSnapshot = initialSnapshot;
  let binding: WorkspaceBinding | null = null;
  let generation = 0;
  /** Numbers what is sent and what answers, in order. */
  let clock = 0;
  /** When the last confirmed write answered, and when the read the list shows was sent. */
  let wroteAt = 0;
  let listedAt = 0;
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
    // A write confirmed while the copy was read is newer than the copy.
    const sentAt = ++clock;
    const saved = await cache
      .loadDocList(bound.accountId, bound.workspaceId)
      .catch(() => undefined);
    if (saved === undefined || current(started) === null || serverAnswered || wroteAt > sentAt) {
      return;
    }
    update({ status: "ready", fromCache: true, docs: saved.docs, folders: saved.folders });
  };

  const load = async () => {
    const started = generation;
    const bound = binding;
    if (bound === null) {
      return;
    }
    const sentAt = ++clock;
    const result = await api.listDocs(bound.token, bound.workspaceId);
    if (current(started) === null) {
      return;
    }
    if (!result.ok) {
      failed(bound, result.error);
      update({ status: "ready", problem: failureSentence(result.error) });
      return;
    }
    if (wroteAt > sentAt) {
      // A write landed while this list was read: read once more, after it.
      void refresh();
      return;
    }
    serverAnswered = true;
    listedAt = sentAt;
    update({
      status: "ready",
      fromCache: false,
      docs: result.value.docs,
      folders: result.value.folders,
      problem: null,
    });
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

  /** Whether the list may be newer than the answer to something sent at `sentAt`. */
  const isOvertaken = (sentAt: number) => listedAt > sentAt || wroteAt > sentAt;

  /**
   * Runs one write against the bound workspace: a confirmed one changes
   * the list at once (`apply`), is saved as the phone's copy, and the
   * list is read again. One overtaken while it was out waits for that read
   * instead; with `always`, it is shown whatever came since (a new doc,
   * which opens at once, and what takes something away for good).
   */
  const write = async <A>(
    send: (bound: WorkspaceBinding) => Promise<ApiResult<A>>,
    apply: (value: A) => Partial<DocsListSnapshot>,
    always = false,
  ): Promise<ActionResult<A>> => {
    const startedPlace = placeVersion;
    const bound = binding;
    if (bound === null) {
      return { ok: false, problem: notInWorkspace };
    }
    const sentAt = ++clock;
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
    const overtaken = !always && isOvertaken(sentAt);
    wroteAt = ++clock;
    if (overtaken) {
      await refresh();
      return { ok: true, value: result.value };
    }
    update(apply(result.value));
    void saveCopy(generation, now);
    void refresh();
    return { ok: true, value: result.value };
  };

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

    /** The moment something is sent elsewhere whose answer `keepDoc` gets. */
    mark: () => ++clock,

    /**
     * A doc the server answered elsewhere (made in a Space, moved in one):
     * it shows at once, and is saved as the phone's copy. With `sentAt`, an
     * answer overtaken since is not shown: the list is read again instead.
     */
    keepDoc: async (doc: Doc, sentAt?: number): Promise<void> => {
      const bound = binding;
      if (bound === null) {
        return;
      }
      const overtaken = sentAt !== undefined && isOvertaken(sentAt);
      wroteAt = ++clock;
      if (overtaken) {
        await refresh();
        return;
      }
      update({ docs: [doc, ...snapshot.docs.filter(({ id }) => id !== doc.id)] });
      void saveCopy(generation, bound);
      void refresh();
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
        return await write(
          (bound) => api.createDoc(bound.token, bound.workspaceId, body),
          (doc) => ({ docs: [doc, ...snapshot.docs.filter(({ id }) => id !== doc.id)] }),
          true,
        );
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
        (doc) => ({ docs: replaced(snapshot.docs, doc) }),
      );
    },

    /** Moves a doc of the person's own, shared or not, into one of their folders, or out of every one (`null`). */
    moveDoc: (docId: string, folderId: string | null): Promise<ActionResult<Doc>> =>
      write(
        (bound) => api.moveDoc(bound.token, bound.workspaceId, docId, folderId),
        (doc) => ({ docs: replaced(snapshot.docs, doc) }),
      ),

    /**
     * Deletes the doc for everyone who has it. An open screen of it closes
     * writing nothing, and the phone forgets its copy and unsent edits.
     */
    deleteDoc: async (docId: string): Promise<ActionResult> => {
      const place = placeVersion;
      const result = await write(
        (bound) => api.deleteDoc(bound.token, bound.workspaceId, docId),
        () => ({
          docs: snapshot.docs.filter(({ id }) => id !== docId),
          unsentDocIds: snapshot.unsentDocIds.filter((id) => id !== docId),
        }),
        true,
      );
      if (!result.ok) {
        return result;
      }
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
        (folder) => ({
          folders: [...snapshot.folders.filter(({ id }) => id !== folder.id), folder],
        }),
      );
    },

    renameFolder: (folderId: string, name: string): Promise<ActionResult<DocFolder>> => {
      const normalized = normalizeDocFolderName(name);
      if (normalized === null) {
        return Promise.resolve({ ok: false, problem: folderNameProblem });
      }
      return write(
        (bound) => api.renameDocFolder(bound.token, bound.workspaceId, folderId, normalized),
        (folder) => ({ folders: replaced(snapshot.folders, folder) }),
      );
    },

    /** Deletes one of the person's folders; its docs stay in Personal, in no folder. */
    deleteFolder: async (folderId: string): Promise<ActionResult> => {
      const result = await write(
        (bound) => api.deleteDocFolder(bound.token, bound.workspaceId, folderId),
        () => ({
          folders: snapshot.folders.filter(({ id }) => id !== folderId),
          docs: snapshot.docs.map((doc) =>
            doc.folderId === folderId ? { ...doc, folderId: null } : doc,
          ),
        }),
        true,
      );
      return result.ok ? { ok: true, value: undefined } : result;
    },
  };
};

export type DocsListController = ReturnType<typeof createDocsListController>;
