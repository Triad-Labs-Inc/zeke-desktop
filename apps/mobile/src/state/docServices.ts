import type { BoardCardSource, BoardPlace } from "@zeke/board-editor/cardAnswers";
import {
  type ClosedDocAgentRuns,
  closedDocAgentRunsIn,
  withClosedDocAgentRuns,
} from "@zeke/shared/docAgentRunsView";
import { docImageMaxBytes } from "@zeke/shared/docImageRules";
import type { DocKind } from "@zeke/shared/docRules";
import type { ApiClient, ApiFailure, ApiResult, WorkspaceSearchOptions } from "../lib/apiClient.ts";
import type { BoardCardStateKind } from "../lib/boardCardWire.ts";
import { type CacheDb, metaKeys } from "../lib/cacheDb.ts";
import type { DocSocketFactory } from "../lib/docConnection.ts";
import {
  docAgentRunFailureSentence,
  docCommentFailureSentence,
  docFailureSentence,
  docShareFailureSentence,
  docVersionFailureSentence,
} from "../lib/failureCopy.ts";
import type { LiveNotice } from "../lib/liveNotices.ts";
import type { AppActivity, LiveStatus, SetTimer } from "../lib/liveRoom.ts";
import {
  type BoardCommentAnchor,
  type Doc,
  type DocComment,
  type DocCommentAnchor,
  type DocCommentList,
  type DocCommentReply,
  type DocDetails,
  docOfDetails,
  type DocRole,
  type DocShareTarget,
  type DocVersionDetail,
  type DocVersionList,
} from "../lib/wire.ts";
import {
  type DocSync,
  type DocSyncListener,
  discardClosedDocRescue,
  openDocSync,
} from "./docSyncController.ts";
import {
  createDocMedia,
  type DocImageFiles,
  type DocMediaApi,
  noDocImageFiles,
} from "./docMedia.ts";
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
 *
 * A doc's images and link previews (`docMedia.ts`) are read with the same
 * binding, and forgotten, files included, whenever it changes.
 */

export interface DocServicesOptions {
  readonly serverOrigin: string;
  readonly api: Pick<
    ApiClient,
    | "checkDocLive"
    | "createDoc"
    | "deleteDoc"
    | "renameDoc"
    | "getDocDetails"
    | "shareDoc"
    | "unshareDoc"
    | "setDocPublicLink"
    | "searchDocShareSlackPeople"
    | "listDocComments"
    | "createDocComment"
    | "replyToDocComment"
    | "setDocCommentResolved"
    | "listDocAgentRuns"
    | "getDocAgentRun"
    | "undoDocAgentRun"
    | "listDocVersions"
    | "getDocVersion"
    | "copyDocVersion"
    | "searchWorkspace"
    | "whiteboardCards"
    | "whiteboardCardState"
  > &
    DocMediaApi;
  /** The phone's files of doc images, for the large view and Share; none by default. */
  readonly docImageFiles?: DocImageFiles;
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
  /** The document's kind, when the screen knows it (`openDocSync`). */
  readonly kind?: DocKind;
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

/** What an open whiteboard hears: a channel's messages changed, channels did, or anything may have. */
export type BoardNotice = { readonly channelId: string } | "channels" | "caught-up";

/** `moved`: the person signed out, or changed account or workspace, meanwhile. */
export type BoardCardResult<A> =
  ApiResult<A> | { readonly ok: false; readonly error: { readonly kind: "moved" } };

const samePlace = (left: WorkspaceBinding | null, right: WorkspaceBinding | null) =>
  left !== null &&
  right !== null &&
  left.accountId === right.accountId &&
  left.workspaceId === right.workspaceId;

const notInWorkspace = "You're no longer in this workspace.";

/**
 * A doc's details, read or changed: a failure says `accessLost` when the
 * doc is gone for the person (deleted, or their access removed), so the
 * Share sheet stops offering anything.
 */
export type DocDetailsResult =
  | { readonly ok: true; readonly value: DocDetails }
  | { readonly ok: false; readonly problem: string; readonly accessLost?: true };

/**
 * A comment call's answer. `moved` says the person signed out or changed
 * workspace or account while it was out: the answer belongs to no screen.
 * `notAllowed` says the server refused it for the person's role.
 */
export type DocCommentResult<A> =
  | { readonly ok: true; readonly value: A }
  | {
      readonly ok: false;
      readonly problem: string;
      readonly moved?: true;
      readonly notAllowed?: true;
    };

/**
 * A new comment: the text it is about (`quote`, `anchor`) or the whole
 * block (an image) it stands on (`targetBlockId`, never with an anchor),
 * and what it says.
 */
export interface NewDocComment {
  readonly body: string;
  readonly quote: string;
  readonly anchor: DocCommentAnchor | BoardCommentAnchor | null;
  readonly targetBlockId?: string | null;
  readonly mentionedUserIds: ReadonlyArray<string>;
}

/** A reply to a comment. */
export interface NewDocCommentReply {
  readonly body: string;
  readonly mentionedUserIds: ReadonlyArray<string>;
}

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
  /** Open doc screens' comments, told when a doc's comments changed. */
  const docCommentsChangedListeners = new Set<(docId: string) => void>();
  /** Open doc screens, told when what agents changed in a doc is another; `null` when any may be. */
  const docAgentRunsChangedListeners = new Set<(docId: string | null) => void>();
  /** Open whiteboards, whose cards may show something else after a notice. */
  const boardNoticeListeners = new Set<(notice: BoardNotice) => void>();
  let isLive = false;
  /** Share sheets, told when the account or workspace changed or the person signed out. */
  const placeChangedListeners = new Set<() => void>();
  /**
   * Details and renames are numbered as they are asked; each doc keeps the
   * number of the newest answer saved, so an older answer arriving late
   * never writes an older title over a newer one.
   */
  let metaSeq = 0;
  const savedMetaSeq = new Map<string, number>();

  const media = createDocMedia({
    api: options.api,
    files: options.docImageFiles ?? noDocImageFiles,
    binding: () => binding,
    onSessionEnded: options.onSessionEnded,
  });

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
      ...(request.kind === undefined ? {} : { kind: request.kind }),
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

  /**
   * Asks the server for the doc's details, or changes them, in the bound
   * workspace; keeps the answer on the phone for offline unless a newer
   * one is kept already, or the person moved workspace or account meanwhile
   * (`keepNewestDoc`).
   */
  const detailsCall = async (
    kind: "read" | "write",
    call: (bound: WorkspaceBinding) => Promise<ApiResult<DocDetails>>,
    sentence: (failure: ApiFailure) => string = docFailureSentence,
  ): Promise<DocDetailsResult> => {
    const bound = binding;
    if (bound === null) {
      return { ok: false, problem: notInWorkspace };
    }
    const asked = ++metaSeq;
    const result = await call(bound);
    if (!result.ok) {
      if (result.error.kind === "unauthorized") {
        options.onSessionEnded(bound.accountId);
      }
      const problem = sentence(result.error);
      return result.error.kind === "refused" && result.error.tag === "DocNotFound"
        ? { ok: false, problem, accessLost: true }
        : { ok: false, problem };
    }
    // A successful write is a server write, so it beats any details read started before it finished.
    await keepNewestDoc(bound, kind === "write" ? ++metaSeq : asked, docOfDetails(result.value));
    return { ok: true, value: result.value };
  };

  /**
   * A comment or version route in the bound workspace. Neither is kept on
   * the phone: an answer is only handed on while the person is still in
   * the workspace and account they asked from.
   */
  const commentCall = async <A>(
    call: (bound: WorkspaceBinding) => Promise<ApiResult<A>>,
    sentence: (failure: ApiFailure) => string = docCommentFailureSentence,
  ): Promise<DocCommentResult<A>> => {
    const bound = binding;
    if (bound === null) {
      return { ok: false, problem: notInWorkspace, moved: true };
    }
    const result = await call(bound).catch((): ApiResult<A> => ({
      ok: false,
      error: { kind: "offline", reason: "network" },
    }));
    if (bindingOf(bound.accountId, bound.workspaceId) === null) {
      return { ok: false, problem: notInWorkspace, moved: true };
    }
    if (!result.ok) {
      if (result.error.kind === "unauthorized") {
        options.onSessionEnded(bound.accountId);
      }
      const problem = sentence(result.error);
      return result.error.kind === "refused" && result.error.tag === "DocActionNotAllowed"
        ? { ok: false, problem, notAllowed: true }
        : { ok: false, problem };
    }
    return { ok: true, value: result.value };
  };

  /**
   * A whiteboard's cards asked for in `place`: an answer counts only while
   * the person is there still. Nothing of one is kept here or on the phone.
   */
  const cardCall = async <A>(
    place: BoardPlace,
    call: (bound: WorkspaceBinding) => Promise<ApiResult<A>>,
  ): Promise<BoardCardResult<A>> => {
    const bound = bindingOf(place.accountId, place.workspaceId);
    if (bound === null) return { ok: false, error: { kind: "moved" } };
    const result = await call(bound).catch((): ApiResult<A> => ({
      ok: false,
      error: { kind: "offline", reason: "network" },
    }));
    if (bindingOf(place.accountId, place.workspaceId) === null) {
      return { ok: false, error: { kind: "moved" } };
    }
    if (!result.ok && result.error.kind === "unauthorized") {
      options.onSessionEnded(bound.accountId);
    }
    return result;
  };

  /** Saves of closed lines go one after another: each reads what the last one wrote. */
  let closedSaved: Promise<unknown> = Promise.resolve();

  const tellAgentRuns = (docId: string | null) => {
    for (const listener of docAgentRunsChangedListeners) listener(docId);
  };

  const tellBoards = (notice: BoardNotice) => {
    for (const listener of boardNoticeListeners) listener(notice);
  };

  return {
    /** What an open whiteboard asks for its cards (`boardCardsLink.ts`). */
    boardCards: {
      place: (): BoardPlace | null =>
        binding === null
          ? null
          : { accountId: binding.accountId, workspaceId: binding.workspaceId },
      cards: (place: BoardPlace, sources: ReadonlyArray<BoardCardSource>, signal: AbortSignal) =>
        cardCall(place, ({ token, workspaceId }) =>
          options.api.whiteboardCards(token, workspaceId, sources, signal),
        ),
      state: (place: BoardPlace, kind: BoardCardStateKind, docId: string, signal: AbortSignal) =>
        cardCall(place, ({ token, workspaceId }) =>
          options.api.whiteboardCardState(token, workspaceId, kind, docId, signal),
        ),
      /** Past `docMedia.ts`, which would keep the picture after the person lost its deck. */
      picture: (place: BoardPlace, docId: string, imageId: string, signal: AbortSignal) =>
        cardCall(place, ({ token, workspaceId }) =>
          options.api.readDocImage(token, workspaceId, docId, imageId, docImageMaxBytes, signal),
        ),
      search: (place: BoardPlace, search: WorkspaceSearchOptions, signal: AbortSignal) =>
        cardCall(place, ({ token, workspaceId }) =>
          options.api.searchWorkspace(token, workspaceId, search, { signal }),
        ),
      onNotice: (listener: (notice: BoardNotice) => void) => {
        boardNoticeListeners.add(listener);
        return () => {
          boardNoticeListeners.delete(listener);
        };
      },
    },

    /** The bound workspace's live connection: back, it may have missed anything. */
    liveStatus: (status: LiveStatus) => {
      const wasLive = isLive;
      isLive = status === "connected";
      if (isLive && !wasLive && binding !== null) {
        tellBoards("caught-up");
        tellAgentRuns(null);
      }
    },

    /** The docs' images and link previews, read with the bound workspace's token. */
    media,

    /** The signed-in person's user id, for leaving their own face out of a doc's; `null` signed out. */
    viewerId: (): string | null => binding?.accountId ?? null,

    /** The workspace the person is in now, with its token; `null` signed out or between workspaces. */
    bind: (next: WorkspaceBinding | null) => {
      const moved = binding !== null && !samePlace(binding, next);
      binding = next;
      if (moved) {
        // Nothing read for one place shows in another, or stays on the phone after signing out.
        media.clear();
        void closeAll(true);
        for (const listener of placeChangedListeners) {
          listener();
        }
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
      if (binding === null) {
        return;
      }
      if (notice["_tag"] === "ChannelsChanged") tellBoards("channels");
      else if (notice["_tag"] === "MessagesChanged" && notice.reactionOnly !== true) {
        tellBoards({ channelId: notice.channelId });
      }
      if (notice["_tag"] === "DocCommentsChanged") {
        // The room tells only people who may comment on the doc: never a viewer.
        for (const listener of docCommentsChangedListeners) {
          listener(notice.docId);
        }
        return;
      }
      if (notice["_tag"] === "DocAgentRunsChanged") {
        tellAgentRuns(notice.docId);
        return;
      }
      if (notice["_tag"] !== "DocsChanged") {
        return;
      }
      for (const listener of docsChangedListeners) {
        listener();
      }
    },

    /** Calls `listener` with the doc whose comments changed, for the bound workspace; the answer stops it. */
    onDocCommentsChanged: (listener: (docId: string) => void) => {
      docCommentsChangedListeners.add(listener);
      return () => {
        docCommentsChangedListeners.delete(listener);
      };
    },

    /** The doc's comments, open and resolved, oldest first; the server refuses a viewer. */
    listDocComments: (docId: string): Promise<DocCommentResult<DocCommentList>> =>
      commentCall((bound) => options.api.listDocComments(bound.token, bound.workspaceId, docId)),

    /**
     * A new comment on the text `anchor` names (the doc's room marks that
     * text), or on the block `targetBlockId` names as a whole; never both.
     */
    createDocComment: (
      docId: string,
      comment: NewDocComment,
    ): Promise<DocCommentResult<DocComment>> =>
      commentCall((bound) => {
        const targetBlockId = comment.targetBlockId ?? null;
        return options.api.createDocComment(bound.token, bound.workspaceId, docId, {
          body: comment.body,
          quote: comment.quote,
          mentionedUserIds: comment.mentionedUserIds,
          ...(targetBlockId === null
            ? { anchor: comment.anchor }
            : { anchor: null, targetBlockId }),
        });
      }),

    replyToDocComment: (
      docId: string,
      commentId: string,
      reply: NewDocCommentReply,
    ): Promise<DocCommentResult<DocCommentReply>> =>
      commentCall((bound) =>
        options.api.replyToDocComment(bound.token, bound.workspaceId, docId, commentId, reply),
      ),

    /** Resolves the comment, or reopens it (`false`); anyone who may comment may do either. */
    setDocCommentResolved: (
      docId: string,
      commentId: string,
      resolved: boolean,
    ): Promise<DocCommentResult<DocComment>> =>
      commentCall((bound) =>
        options.api.setDocCommentResolved(
          bound.token,
          bound.workspaceId,
          docId,
          commentId,
          resolved,
        ),
      ),

    /** Calls `listener` with the doc agents changed, or `null` for any; the answer stops it. */
    onDocAgentRunsChanged: (listener: (docId: string | null) => void) => {
      docAgentRunsChangedListeners.add(listener);
      return () => {
        docAgentRunsChangedListeners.delete(listener);
      };
    },

    /** What agents changed in a Space's doc, for everyone who has it. Never kept on the phone. */
    listDocAgentRuns: (docId: string) =>
      commentCall(
        (bound) => options.api.listDocAgentRuns(bound.token, bound.workspaceId, docId),
        docAgentRunFailureSentence,
      ),

    getDocAgentRun: (docId: string, runId: string) =>
      commentCall(
        (bound) => options.api.getDocAgentRun(bound.token, bound.workspaceId, docId, runId),
        docAgentRunFailureSentence,
      ),

    /** Takes back what nobody edited since, for everyone; editors only. */
    undoDocAgentRun: (docId: string, runId: string) =>
      commentCall(
        (bound) => options.api.undoDocAgentRun(bound.token, bound.workspaceId, docId, runId),
        docAgentRunFailureSentence,
      ),

    /** The lines about agents' changes the person closed in the doc; none when the phone can't say. */
    closedDocAgentRuns: async (docId: string): Promise<ClosedDocAgentRuns> => {
      const bound = binding;
      const cache = options.cache();
      if (bound === null || cache === null) return {};
      const text = await cache
        .getMeta(bound.accountId, metaKeys.closedDocAgentRuns(bound.workspaceId))
        .catch(() => undefined);
      return closedDocAgentRunsIn(text, docId);
    },

    keepClosedDocAgentRuns: (docId: string, closed: ClosedDocAgentRuns): void => {
      const bound = binding;
      const cache = options.cache();
      if (bound === null || cache === null) return;
      const key = metaKeys.closedDocAgentRuns(bound.workspaceId);
      closedSaved = closedSaved
        .then(async () => {
          const text = await cache.getMeta(bound.accountId, key);
          // Signed out or left meanwhile: what the phone forgot stays forgotten.
          if (bindingOf(bound.accountId, bound.workspaceId) === null) return;
          await cache.setMeta(bound.accountId, key, withClosedDocAgentRuns(text, docId, closed));
        })
        .catch(() => undefined);
    },

    /**
     * The doc's kept versions, newest first (Paper M17); the server answers
     * editors only. Never kept on the phone, like comments.
     */
    listDocVersions: (docId: string): Promise<DocCommentResult<DocVersionList>> =>
      commentCall(
        (bound) => options.api.listDocVersions(bound.token, bound.workspaceId, docId),
        docVersionFailureSentence,
      ),

    /** One kept version with its Yjs state, for a read-only preview (Paper M18); editors only. */
    getDocVersion: (
      docId: string,
      versionId: string,
    ): Promise<DocCommentResult<DocVersionDetail>> =>
      commentCall(
        (bound) => options.api.getDocVersion(bound.token, bound.workspaceId, docId, versionId),
        docVersionFailureSentence,
      ),

    /**
     * Opens a kept version as a new Private doc of the person's own; the
     * open doc is never written to. Editors only.
     */
    copyDocVersion: (docId: string, versionId: string): Promise<DocCommentResult<Doc>> =>
      commentCall(
        (bound) => options.api.copyDocVersion(bound.token, bound.workspaceId, docId, versionId),
        docVersionFailureSentence,
      ),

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
    docDetails: (docId: string): Promise<DocDetailsResult> =>
      detailsCall("read", (bound) =>
        options.api.getDocDetails(bound.token, bound.workspaceId, docId),
      ),

    /**
     * Adds a person or a channel to the doc's access list with `role`, or
     * changes their role; its owner only. The server posts the doc's card
     * in the channel, or in the one-to-one with the person, for a new entry.
     */
    shareDoc: (docId: string, target: DocShareTarget, role: DocRole): Promise<DocDetailsResult> =>
      detailsCall(
        "write",
        (bound) => options.api.shareDoc(bound.token, bound.workspaceId, docId, target, role),
        docShareFailureSentence,
      ),

    /** Removes a person or a channel from the doc's access list; its owner only. */
    unshareDoc: (docId: string, target: DocShareTarget): Promise<DocDetailsResult> =>
      detailsCall("write", (bound) =>
        options.api.unshareDoc(bound.token, bound.workspaceId, docId, target),
      ),

    /** Turns the doc's public link on (a new address each time) or off; its owner and editors. */
    setDocPublicLink: (docId: string, enabled: boolean): Promise<DocDetailsResult> =>
      detailsCall("write", (bound) =>
        options.api.setDocPublicLink(bound.token, bound.workspaceId, docId, enabled),
      ),

    /**
     * The people only on Slack whose name holds `query`, for the share
     * picker to show greyed; none signed out, after a move, or on any failure.
     */
    searchDocShareSlackPeople: async (
      query: string,
    ): Promise<ReadonlyArray<{ readonly id: string; readonly name: string }>> => {
      const bound = binding;
      if (bound === null) {
        return [];
      }
      const people = await options.api
        .searchDocShareSlackPeople(bound.token, bound.workspaceId, query)
        .catch(() => []);
      return bindingOf(bound.accountId, bound.workspaceId) === null ? [] : people;
    },

    /** Calls `listener` when the account or workspace changes, or the person signs out; the answer stops it. */
    onPlaceChanged: (listener: () => void) => {
      placeChangedListeners.add(listener);
      return () => {
        placeChangedListeners.delete(listener);
      };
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

export type BoardCardServices = DocServices["boardCards"];

export type DocServices = ReturnType<typeof createDocServices>;
