import {
  DocPlaceChanged,
  type DocRole,
  InvalidWorkspaceRequest,
  type PlacedItem,
  SpaceActionNotAllowed,
  type SpaceDetails,
  type SpaceFolder,
  SpaceFolderNotFound,
  SpaceNotFound,
  type SpacesView,
} from "@zeke/shared";
import {
  normalizeSpaceDescription,
  normalizeSpaceName,
  spaceDescriptionMaxLength,
  spaceNameMaxLength,
} from "@zeke/shared/docRules";
import { Context, Duration, Effect, Layer, Predicate, Result } from "effect";
import type { DocsAnswer } from "../../docsIpc.ts";
import type { NewSpace, SpaceEdit } from "../../spacesIpc.ts";
import { Accounts, type SignedInSession } from "../accounts/Accounts.ts";
import { describeFailure, findSession } from "../accounts/accountSessions.ts";
import { Cache } from "../cache/Cache.ts";
import { callFailureSentence, callNotices } from "../docs/docNotices.ts";
import { withFolderName } from "../docs/Docs.ts";
import { ServerApi, type SpacesCallFailure } from "../ServerApi.ts";
import { Live } from "../live/Live.ts";
import { makeSelectedWorkspaceCore } from "../workspaceLists/selectedWorkspaceList.ts";
import { Workspaces } from "../workspaces/Workspaces.ts";
import {
  hereNowChanged,
  type HereNowCounts,
  hereNowListed,
  hereNowSaid,
  hereNowWithoutSpace,
  homeOf,
  noneHereNow,
  isOvertaken,
  isSpacesOf,
  isStaleLoad,
  noticeChangesSpaces,
  type SpacesState,
  spacesFor,
  spacesViewOf,
  summaryOf,
  withActionApplied,
  withCachedHome,
  withCachedSpaces,
  withHome,
  withHomeAnswer,
  withHomeLoaded,
  withHomeLoadFailed,
  withHomeLoadStarted,
  withoutSpace,
  withSpace,
  withSpaceChanged,
  withSpaceFolder,
  withSpaceFolders,
  withSpacesArranged,
  withSpacesLoaded,
  withSpacesLoadFailed,
  withSpacesLoadStarted,
} from "./spacesLists.ts";

/**
 * The selected workspace's Spaces and the homes of the Spaces opened this
 * run, kept live, and the actions of browsing and creating them. The
 * rules of the lists are in `spacesLists.ts`.
 *
 * - The list follows the selected workspace as the docs list does
 *   (`workspaceLists/selectedWorkspaceList.ts`): it shows at once from
 *   this computer's cache, then from the server, whose list the cache then
 *   keeps. A home opened (`openHome`) shows likewise from the cache first,
 *   so both read offline.
 * - A Space's documents are not held here: they are the docs list's
 *   (`Docs`), which lists every doc the person can open, a Space's among
 *   them, so its home, the sidebar and ⌘T always agree.
 * - On `SpacesChanged`, and on each catch-up after a connection opened (a
 *   notice may have been lost), the list and every home held are read
 *   again, coalesced and a moment later.
 * - "Here now" (how many people have each of the Spaces' documents open)
 *   comes from each workspace's live connection alone: each `Hello` says
 *   all of it, each `SpaceDocHereNow` one change. It is held in memory for
 *   every workspace in the rail, the ones not on screen included, so
 *   coming back to one shows its counts at once, and never saved to this
 *   computer's cache. A Space that leaves the list takes its counts with
 *   it, so they never come back stale if the person is added again.
 * - Creating a Space adds its first members in the same request: the
 *   server makes all of it or nothing.
 * - Managing a Space (renaming or describing it, its members and roles,
 *   leaving or deleting it) applies the server's answer to its home and
 *   the list at once, numbered as a load so a read that was out before it
 *   cannot put back what it changed. A Space the server answers
 *   `SpaceNotFound` for leaves the list, and off this computer, as one the
 *   person left or deleted does; `SpaceActionNotAllowed` reads the list
 *   and homes again, as the person's role has changed. The docs list hears
 *   of the Space's documents from the server (`DocsChanged`, a moment
 *   later); the window reloads it at once after leaving or deleting, so
 *   the sidebar does not wait for that notice.
 *
 * Nothing here logs an id, a name or a title: fixed sentences, with at most
 * a failure's name.
 */

/** What people read when something about Spaces goes wrong. No ids, codes or jargon. */
export const spaceNotices = {
  ...callNotices,
  notLoaded: "Zeke could not load your Spaces.",
  homeNotLoaded: "Zeke could not load this Space.",
  badName: `A Space name needs 1 to ${spaceNameMaxLength} characters.`,
  badDescription: `A description can be at most ${spaceDescriptionMaxLength} characters.`,
} as const;

/** The sentence for a failed Spaces call. */
export const spacesNoticeOf = (
  failure: SpacesCallFailure,
  fallback: string = spaceNotices.failed,
): string => {
  if (failure instanceof InvalidWorkspaceRequest) {
    return spaceNotices.invalid;
  }
  return callFailureSentence(failure) ?? fallback;
};

/** Hears about every change, to pass it on to the window. */
export class SpacesListener extends Context.Service<
  SpacesListener,
  { changed(view: SpacesView): Effect.Effect<void> }
>()("@zeke/desktop/SpacesListener") {}

/** How long a notice's reload waits, so a burst of notices reads the lists once. */
export const spacesReloadDelay = Duration.millis(400);

/** Where a workspace's counts are kept in `Spaces`. */
const hereNowKey = (accountId: string, workspaceId: string) => `${accountId} ${workspaceId}`;

const refused = (message: string) => ({ status: "error", message }) as const;

const makeSpaces = Effect.gen(function* () {
  const accounts = yield* Accounts;
  const server = yield* ServerApi;
  const cache = yield* Cache;
  const listener = yield* SpacesListener;
  const live = yield* Live;
  const workspaces = yield* Workspaces;
  const scope = yield* Effect.scope;
  let lastLoad = 0;
  /** A new number for a load, or an action applied as one: later than every one before. */
  const nextLoad = Effect.sync(() => {
    lastLoad += 1;
    return lastLoad;
  });

  /** Each workspace's counts, by account and workspace: the one place they are kept. */
  const hereNowKept = new Map<string, HereNowCounts>();
  const hereNowOf = (accountId: string, workspaceId: string) =>
    hereNowKept.get(hereNowKey(accountId, workspaceId)) ?? noneHereNow;

  /** Changes a workspace's counts kept, at once; whether they changed. */
  const keepHereNow = (
    accountId: string,
    workspaceId: string,
    change: (held: HereNowCounts) => HereNowCounts,
  ): boolean => {
    const held = hereNowOf(accountId, workspaceId);
    const next = change(held);
    if (next === held) {
      return false;
    }
    if (next.size === 0) {
      hereNowKept.delete(hereNowKey(accountId, workspaceId));
    } else {
      hereNowKept.set(hereNowKey(accountId, workspaceId), next);
    }
    return true;
  };

  /** Shows the counts kept for the workspace, if it is the one held. */
  const showHereNow = (accountId: string, workspaceId: string) =>
    updateFor(
      accountId,
      workspaceId,
      (latest) => {
        const kept = hereNowOf(accountId, workspaceId);
        return latest.hereNow === kept ? latest : { ...latest, hereNow: kept };
      },
      false,
    );

  /** {@link keepHereNow}, then shows them. */
  const changeHereNow = (
    accountId: string,
    workspaceId: string,
    change: (held: HereNowCounts) => HereNowCounts,
  ) =>
    keepHereNow(accountId, workspaceId, change) ? showHereNow(accountId, workspaceId) : Effect.void;

  /** Forgets the counts of workspaces no longer in the rail, or of an account no longer on it. */
  const forgetHereNowOfLeftWorkspaces = Effect.gen(function* () {
    const view = yield* workspaces.view;
    const inRail = new Set<string>();
    for (const account of view.accounts) {
      if (account.status !== "loaded") {
        // Not read yet: its workspaces are not known to be gone.
        for (const key of hereNowKept.keys()) {
          if (key.startsWith(`${account.accountId} `)) {
            inRail.add(key);
          }
        }
        continue;
      }
      for (const workspace of account.workspaces) {
        inRail.add(hereNowKey(account.accountId, workspace.id));
      }
    }
    for (const key of hereNowKept.keys()) {
      if (!inRail.has(key)) {
        hereNowKept.delete(key);
      }
    }
  });

  const list = yield* makeSelectedWorkspaceCore<SpacesState>({
    name: "the Spaces",
    listFor: spacesFor,
    reloadDelay: spacesReloadDelay,
    publish: (latest) => listener.changed(spacesViewOf(latest)),
    load: (held, session) => load(held, session),
    prepare: (accountId, workspaceId): Effect.Effect<void> =>
      Effect.gen(function* () {
        const cached = yield* cache.spaceList(accountId, workspaceId);
        yield* forgetHereNowOfLeftWorkspaces;
        yield* updateFor(
          accountId,
          workspaceId,
          (latest: SpacesState) => ({
            ...withCachedSpaces(latest, cached),
            hereNow: hereNowOf(accountId, workspaceId),
          }),
          false,
        );
      }),
  });

  /**
   * `update` on the workspace, if it is the one held; the cache keeps the
   * list it leaves once the server's answer is shown, never an answer dropped.
   */
  const updateFor = (
    accountId: string,
    workspaceId: string,
    update: (latest: SpacesState) => SpacesState,
    save = true,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const saved = yield* list.modify((latest) => {
        if (!isSpacesOf(latest, accountId, workspaceId)) {
          return [undefined, latest] as const;
        }
        const next = update(latest);
        return [next, next] as const;
      });
      if (save && saved !== undefined && saved.status === "loaded" && !saved.fromCache) {
        yield* cache.saveSpaceList(accountId, workspaceId, { spaces: saved.spaces });
      }
    });

  /** Reads the list `held`, and the homes it holds, from the server with `session`. */
  const load = (held: SpacesState, session: SignedInSession): Effect.Effect<void> =>
    Effect.gen(function* () {
      const { accountId, workspaceId } = held;
      const number = yield* nextLoad;
      yield* updateFor(
        accountId,
        workspaceId,
        (latest) => withSpacesLoadStarted(latest, number),
        false,
      );
      const answer = yield* server.listSpaces(session.token, workspaceId).pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        yield* updateFor(accountId, workspaceId, (latest) =>
          withSpacesLoaded(latest, number, answer.success.spaces),
        );
        const latest = yield* list.current;
        if (
          isSpacesOf(latest, accountId, workspaceId) &&
          latest.load === number &&
          isStaleLoad(latest, number)
        ) {
          // A Space was created while this load was out, so its answer was
          // dropped: read it again for any other change it held.
          yield* list.reloadSoon(accountId, workspaceId);
        }
        if (isSpacesOf(latest, accountId, workspaceId) && latest.listedLoad === number) {
          yield* changeHereNow(accountId, workspaceId, (counts) =>
            hereNowListed(counts, answer.success.spaces, number),
          );
          // The person is not in these any more: their homes stay off this computer.
          yield* Effect.forEach(
            latest.homes.filter(
              (home) => home.gone && !latest.spaces.some((space) => space.id === home.spaceId),
            ),
            (home) => cache.forgetSpaceHome(accountId, workspaceId, home.spaceId),
            { discard: true },
          );
        }
      } else {
        yield* Effect.logWarning(`Loading the Spaces failed: ${describeFailure(answer.failure)}`);
        yield* list.noteRefusal(answer.failure, session);
        yield* updateFor(
          accountId,
          workspaceId,
          (latest) => withSpacesLoadFailed(latest, number, spaceNotices.notLoaded),
          false,
        );
      }
      const latest = yield* list.current;
      if (isSpacesOf(latest, accountId, workspaceId)) {
        yield* Effect.forEach(
          latest.homes.filter((home) => !home.gone),
          (home) => loadHome(accountId, workspaceId, home.spaceId, session),
          { concurrency: 4, discard: true },
        );
      }
    });

  /** Reads one Space's details from the server, and keeps them. */
  const loadHome = (
    accountId: string,
    workspaceId: string,
    spaceId: string,
    session: SignedInSession,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const number = yield* nextLoad;
      yield* updateFor(
        accountId,
        workspaceId,
        (latest) => withHome(latest, spaceId, (home) => withHomeLoadStarted(home, number)),
        false,
      );
      const answer = yield* server
        .getSpace(session.token, workspaceId, spaceId)
        .pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        const details = answer.success;
        // A newer load's answer, or a newer list without the Space, wins: a dropped answer is not saved.
        const kept = yield* list.modify((latest) => {
          if (!isSpacesOf(latest, accountId, workspaceId)) {
            return [undefined, latest] as const;
          }
          const next = withHomeAnswer(latest, spaceId, number, details);
          return next === undefined ? ([undefined, latest] as const) : ([next, next] as const);
        });
        if (kept !== undefined) {
          yield* cache.saveSpaceHome(accountId, workspaceId, spaceId, details);
          if (kept.status === "loaded" && !kept.fromCache) {
            yield* cache.saveSpaceList(accountId, workspaceId, { spaces: kept.spaces });
          }
        }
        return;
      }
      yield* Effect.logWarning(`Loading a Space failed: ${describeFailure(answer.failure)}`);
      yield* list.noteRefusal(answer.failure, session);
      const gone = answer.failure instanceof SpaceNotFound;
      if (gone) {
        yield* cache.forgetSpaceHome(accountId, workspaceId, spaceId);
      }
      yield* updateFor(
        accountId,
        workspaceId,
        (latest) =>
          withHome(latest, spaceId, (home) =>
            withHomeLoadFailed(
              home,
              number,
              gone ? spaceNotices.spaceGone : spaceNotices.homeNotLoaded,
              gone,
            ),
          ),
        false,
      );
    });

  // Every workspace's connection, not only the one on screen: kept at
  // once, in the order heard, and shown after.
  yield* live.followNotices(({ accountId, workspaceId, notice }) =>
    Effect.suspend(() => {
      const changed = Predicate.isTagged(notice, "Hello")
        ? keepHereNow(accountId, workspaceId, (held) =>
            hereNowSaid(held, notice.hereNow ?? [], lastLoad),
          )
        : Predicate.isTagged(notice, "SpaceDocHereNow")
          ? keepHereNow(accountId, workspaceId, (held) => hereNowChanged(held, notice, lastLoad))
          : false;
      return changed
        ? Effect.forkIn(showHereNow(accountId, workspaceId), scope).pipe(Effect.asVoid)
        : Effect.void;
    }),
  );

  yield* list.start((heard, held) =>
    noticeChangesSpaces(heard.notice)
      ? list.reloadSoon(held.accountId, held.workspaceId)
      : Effect.void,
  );

  const openHome = (accountId: string, workspaceId: string, spaceId: string) =>
    Effect.gen(function* () {
      if (!(yield* list.holdsOrLog(accountId, workspaceId))) {
        return;
      }
      const held = yield* list.current;
      if (held === undefined || homeOf(held, spaceId) === undefined) {
        const cached = yield* cache.spaceHome(accountId, workspaceId, spaceId);
        yield* updateFor(
          accountId,
          workspaceId,
          (latest) => withHome(latest, spaceId, (home) => withCachedHome(home, cached)),
          false,
        );
      }
      const session = yield* list.sessionOf(accountId);
      if (session !== undefined) {
        yield* loadHome(accountId, workspaceId, spaceId, session);
      }
    });

  const createSpace = (
    accountId: string,
    workspaceId: string,
    request: NewSpace,
  ): Effect.Effect<DocsAnswer<SpaceDetails>> =>
    Effect.gen(function* () {
      const name = normalizeSpaceName(request.name);
      if (name === null) {
        return refused(spaceNotices.badName);
      }
      const description = normalizeSpaceDescription(request.description);
      if (description === undefined) {
        return refused(spaceNotices.badDescription);
      }
      const lookup = yield* findSession(accounts, accountId);
      if (!lookup.found) {
        return refused(lookup.notice);
      }
      const answer = yield* server
        .createSpace(lookup.session.token, workspaceId, {
          name,
          description,
          ...(request.memberIds.length === 0
            ? {}
            : { members: { userIds: request.memberIds, role: request.role } }),
        })
        .pipe(Effect.result);
      if (Result.isFailure(answer)) {
        yield* Effect.logWarning(`Creating a Space failed: ${describeFailure(answer.failure)}`);
        yield* list.noteRefusal(answer.failure, lookup.session);
        return refused(spacesNoticeOf(answer.failure));
      }
      const space = answer.success;
      // Shown at once, and kept by the next list load that started after it.
      yield* updateFor(accountId, workspaceId, (latest) =>
        withActionApplied(
          withHome(withSpace(latest, summaryOf(space)), space.id, (home) =>
            withHomeLoaded(home, home.load, space),
          ),
        ),
      );
      yield* cache.saveSpaceHome(accountId, workspaceId, space.id, space);
      return { status: "done", value: space } as const;
    });

  /**
   * Runs one call on a Space with the account's token, and applies its
   * answer (`apply`) to the list held; a refusal answers its sentence, and
   * `SpaceNotFound` takes the Space out of the list. `apply` gets two load
   * numbers: `started`, taken before the call was sent, and `answered`,
   * taken once it answered. An `update` that answers `undefined` dropped
   * the answer as older than a read since: nothing is kept, and the
   * Spaces are read again. With `ifLatest`, so does one overtaken while it
   * was out (`isOvertaken`), and the read is waited for, so the window
   * never sees the change go back and come again.
   */
  const change = <A, B>(
    accountId: string,
    workspaceId: string,
    spaceId: string,
    what: string,
    call: (token: string) => Effect.Effect<A, SpacesCallFailure>,
    apply: (
      answer: A,
      numbers: { readonly started: number; readonly answered: number },
    ) => {
      readonly update: (latest: SpacesState) => SpacesState | undefined;
      readonly keep: Effect.Effect<void>;
      readonly value: B;
      readonly ifLatest?: boolean;
    },
  ): Effect.Effect<DocsAnswer<B>> =>
    Effect.gen(function* () {
      const lookup = yield* findSession(accounts, accountId);
      if (!lookup.found) {
        return refused(lookup.notice);
      }
      const started = yield* nextLoad;
      const answer = yield* call(lookup.session.token).pipe(Effect.result);
      if (Result.isFailure(answer)) {
        yield* Effect.logWarning(`${what} failed: ${describeFailure(answer.failure)}`);
        yield* list.noteRefusal(answer.failure, lookup.session);
        if (answer.failure instanceof SpaceNotFound) {
          yield* forget(accountId, workspaceId, spaceId);
          yield* list.reloadSoon(accountId, workspaceId);
        }
        if (
          answer.failure instanceof SpaceActionNotAllowed ||
          answer.failure instanceof SpaceFolderNotFound ||
          answer.failure instanceof DocPlaceChanged
        ) {
          // The person's role, a folder or the order changed since the window last read them.
          yield* list.reloadSoon(accountId, workspaceId);
        }
        return refused(spacesNoticeOf(answer.failure));
      }
      const answered = yield* nextLoad;
      const applied = apply(answer.success, { started, answered });
      // The state the answer left, why it was dropped, or `undefined` once another workspace is held.
      const kept = yield* list.modify<SpacesState | "dropped" | "overtaken" | undefined>(
        (latest) => {
          if (!isSpacesOf(latest, accountId, workspaceId)) {
            return [undefined, latest];
          }
          if (applied.ifLatest === true && isOvertaken(latest, started)) {
            return ["overtaken", latest];
          }
          const changed = applied.update(latest);
          const next = changed === undefined ? undefined : { ...changed, actedAt: answered };
          return next === undefined ? ["dropped", latest] : [next, next];
        },
      );
      if (kept === "overtaken") {
        yield* list.refresh(accountId, workspaceId);
        return { status: "done", value: applied.value } as const;
      }
      if (kept === "dropped") {
        yield* list.reloadSoon(accountId, workspaceId);
        return { status: "done", value: applied.value } as const;
      }
      if (kept?.status === "loaded" && !kept.fromCache) {
        yield* cache.saveSpaceList(accountId, workspaceId, { spaces: kept.spaces });
      }
      yield* applied.keep;
      return { status: "done", value: applied.value } as const;
    });

  /** The Space is not the person's any more: out of the list, and off this computer. */
  const forget = (accountId: string, workspaceId: string, spaceId: string) =>
    Effect.gen(function* () {
      const number = yield* nextLoad;
      yield* updateFor(accountId, workspaceId, (latest) => withoutSpace(latest, number, spaceId));
      yield* changeHereNow(accountId, workspaceId, (counts) =>
        hereNowWithoutSpace(counts, spaceId),
      );
      yield* forgetOnDisk(accountId, workspaceId, spaceId);
    });

  /**
   * The Space off this computer: its home, and its place in the list
   * saved, even while the list shown is the cache's (which `updateFor`
   * does not save), so it is never kept until the next server read.
   */
  const forgetOnDisk = (accountId: string, workspaceId: string, spaceId: string) =>
    Effect.gen(function* () {
      yield* cache.forgetSpaceHome(accountId, workspaceId, spaceId);
      const saved = yield* cache.spaceList(accountId, workspaceId);
      if (saved?.spaces.some((space) => space.id === spaceId)) {
        yield* cache.saveSpaceList(accountId, workspaceId, {
          spaces: saved.spaces.filter((space) => space.id !== spaceId),
        });
      }
    });

  /** {@link change} for a call that answers the Space's details. */
  const changeDetails = (
    accountId: string,
    workspaceId: string,
    spaceId: string,
    what: string,
    call: (token: string) => Effect.Effect<SpaceDetails, SpacesCallFailure>,
  ) =>
    change(accountId, workspaceId, spaceId, what, call, (details, { started }) => ({
      update: (latest) => withSpaceChanged(latest, started, details),
      keep: cache.saveSpaceHome(accountId, workspaceId, details.id, details),
      value: details,
    }));

  /** {@link change} for a call after which the person is not in the Space. */
  const changeAway = (
    accountId: string,
    workspaceId: string,
    spaceId: string,
    what: string,
    call: (token: string) => Effect.Effect<unknown, SpacesCallFailure>,
  ) =>
    // Numbered when it answered: no read from before then brings the Space back.
    change(accountId, workspaceId, spaceId, what, call, (_answer, { answered }) => ({
      update: (latest) => withoutSpace(latest, answered, spaceId),
      keep: Effect.andThen(
        changeHereNow(accountId, workspaceId, (counts) => hereNowWithoutSpace(counts, spaceId)),
        forgetOnDisk(accountId, workspaceId, spaceId),
      ),
      value: null,
    }));

  /** {@link change} for a call that answers one of the Space's folders. */
  const changeFolder = (
    accountId: string,
    workspaceId: string,
    spaceId: string,
    what: string,
    call: (token: string) => Effect.Effect<SpaceFolder, SpacesCallFailure>,
  ): Effect.Effect<DocsAnswer<SpaceFolder>> =>
    change(accountId, workspaceId, spaceId, what, call, (folder) => ({
      update: (latest) => withSpaceFolder(latest, spaceId, folder),
      keep: Effect.void,
      value: folder,
      ifLatest: true,
    }));

  const updateSpace = (
    accountId: string,
    workspaceId: string,
    spaceId: string,
    edit: SpaceEdit,
  ): Effect.Effect<DocsAnswer<SpaceDetails>> => {
    const name = edit.name === undefined ? undefined : normalizeSpaceName(edit.name);
    if (name === null) {
      return Effect.succeed(refused(spaceNotices.badName));
    }
    const description =
      edit.description === undefined ? undefined : normalizeSpaceDescription(edit.description);
    if (edit.description !== undefined && description === undefined) {
      return Effect.succeed(refused(spaceNotices.badDescription));
    }
    return changeDetails(accountId, workspaceId, spaceId, "Changing a Space", (token) =>
      server.updateSpace(token, workspaceId, spaceId, {
        ...(name === undefined ? {} : { name }),
        ...(description === undefined ? {} : { description }),
      }),
    );
  };

  return Spaces.of({
    view: Effect.map(list.current, spacesViewOf),
    refresh: (accountId, workspaceId) => list.refresh(accountId, workspaceId),
    openHome,
    createSpace,
    updateSpace,
    deleteSpace: (accountId, workspaceId, spaceId) =>
      changeAway(accountId, workspaceId, spaceId, "Deleting a Space", (token) =>
        server.deleteSpace(token, workspaceId, spaceId),
      ),
    setSpaceMember: (accountId, workspaceId, spaceId, userId, role) =>
      changeDetails(accountId, workspaceId, spaceId, "Setting a Space member's role", (token) =>
        server.setSpaceMember(token, workspaceId, spaceId, { userId, role }),
      ),
    removeSpaceMember: (accountId, workspaceId, spaceId, userId) =>
      changeDetails(accountId, workspaceId, spaceId, "Removing a Space member", (token) =>
        server.removeSpaceMember(token, workspaceId, spaceId, userId),
      ),
    leaveSpace: (accountId, workspaceId, spaceId) =>
      changeAway(accountId, workspaceId, spaceId, "Leaving a Space", (token) =>
        server.leaveSpace(token, workspaceId, spaceId),
      ),
    arrangeSpace: (accountId, workspaceId, spaceId, after) =>
      change(
        accountId,
        workspaceId,
        spaceId,
        "Arranging the Spaces",
        (token) => server.arrangeSpace(token, workspaceId, spaceId, after),
        ({ spaces: listed }) => ({
          update: (latest) => withSpacesArranged(latest, listed),
          keep: Effect.void,
          value: null,
          ifLatest: true,
        }),
      ),
    createSpaceFolder: (accountId, workspaceId, spaceId, name) =>
      withFolderName(name, (normalized) =>
        changeFolder(accountId, workspaceId, spaceId, "Creating a Space folder", (token) =>
          server.createSpaceFolder(token, workspaceId, spaceId, normalized),
        ),
      ),
    renameSpaceFolder: (accountId, workspaceId, spaceId, folderId, name) =>
      withFolderName(name, (normalized) =>
        changeFolder(accountId, workspaceId, spaceId, "Renaming a Space folder", (token) =>
          server.renameSpaceFolder(token, workspaceId, spaceId, folderId, normalized),
        ),
      ),
    deleteSpaceFolder: (accountId, workspaceId, spaceId, folderId) =>
      change(
        accountId,
        workspaceId,
        spaceId,
        "Deleting a Space folder",
        (token) => server.deleteSpaceFolder(token, workspaceId, spaceId, folderId),
        () => ({
          update: (latest) =>
            withSpaceFolders(latest, spaceId, (folders) =>
              folders.filter((folder) => folder.id !== folderId),
            ),
          keep: Effect.void,
          value: null,
        }),
      ),
    arrangeSpaceFolder: (accountId, workspaceId, spaceId, folderId, after) =>
      changeFolder(accountId, workspaceId, spaceId, "Arranging a Space folder", (token) =>
        server.arrangeSpaceFolder(token, workspaceId, spaceId, folderId, after),
      ),
  });
});

export class Spaces extends Context.Service<
  Spaces,
  {
    /** The selected workspace's Spaces and the homes opened, as the window gets them. */
    readonly view: Effect.Effect<SpacesView>;
    /** Reads the Spaces of the workspace on screen, and its homes held, again now (Try again). */
    refresh(accountId: string, workspaceId: string): Effect.Effect<void>;
    /** Shows a Space's home from the cache at once, then reads it from the server. */
    openHome(accountId: string, workspaceId: string, spaceId: string): Effect.Effect<void>;
    /** A new Space with the person as its editor and its first members, in one request. */
    createSpace(
      accountId: string,
      workspaceId: string,
      request: NewSpace,
    ): Effect.Effect<DocsAnswer<SpaceDetails>>;
    /** Renames or describes a Space (its editors); a field left out stays. */
    updateSpace(
      accountId: string,
      workspaceId: string,
      spaceId: string,
      edit: SpaceEdit,
    ): Effect.Effect<DocsAnswer<SpaceDetails>>;
    /** Deletes a Space; its documents go back to their owners' Private docs. */
    deleteSpace(
      accountId: string,
      workspaceId: string,
      spaceId: string,
    ): Effect.Effect<DocsAnswer<null>>;
    /** Adds a member with `role`, or changes a member's role (its editors). */
    setSpaceMember(
      accountId: string,
      workspaceId: string,
      spaceId: string,
      userId: string,
      role: DocRole,
    ): Effect.Effect<DocsAnswer<SpaceDetails>>;
    /** Removes another member (its editors). */
    removeSpaceMember(
      accountId: string,
      workspaceId: string,
      spaceId: string,
      userId: string,
    ): Effect.Effect<DocsAnswer<SpaceDetails>>;
    /** Leaves a Space; refused for its last editor. */
    leaveSpace(
      accountId: string,
      workspaceId: string,
      spaceId: string,
    ): Effect.Effect<DocsAnswer<null>>;
    /** Puts the Space right after another in the person's own list, or on top with `null`. */
    arrangeSpace(
      accountId: string,
      workspaceId: string,
      spaceId: string,
      after: string | null,
    ): Effect.Effect<DocsAnswer<null>>;
    /** A new folder in the Space, for everyone in it (its editors, as each call below). */
    createSpaceFolder(
      accountId: string,
      workspaceId: string,
      spaceId: string,
      name: string,
    ): Effect.Effect<DocsAnswer<SpaceFolder>>;
    renameSpaceFolder(
      accountId: string,
      workspaceId: string,
      spaceId: string,
      folderId: string,
      name: string,
    ): Effect.Effect<DocsAnswer<SpaceFolder>>;
    /** Deletes the folder; the docs list hears of its documents from the server. */
    deleteSpaceFolder(
      accountId: string,
      workspaceId: string,
      spaceId: string,
      folderId: string,
    ): Effect.Effect<DocsAnswer<null>>;
    /** Puts the folder right after another item at the Space's top, or on top with `null`. */
    arrangeSpaceFolder(
      accountId: string,
      workspaceId: string,
      spaceId: string,
      folderId: string,
      after: PlacedItem | null,
    ): Effect.Effect<DocsAnswer<SpaceFolder>>;
  }
>()("@zeke/desktop/Spaces") {
  static readonly layer = Layer.effect(Spaces, makeSpaces);
}
