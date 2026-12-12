import type { ApiClient } from "../lib/apiClient.ts";
import type { CacheDb } from "../lib/cacheDb.ts";
import type { DocSocketFactory } from "../lib/docConnection.ts";
import { docFailureSentence } from "../lib/failureCopy.ts";
import type { LiveNotice } from "../lib/liveNotices.ts";
import type { AppActivity, SetTimer } from "../lib/liveRoom.ts";
import type { Doc, DocDetails } from "../lib/wire.ts";
import {
  type DocSync,
  type DocSyncListener,
  discardClosedDocRescue,
  openDocSync,
} from "./docSyncController.ts";
import type { ActionResult, WorkspaceBinding } from "./workspaceController.ts";

/**
 * The docs of the workspace the person is in, for the doc screen: opening
 * one (`docSyncController.ts`), its title and role, and renaming it. The
 * session binds it with the workspace (`bind`), so the token stays here
 * and in the doc's connection, never on a screen or in the editor's
 * WebView.
 *
 * Every open doc closes when the account or the workspace changes,
 * writing its copies; signing out and leaving the workspace close them
 * first without writing (`closeAll(false)`), as the cache is cleared next.
 * A doc still opening then is closed as it opens, writing nothing, and
 * `closeAll` waits for it: nothing is written after the cache is cleared.
 */

export interface DocServicesOptions {
  readonly serverOrigin: string;
  readonly api: Pick<
    ApiClient,
    "checkDocLive" | "createDoc" | "deleteDoc" | "renameDoc" | "getDocDetails"
  >;
  readonly cache: () => CacheDb | null;
  readonly openSocket: DocSocketFactory;
  readonly appActivity: AppActivity;
  readonly setTimer: SetTimer;
  readonly random: () => number;
  readonly now: () => number;
  readonly newId: () => string;
  /** The account's token was refused, or none was there: check the account. */
  readonly onSessionEnded: (accountId: string) => void;
}

export interface OpenDocOptions {
  readonly docId: string;
  readonly listener: DocSyncListener;
  /** The screen left before the doc opened. */
  readonly signal?: AbortSignal;
  readonly onUnsentChanged?: () => void;
}

/**
 * A doc being opened: `closeAll` marks it dropped, and it closes as soon
 * as it opens; `closeAndForget` marks it forgotten, and it closes
 * forgetting its copy.
 */
interface Opening {
  readonly workspaceId: string;
  readonly docId: string;
  dropped: boolean;
  forgotten: boolean;
}

const samePlace = (left: WorkspaceBinding | null, right: WorkspaceBinding | null) =>
  left !== null &&
  right !== null &&
  left.accountId === right.accountId &&
  left.workspaceId === right.workspaceId;

const notInWorkspace = "You're no longer in this workspace.";

/** The doc as a docs list has it, from its details: what the phone keeps of it. */
const listedOf = (details: DocDetails): Doc => ({
  _tag: "Doc",
  id: details.id,
  title: details.title,
  ownerId: details.ownerId,
  ownerName: details.ownerName,
  isOwner: details.isOwner,
  isShared: details.isShared,
  hasPublicLink: details.hasPublicLink,
  role: details.role,
  folderId: details.folderId,
  sharedChannelIds: details.sharedChannelIds,
  sharedChannels: details.sharedChannels,
  sharedPeople: details.sharedPeople,
  formatVersion: details.formatVersion,
  createdAt: details.createdAt,
  updatedAt: details.updatedAt,
  editedAt: details.editedAt,
});

export const createDocServices = (options: DocServicesOptions) => {
  let binding: WorkspaceBinding | null = null;
  /** Open docs, with the workspace and doc each is. */
  const open = new Map<DocSync, { readonly workspaceId: string; readonly docId: string }>();
  /** Docs still opening, and when each is done (opened, or closed again). */
  const opening = new Map<Opening, Promise<unknown>>();
  /** Closes still writing, so a later `closeAll` waits for them too. */
  const closing = new Set<Promise<void>>();
  /** Open doc screens, told when the workspace's docs changed (a rename among them). */
  const docsChangedListeners = new Set<() => void>();
  /**
   * Details and renames are numbered as they are asked; each doc keeps the
   * number of the newest answer saved, so an older answer arriving late
   * never writes an older title over a newer one.
   */
  let metaSeq = 0;
  const savedMetaSeq = new Map<string, number>();

  /** The current binding, while it is still the one of `accountId` and `workspaceId`. */
  const bindingOf = (accountId: string, workspaceId: string) =>
    binding !== null && binding.accountId === accountId && binding.workspaceId === workspaceId
      ? binding
      : null;

  /**
   * Closes the open docs of `workspaceId`, or of every workspace, and
   * drops those still opening; resolves once every one of them, and every
   * close still writing, is done.
   */
  const closeAll = async (keepCopies: boolean, workspaceId?: string) => {
    const inScope = (id: string) => workspaceId === undefined || id === workspaceId;
    const waits: Array<Promise<unknown>> = [];
    for (const [entry, done] of opening) {
      if (inScope(entry.workspaceId)) {
        entry.dropped = true;
        waits.push(done);
      }
    }
    // Each close takes its doc out of `open`: deleting while iterating a Map is safe.
    for (const [sync, { workspaceId: id }] of open) {
      if (inScope(id)) {
        void sync.close({ keepCopies });
      }
    }
    await Promise.all([...waits, ...closing]);
  };

  const openIn = async (
    bound: WorkspaceBinding,
    cache: CacheDb,
    request: OpenDocOptions,
    entry: Opening,
  ): Promise<DocSync | null> => {
    const { accountId, workspaceId } = bound;
    const sync = await openDocSync({
      serverOrigin: options.serverOrigin,
      accountId,
      workspaceId,
      docId: request.docId,
      tokenOf: () => Promise.resolve(bindingOf(accountId, workspaceId)?.token),
      services: {
        api: options.api,
        cache,
        openSocket: options.openSocket,
        appActivity: options.appActivity,
        setTimer: options.setTimer,
        random: options.random,
        now: options.now,
        newSessionId: options.newId,
      },
      listener: request.listener,
      onSessionEnded: () => options.onSessionEnded(accountId),
      ...(request.onUnsentChanged === undefined
        ? {}
        : { onUnsentChanged: request.onUnsentChanged }),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    });
    if (entry.dropped || bindingOf(accountId, workspaceId) === null) {
      // Signed out, left, or moved while it opened: the cache may be cleared next.
      await sync.close({ keepCopies: false });
      return null;
    }
    if (entry.forgotten) {
      // Deleted while it opened.
      await sync.closeAndForget();
      return null;
    }
    /** Counts a close among those `closeAll` waits for. */
    const track = (closed: Promise<void>) => {
      open.delete(tracked);
      const settled = closed.catch(() => undefined);
      closing.add(settled);
      void settled.then(() => closing.delete(settled));
      return settled;
    };
    const tracked: DocSync = {
      ...sync,
      close: (closeOptions) => track(sync.close(closeOptions)),
      closeAndForget: () => track(sync.closeAndForget()),
    };
    open.set(tracked, { workspaceId, docId: request.docId });
    return tracked;
  };

  /**
   * Keeps what the server just said of a doc, so it reopens offline with
   * its title and the person's role. Asked in the same tick as the
   * binding's check: a sign-out's clear is queued behind it, never before.
   */
  const keepDoc = async (bound: WorkspaceBinding, doc: Doc) => {
    const cache = options.cache();
    if (cache === null || bindingOf(bound.accountId, bound.workspaceId) === null) {
      return;
    }
    await cache
      .saveCachedDocMeta(
        { accountId: bound.accountId, workspaceId: bound.workspaceId, docId: doc.id },
        doc,
      )
      .catch(() => undefined);
  };

  /** Keeps the answer to request `seq` unless a newer one of the same doc was kept already. */
  const keepNewestDoc = async (bound: WorkspaceBinding, seq: number, doc: Doc) => {
    if (bindingOf(bound.accountId, bound.workspaceId) === null) {
      return;
    }
    const key = `${bound.accountId}\0${bound.workspaceId}\0${doc.id}`;
    if (seq <= (savedMetaSeq.get(key) ?? 0)) {
      return;
    }
    savedMetaSeq.set(key, seq);
    await keepDoc(bound, doc);
  };

  return {
    /** The signed-in person's user id, for leaving their own face out of a doc's; `null` signed out. */
    viewerId: (): string | null => binding?.accountId ?? null,

    /** The workspace the person is in now, with its token; `null` signed out or between workspaces. */
    bind: (next: WorkspaceBinding | null) => {
      const moved = binding !== null && !samePlace(binding, next);
      binding = next;
      if (moved) {
        void closeAll(true);
      }
    },

    /**
     * Closes every open doc, or those of one workspace: writing its copies,
     * or not when the cache is about to be cleared (signing out, leaving
     * the workspace).
     */
    closeAll,

    /**
     * A notice from the bound workspace's room. `DocsChanged` follows a
     * rename (the doc's room carries no title), so open doc screens read
     * their doc's details again.
     */
    heard: (notice: LiveNotice) => {
      if (notice["_tag"] !== "DocsChanged" || binding === null) {
        return;
      }
      for (const listener of docsChangedListeners) {
        listener();
      }
    },

    /** Calls `listener` on every `DocsChanged` of the bound workspace; the answer stops it. */
    onDocsChanged: (listener: () => void) => {
      docsChangedListeners.add(listener);
      return () => {
        docsChangedListeners.delete(listener);
      };
    },

    /** The account's session was confirmed again: docs that went offline for it reconnect. */
    sessionConfirmed: () => {
      for (const sync of open.keys()) {
        sync.reconnect();
      }
    },

    /**
     * Opens a doc of the workspace the person is in, from the phone's copy
     * at once (`openDocSync`); `null` while no workspace is bound or the
     * cache is not open.
     */
    openDoc: (request: OpenDocOptions): Promise<DocSync | null> => {
      const bound = binding;
      const cache = options.cache();
      if (bound === null || cache === null) {
        return Promise.resolve(null);
      }
      const entry: Opening = {
        workspaceId: bound.workspaceId,
        docId: request.docId,
        dropped: false,
        forgotten: false,
      };
      const opened = openIn(bound, cache, request, entry);
      const done = opened.then(
        () => undefined,
        () => undefined,
      );
      opening.set(entry, done);
      void done.then(() => opening.delete(entry));
      return opened;
    },

    /**
     * The doc was deleted here: its open screens close writing nothing, and
     * the phone forgets its copy and its unsent edits.
     */
    closeAndForget: async (docId: string) => {
      const bound = binding;
      if (bound === null) {
        return;
      }
      const waits: Array<Promise<unknown>> = [];
      for (const [entry, done] of opening) {
        if (entry.workspaceId === bound.workspaceId && entry.docId === docId) {
          entry.forgotten = true;
          waits.push(done);
        }
      }
      for (const [sync, entry] of open) {
        if (entry.workspaceId === bound.workspaceId && entry.docId === docId) {
          waits.push(sync.closeAndForget());
        }
      }
      await Promise.all(waits);
      const cache = options.cache();
      if (cache !== null && bindingOf(bound.accountId, bound.workspaceId) !== null) {
        // Waits for a close of the doc still writing its copies, so none lands after this.
        await discardClosedDocRescue({
          place: { accountId: bound.accountId, workspaceId: bound.workspaceId, docId },
          services: { cache },
        });
      }
    },

    /** The doc as the phone last heard of it (a docs list, or opening it), if it did. */
    listedDoc: async (docId: string): Promise<Doc | undefined> => {
      const bound = binding;
      const cache = options.cache();
      if (bound === null || cache === null) {
        return undefined;
      }
      return cache
        .loadCachedDocMeta({ accountId: bound.accountId, workspaceId: bound.workspaceId, docId })
        .catch(() => undefined);
    },

    /** The doc's title, role and access, from the server; kept on the phone for offline. */
    docDetails: async (docId: string): Promise<ActionResult<DocDetails>> => {
      const bound = binding;
      if (bound === null) {
        return { ok: false, problem: notInWorkspace };
      }
      const seq = ++metaSeq;
      const result = await options.api.getDocDetails(bound.token, bound.workspaceId, docId);
      if (!result.ok && result.error.kind === "unauthorized") {
        options.onSessionEnded(bound.accountId);
      }
      if (result.ok) {
        await keepNewestDoc(bound, seq, listedOf(result.value));
      }
      return result.ok
        ? { ok: true, value: result.value }
        : { ok: false, problem: docFailureSentence(result.error) };
    },

    /** Renames the doc for everyone who has it; an editor only. */
    renameDoc: async (docId: string, title: string): Promise<ActionResult<Doc>> => {
      const bound = binding;
      if (bound === null) {
        return { ok: false, problem: notInWorkspace };
      }
      const result = await options.api.renameDoc(bound.token, bound.workspaceId, docId, title);
      if (!result.ok && result.error.kind === "unauthorized") {
        options.onSessionEnded(bound.accountId);
      }
      if (result.ok) {
        // A successful rename is a server write, so it beats any details read started before it finished.
        await keepNewestDoc(bound, ++metaSeq, result.value);
      }
      return result.ok
        ? { ok: true, value: result.value }
        : { ok: false, problem: docFailureSentence(result.error) };
    },
  };
};

export type DocServices = ReturnType<typeof createDocServices>;
