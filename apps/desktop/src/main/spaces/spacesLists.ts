import type {
  DocsStatus,
  LiveNotice,
  LiveSpaceDocCount,
  SpaceFolder,
  SpaceDetails,
  SpaceSummary,
  SpacesView,
} from "@zeke/shared";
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
  /** The load whose server answer `details` shows, or 0. */
  readonly readLoad: number;
}

export interface SpacesState extends Loadable {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly spaces: ReadonlyArray<SpaceSummary>;
  /** The latest load started when the person last created a Space: its answer, and older ones', is stale. */
  readonly changedDuring: number;
  /** The list load whose server answer `spaces` shows, or 0. */
  readonly listedLoad: number;
  /** The number of the last action whose answer was applied, taken as it answered, or 0. */
  readonly actedAt: number;
  /** The homes opened this run in this workspace, in the order they were opened. */
  readonly homes: ReadonlyArray<SpaceHomeState>;
  /**
   * How many people have each of the Spaces' documents open now ("here
   * now"), by doc id, from the workspace's live connection: memory only,
   * never this computer's cache, and only counts above `0`.
   */
  readonly hereNow: HereNowCounts;
}

/** One document's head count, and the Space the room said it is in. */
export interface HereNow {
  readonly spaceId: string;
  readonly count: number;
  /**
   * The latest load number taken when it was heard: a list load numbered
   * after it that leaves its Space out drops it ({@link hereNowListed}).
   */
  readonly heard: number;
}

/** A workspace's counts, by doc id. */
export type HereNowCounts = ReadonlyMap<string, HereNow>;

export const noneHereNow: HereNowCounts = new Map();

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
  actedAt: 0,
  homes: [],
  hereNow: noneHereNow,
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
        homes: [
          ...state.homes,
          change({ ...notLoaded, spaceId, details: null, gone: false, readLoad: 0 }),
        ],
      }
    : { ...state, homes: state.homes.map((home) => (home === held ? change(home) : home)) };
};

/** What this computer's cache held of the home, shown until the server answers. */
export const withCachedHome = (home: SpaceHomeState, details: SpaceDetails | undefined) =>
  cachedInto(home, details === undefined ? undefined : (latest) => ({ ...latest, details }));

export const withHomeLoadStarted = loadStarted<SpaceHomeState>;

export const withHomeLoaded = (home: SpaceHomeState, load: number, details: SpaceDetails) =>
  loaded(home, load, (latest) => ({ ...latest, details, gone: false, readLoad: load }));

/**
 * The server's details for home load `load`, in the home and the list; or
 * `undefined` when the answer is dropped: a newer load of the home started,
 * or a list read that started after it no longer has the Space (the person
 * left it, or it was deleted), so a slow answer never puts it back. Its
 * folders and order stay as held when an action answered meanwhile: the
 * details may be from before it.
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
  const listed = state.spaces.find((space) => space.id === spaceId);
  if (load < state.listedLoad && listed === undefined) {
    return undefined;
  }
  const latest: SpaceDetails =
    state.actedAt > load && listed !== undefined
      ? {
          ...details,
          ...(listed.folders === undefined ? {} : { folders: listed.folders }),
          ...(listed.position === undefined ? {} : { position: listed.position }),
        }
      : details;
  return withSpace(
    withHome(state, spaceId, (shown) => withHomeLoaded(shown, load, latest)),
    summaryOf(latest),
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
 * Whether what the state shows may be newer than the answer to an action
 * sent when the load number was `started`: a read that began after it has
 * answered, or another action has. Such an answer cannot say what is there
 * now (a Space or a folder it holds may be gone since), so it is not
 * applied, and the Spaces are read again.
 */
export const isOvertaken = (state: SpacesState, started: number) =>
  state.listedLoad > started ||
  state.actedAt > started ||
  state.homes.some((home) => home.readLoad > started);

/** The person's own order from the server's list `listed`: only the Spaces' keys are taken. */
export const withSpacesArranged = (
  state: SpacesState,
  listed: ReadonlyArray<SpaceSummary>,
): SpacesState => {
  const positions = new Map(listed.map((space) => [space.id, space.position]));
  return withActionApplied({
    ...state,
    spaces: state.spaces.map((space) => {
      const position = positions.get(space.id);
      return position === undefined ? space : { ...space, position };
    }),
  });
};

/**
 * The Space's folders changed by `change`, in the list and in its home. The
 * server tells of the change too, so a slower read is put right by the next.
 */
export const withSpaceFolders = (
  state: SpacesState,
  spaceId: string,
  change: (folders: ReadonlyArray<SpaceFolder>) => ReadonlyArray<SpaceFolder>,
): SpacesState =>
  withActionApplied({
    ...state,
    spaces: state.spaces.map((space) =>
      space.id === spaceId ? { ...space, folders: change(space.folders ?? []) } : space,
    ),
    homes: state.homes.map((home) =>
      home.spaceId === spaceId && home.details !== null
        ? { ...home, details: { ...home.details, folders: change(home.details.folders ?? []) } }
        : home,
    ),
  });

/** `folder` in place of the one with its id, or last when new: `position` says where it shows. */
export const withSpaceFolder = (state: SpacesState, spaceId: string, folder: SpaceFolder) =>
  withSpaceFolders(state, spaceId, (folders) =>
    folders.some((each) => each.id === folder.id)
      ? folders.map((each) => (each.id === folder.id ? folder : each))
      : [...folders, folder],
  );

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

/**
 * The counts a `Hello` says, in place of every count held: the room sends
 * one on every connection and after every check, so a count lost or left
 * over (a reconnect, a room that restarted) is put right by it. `heard` is
 * the latest load number taken.
 */
export const hereNowSaid = (
  held: HereNowCounts,
  counts: ReadonlyArray<LiveSpaceDocCount>,
  heard: number,
): HereNowCounts => {
  if (counts.length === 0 && held.size === 0) {
    return held;
  }
  return new Map(
    counts
      .filter((each) => each.count > 0)
      .map((each) => [each.docId, { spaceId: each.spaceId, count: each.count, heard }] as const),
  );
};

/** One document's count changed (`SpaceDocHereNow`); `0` takes it away. */
export const hereNowChanged = (
  held: HereNowCounts,
  said: LiveSpaceDocCount,
  heard: number,
): HereNowCounts => {
  const before = held.get(said.docId);
  if (said.count <= 0) {
    // A `0` for another Space than the one held is late: the doc moved since.
    if (before === undefined || before.spaceId !== said.spaceId) {
      return held;
    }
    const next = new Map(held);
    next.delete(said.docId);
    return next;
  }
  if (before?.spaceId === said.spaceId && before.count === said.count) {
    return held;
  }
  return new Map(held).set(said.docId, { spaceId: said.spaceId, count: said.count, heard });
};

/**
 * The counts after list load `load` answered `spaces`: a count of a Space
 * it leaves out, heard before the load was taken, goes, since the person
 * is not in that Space any more and its room stopped telling them. One
 * heard since may be for a Space this list was read too early to have.
 */
export const hereNowListed = (
  held: HereNowCounts,
  spaces: ReadonlyArray<SpaceSummary>,
  load: number,
): HereNowCounts => {
  const listed = new Set(spaces.map((space) => space.id));
  const kept = [...held].filter(([, here]) => listed.has(here.spaceId) || here.heard >= load);
  return kept.length === held.size ? held : new Map(kept);
};

/** The counts without those of `spaceId`, a Space the person is not in any more. */
export const hereNowWithoutSpace = (held: HereNowCounts, spaceId: string): HereNowCounts => {
  const kept = [...held].filter(([, here]) => here.spaceId !== spaceId);
  return kept.length === held.size ? held : new Map(kept);
};

/** {@link hereNowSaid} on `state`, heard at its latest load. */
export const withHereNowSaid = (
  state: SpacesState,
  counts: ReadonlyArray<LiveSpaceDocCount>,
): SpacesState => {
  const hereNow = hereNowSaid(state.hereNow, counts, state.load);
  return hereNow === state.hereNow ? state : { ...state, hereNow };
};

/** {@link hereNowChanged} on `state`, heard at its latest load. */
export const withHereNow = (state: SpacesState, said: LiveSpaceDocCount): SpacesState => {
  const hereNow = hereNowChanged(state.hereNow, said, state.load);
  return hereNow === state.hereNow ? state : { ...state, hereNow };
};

/**
 * The counts of the Spaces listed now. Only the view filters: a count can
 * arrive while an older list read is on its way, before its Space is
 * listed, and shows once it is; the next `Hello` drops any left over.
 */
const listedHereNow = (state: SpacesState) => {
  const listed = new Set(state.spaces.map((space) => space.id));
  return [...state.hereNow]
    .filter(([, here]) => listed.has(here.spaceId))
    .map(([docId, here]) => ({ docId, spaceId: here.spaceId, count: here.count }));
};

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
          homes: state.homes.map(({ load: _load, readLoad: _readLoad, ...home }) => home),
          hereNow: listedHereNow(state),
        },
});
