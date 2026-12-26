import type { Doc, DocDetails, DocFolder, DocsStatus, DocsView, LiveNotice } from "@zeke/shared";
import { Predicate } from "effect";
import type { CachedDocList } from "../cache/cacheDocs.ts";

/**
 * The selected workspace's docs as `Docs.ts` holds them, and every change
 * to them, as plain functions over plain values. Loads are numbered: an
 * answer older than the latest load started is dropped, so a slow answer
 * never puts back a list a newer one replaced. So is the answer of a load
 * that started before an action of the person changed the list (a rename,
 * say): it may not have the change yet. `Docs.ts` reads the list again
 * then.
 */
export interface DocsState {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly docs: ReadonlyArray<Doc>;
  readonly folders: ReadonlyArray<DocFolder>;
  readonly status: DocsStatus;
  readonly fromCache: boolean;
  readonly reloading: boolean;
  readonly error: string | null;
  readonly unsentDocIds: ReadonlyArray<string>;
  /** The latest load started. */
  readonly load: number;
  /** The latest load started when an action last changed the list: its answer, and older ones', is stale. */
  readonly changedDuring: number;
  /** The load whose server answer the list shows, or 0. */
  readonly listedLoad: number;
  /** The number of the last action whose answer was applied, taken as it answered, or 0. */
  readonly actedAt: number;
}

export const docsFor = (accountId: string, workspaceId: string): DocsState => ({
  accountId,
  workspaceId,
  docs: [],
  folders: [],
  status: "idle",
  fromCache: false,
  reloading: false,
  error: null,
  unsentDocIds: [],
  load: 0,
  changedDuring: -1,
  listedLoad: 0,
  actedAt: 0,
});

export const isDocsOf = (
  state: DocsState | undefined,
  accountId: string,
  workspaceId: string,
): state is DocsState =>
  state !== undefined && state.accountId === accountId && state.workspaceId === workspaceId;

/** What this computer's cache held, shown until the server answers. */
export const withCached = (state: DocsState, list: CachedDocList | undefined): DocsState =>
  list === undefined || (state.status === "loaded" && !state.fromCache)
    ? state
    : { ...state, docs: list.docs, folders: list.folders, status: "loaded", fromCache: true };

/** A load numbered `load` starts: over a list shown, it is a quiet reload. */
export const withLoadStarted = (state: DocsState, load: number): DocsState => ({
  ...state,
  load,
  status: state.status === "loaded" ? "loaded" : "loading",
  reloading: state.status === "loaded",
});

/**
 * An action of the person changed the list: loads started before now answer
 * stale lists. `actedAt` is its number, taken as it answered.
 */
export const withActionApplied = (state: DocsState, actedAt = state.actedAt): DocsState => ({
  ...state,
  changedDuring: state.load,
  actedAt,
});

/**
 * Whether what the list shows may be newer than an answer asked for when the
 * load number was `started`: a load that began after it has answered, or an
 * action has. Such an answer cannot say what is there now: its doc or folder
 * may be gone, or elsewhere, since.
 */
export const isOvertaken = (state: DocsState, started: number) =>
  state.listedLoad > started || state.actedAt > started;

/** Whether load `load` started before an action changed the list (see {@link withActionApplied}). */
export const isStaleLoad = (state: DocsState, load: number) => load <= state.changedDuring;

/** The server's list, for load `load`; a stale one only ends the reload. */
export const withLoaded = (state: DocsState, load: number, list: CachedDocList): DocsState =>
  load < state.load
    ? state
    : isStaleLoad(state, load)
      ? { ...state, reloading: false }
      : {
          ...state,
          docs: list.docs,
          folders: list.folders,
          status: "loaded",
          fromCache: false,
          reloading: false,
          error: null,
          listedLoad: load,
        };

/** Load `load` failed: a list shown stays, with `error` beside it. */
export const withLoadFailed = (state: DocsState, load: number, error: string): DocsState =>
  load < state.load
    ? state
    : {
        ...state,
        status: state.status === "loaded" ? "loaded" : "error",
        reloading: false,
        error,
      };

/**
 * Whether a live notice may change the docs list: `DocsChanged`, or a
 * catch-up after a connection opened (a notice may have been lost).
 */
export const noticeChangesDocs = (notice: LiveNotice | "caught-up") =>
  notice === "caught-up" || Predicate.isTagged(notice, "DocsChanged");

export const withUnsentDocIds = (state: DocsState, ids: ReadonlyArray<string>): DocsState => ({
  ...state,
  unsentDocIds: ids,
});

/** `doc` in place of the one with its id, or first (the most recently changed) when new. */
export const withDoc = (state: DocsState, doc: Doc): DocsState =>
  state.docs.some((each) => each.id === doc.id)
    ? { ...state, docs: state.docs.map((each) => (each.id === doc.id ? doc : each)) }
    : { ...state, docs: [doc, ...state.docs] };

export const withoutDoc = (state: DocsState, docId: string): DocsState => ({
  ...state,
  docs: state.docs.filter((each) => each.id !== docId),
  unsentDocIds: state.unsentDocIds.filter((each) => each !== docId),
});

/** The doc as a list shows it, from its details. */
export const docOfDetails = (details: DocDetails): Doc => ({
  _tag: "Doc",
  id: details.id,
  kind: details.kind,
  spaceId: details.spaceId,
  title: details.title,
  ownerId: details.ownerId,
  ownerName: details.ownerName,
  isOwner: details.isOwner,
  isShared: details.isShared,
  hasPublicLink: details.hasPublicLink,
  role: details.role,
  folderId: details.folderId,
  // Missing from a server from before the order: they stay missing.
  ...(details.spaceFolderId === undefined ? {} : { spaceFolderId: details.spaceFolderId }),
  ...(details.position === undefined ? {} : { position: details.position }),
  sharedChannelIds: details.sharedChannelIds,
  sharedChannels: details.sharedChannels,
  sharedPeople: details.sharedPeople,
  formatVersion: details.formatVersion,
  createdAt: details.createdAt,
  updatedAt: details.updatedAt,
  editedAt: details.editedAt,
  ...(details.editedBy === undefined ? {} : { editedBy: details.editedBy }),
});

/** A doc's fresh details, for a doc the list holds (a doc it does not hold is not added). */
export const withDetails = (state: DocsState, details: DocDetails): DocsState =>
  state.docs.some((each) => each.id === details.id) ? withDoc(state, docOfDetails(details)) : state;

/** `folder` in place of the one with its id, or last when new. */
export const withFolder = (state: DocsState, folder: DocFolder): DocsState =>
  state.folders.some((each) => each.id === folder.id)
    ? { ...state, folders: state.folders.map((each) => (each.id === folder.id ? folder : each)) }
    : { ...state, folders: [...state.folders, folder] };

/** The folder is gone; its docs (`movedDocIds`) are on top of the top level now, as new ones. */
export const withoutFolder = (
  state: DocsState,
  folderId: string,
  movedDocIds: ReadonlyArray<string>,
): DocsState => {
  const moved = new Set(movedDocIds);
  return {
    ...state,
    folders: state.folders.filter((each) => each.id !== folderId),
    docs: state.docs.map((each) =>
      moved.has(each.id) || each.folderId === folderId
        ? { ...each, folderId: null, ...(each.position === undefined ? {} : { position: null }) }
        : each,
    ),
  };
};

/** What the cache keeps of the list. */
export const cachedListOf = (state: DocsState): CachedDocList => ({
  docs: state.docs,
  folders: state.folders,
});

export const docsViewOf = (state: DocsState | undefined): DocsView => ({
  _tag: "DocsView",
  workspace:
    state === undefined
      ? null
      : {
          accountId: state.accountId,
          workspaceId: state.workspaceId,
          docs: state.docs,
          folders: state.folders,
          status: state.status,
          fromCache: state.fromCache,
          reloading: state.reloading,
          error: state.error,
          unsentDocIds: state.unsentDocIds,
        },
});
