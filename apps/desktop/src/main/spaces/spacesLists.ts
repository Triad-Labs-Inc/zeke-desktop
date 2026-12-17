import type { DocsStatus, LiveNotice, SpaceDetails, SpaceSummary, SpacesView } from "@zeke/shared";
import { byNameThenId } from "@zeke/shared/docRules";
import { Predicate } from "effect";
import type { CachedSpaceList } from "../cache/cacheSpaces.ts";

/**
 * The selected workspace's Spaces as `Spaces.ts` holds them, and the homes
 * of the Spaces opened this run, as plain functions over plain values.
 * Both the list and each home are {@link Loadable}: shown from this
 * computer's cache first, then from the server. Loads are numbered, as the
 * docs list's are (`docsLists.ts`): an answer older than the latest load
 * started is dropped, so a slow answer never puts back a list a newer one
 * replaced, and a list load that started before the person created a
 * Space (`withActionApplied`) only ends the reload.
 */

/** How far a value read from the cache, then the server, has come. */
export interface Loadable {
  readonly status: DocsStatus;
  readonly fromCache: boolean;
  readonly reloading: boolean;
  /** Why the last load failed, as a plain sentence, or `null`. */
  readonly error: string | null;
  /** The latest load started. */
  readonly load: number;
}

const notLoaded: Loadable = {
  status: "idle",
  fromCache: false,
  reloading: false,
  error: null,
  load: 0,
};

/** What the cache held (`fill`), shown until the server answers; nothing over the server's. */
const cachedInto = <S extends Loadable>(state: S, fill: ((state: S) => S) | undefined): S =>
  fill === undefined || (state.status === "loaded" && !state.fromCache)
    ? state
    : { ...fill(state), status: "loaded", fromCache: true };

/** A load numbered `load` starts: over a value shown, it is a quiet reload. */
const loadStarted = <S extends Loadable>(state: S, load: number): S => ({
  ...state,
  load,
  status: state.status === "loaded" ? "loaded" : "loading",
  reloading: state.status === "loaded",
});

/** The server's answer for load `load` (`fill`); an older load's is dropped. */
const loaded = <S extends Loadable>(state: S, load: number, fill: (state: S) => S): S =>
  load < state.load
    ? state
    : { ...fill(state), status: "loaded", fromCache: false, reloading: false, error: null };

/**
 * Load `load` failed: a value shown stays, with `error` beside it, unless
 * `drop` (it is gone); `fill` adds what else the failure changes. An older
 * load's failure is dropped.
 */
const loadFailed = <S extends Loadable>(
  state: S,
  load: number,
  error: string,
  drop = false,
  fill: (state: S) => S = (latest) => latest,
): S =>
  load < state.load
    ? state
    : {
        ...fill(state),
        status: state.status === "loaded" && !drop ? "loaded" : "error",
        reloading: false,
        error,
      };

/** One Space's home: its details and members. Its documents are the docs list's. */
export interface SpaceHomeState extends Loadable {
  readonly spaceId: string;
  readonly details: SpaceDetails | null;
  /** The person is not in the Space (any more), or it is gone. */
  readonly gone: boolean;
}

export interface SpacesState extends Loadable {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly spaces: ReadonlyArray<SpaceSummary>;
  /** The latest load started when the person last created a Space: its answer, and older ones', is stale. */
  readonly changedDuring: number;
  /** The list load whose server answer `spaces` shows, or 0. */
  readonly listedLoad: number;
  /** The homes opened this run in this workspace, in the order they were opened. */
  readonly homes: ReadonlyArray<SpaceHomeState>;
}

export const isSpacesOf = (
  state: SpacesState | undefined,
  accountId: string,
  workspaceId: string,
): state is SpacesState =>
  state !== undefined && state.accountId === accountId && state.workspaceId === workspaceId;

export const spacesFor = (accountId: string, workspaceId: string): SpacesState => ({
  ...notLoaded,
  accountId,
  workspaceId,
  spaces: [],
  changedDuring: -1,
  listedLoad: 0,
  homes: [],
});

/** What this computer's cache held, shown until the server answers. */
export const withCachedSpaces = (state: SpacesState, list: CachedSpaceList | undefined) =>
  cachedInto(state, list === undefined ? undefined : (latest) => ({ ...latest, ...list }));

export const withSpacesLoadStarted = loadStarted<SpacesState>;

/** Whether load `load` started before the person created a Space (see {@link withActionApplied}). */
export const isStaleLoad = (state: SpacesState, load: number) => load <= state.changedDuring;

/**
 * The server's list, for load `load`; an older load's answer is dropped,
 * and a stale one only ends the reload. A home whose Space the list no
 * longer has is gone (the person left it, or it was deleted); one whose
 * Space is listed again is no longer gone, and reads again with the
 * homes held.
 */
export const withSpacesLoaded = (
  state: SpacesState,
  load: number,
  spaces: ReadonlyArray<SpaceSummary>,
): SpacesState => {
  if (load >= state.load && isStaleLoad(state, load)) {
    return { ...state, reloading: false };
  }
  return loaded(state, load, (latest) => ({
    ...latest,
    spaces,
    listedLoad: load,
    homes: latest.homes.map((home) => {
      const listed = spaces.some((space) => space.id === home.spaceId);
      if (listed && home.gone) {
        return { ...home, ...notLoaded, load: home.load, gone: false };
      }
      // A home load that started before this list's is answered too late
      // (`withHomeAnswer` drops it), so the home is gone now, loaded or not.
      return !listed && home.load < load ? { ...home, gone: true, reloading: false } : home;
    }),
  }));
};

export const withSpacesLoadFailed = (state: SpacesState, load: number, error: string) =>
  loadFailed(state, load, error);

/** The person changed the Spaces: list loads started before now answer stale lists. */
export const withActionApplied = (state: SpacesState): SpacesState => ({
  ...state,
  changedDuring: state.load,
});

/** `space`'s summary in place of the one with its id, or in name order when new. */
export const withSpace = (state: SpacesState, space: SpaceSummary): SpacesState => ({
  ...state,
  spaces: [...state.spaces.filter((each) => each.id !== space.id), space].toSorted(byNameThenId),
});

/** A Space's summary from its details. */
export const summaryOf = ({ _tag, members: _members, ...details }: SpaceDetails): SpaceSummary => ({
  _tag: "SpaceSummary",
  ...details,
});

/**
 * Whether a live notice may change the Spaces: `SpacesChanged`, or a
 * catch-up after a connection opened (a notice may have been lost).
 */
export const noticeChangesSpaces = (notice: LiveNotice | "caught-up") =>
  notice === "caught-up" || Predicate.isTagged(notice, "SpacesChanged");

export const homeOf = (state: SpacesState, spaceId: string): SpaceHomeState | undefined =>
  state.homes.find((home) => home.spaceId === spaceId);

/** `change` applied to the Space's home, which is added when it is not held yet. */
export const withHome = (
  state: SpacesState,
  spaceId: string,
  change: (home: SpaceHomeState) => SpaceHomeState,
): SpacesState => {
  const held = homeOf(state, spaceId);
  return held === undefined
    ? {
        ...state,
        homes: [...state.homes, change({ ...notLoaded, spaceId, details: null, gone: false })],
      }
    : { ...state, homes: state.homes.map((home) => (home === held ? change(home) : home)) };
};

/** What this computer's cache held of the home, shown until the server answers. */
export const withCachedHome = (home: SpaceHomeState, details: SpaceDetails | undefined) =>
  cachedInto(home, details === undefined ? undefined : (latest) => ({ ...latest, details }));

export const withHomeLoadStarted = loadStarted<SpaceHomeState>;

export const withHomeLoaded = (home: SpaceHomeState, load: number, details: SpaceDetails) =>
  loaded(home, load, (latest) => ({ ...latest, details, gone: false }));

/**
 * The server's details for home load `load`, in the home and the list; or
 * `undefined` when the answer is dropped: a newer load of the home started,
 * or a list read that started after it no longer has the Space (the person
 * left it, or it was deleted), so a slow answer never puts it back.
 */
export const withHomeAnswer = (
  state: SpacesState,
  spaceId: string,
  load: number,
  details: SpaceDetails,
): SpacesState | undefined => {
  const home = homeOf(state, spaceId);
  if (home !== undefined && load < home.load) {
    return undefined;
  }
  if (load < state.listedLoad && !state.spaces.some((space) => space.id === spaceId)) {
    return undefined;
  }
  return withSpace(
    withHome(state, spaceId, (latest) => withHomeLoaded(latest, load, details)),
    summaryOf(details),
  );
};

/**
 * An action's answer (rename, describe, a member added, changed or
 * removed), for the action numbered `started` as a load taken when it was
 * sent: the Space's details, in its home and the list. A home load that
 * started before the action answers too late (`withHomeAnswer` drops it),
 * so it never puts back what the action changed. `undefined` when the
 * answer is dropped by the same rule as a home load's: a read of the home
 * started after the action was sent, or a list read that did no longer has
 * the Space (deleted, or the person removed, meanwhile), so the answer may
 * be older than what was read; the caller reads the Spaces again instead.
 */
export const withSpaceChanged = (
  state: SpacesState,
  started: number,
  details: SpaceDetails,
): SpacesState | undefined => {
  const answered = withHomeAnswer(state, details.id, started, details);
  return answered === undefined
    ? undefined
    : withActionApplied(withHome(answered, details.id, (home) => ({ ...home, load: started })));
};

/**
 * The person is not in the Space any more (they left it, deleted it, or
 * the server says it is gone), numbered `load`, a load taken once the
 * server answered: out of the list, its home gone, and a home load that
 * started before it never brings it back.
 */
export const withoutSpace = (state: SpacesState, load: number, spaceId: string): SpacesState =>
  withActionApplied({
    ...state,
    spaces: state.spaces.filter((space) => space.id !== spaceId),
    homes: state.homes.map((home) =>
      home.spaceId === spaceId ? { ...home, load, gone: true, reloading: false } : home,
    ),
  });

/** Load `load` of the home failed; when `gone`, the Space is not the person's any more. */
export const withHomeLoadFailed = (
  home: SpaceHomeState,
  load: number,
  error: string,
  gone: boolean,
): SpaceHomeState => loadFailed(home, load, error, gone, (latest) => ({ ...latest, gone }));

export const spacesViewOf = (state: SpacesState | undefined): SpacesView => ({
  _tag: "SpacesView",
  workspace:
    state === undefined
      ? null
      : {
          accountId: state.accountId,
          workspaceId: state.workspaceId,
          spaces: state.spaces,
          status: state.status,
          fromCache: state.fromCache,
          reloading: state.reloading,
          error: state.error,
          homes: state.homes.map(({ load: _load, ...home }) => home),
        },
});
