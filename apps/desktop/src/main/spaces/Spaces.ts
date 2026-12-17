import {
  InvalidWorkspaceRequest,
  type SpaceDetails,
  SpaceNotFound,
  type SpacesView,
} from "@zeke/shared";
import {
  normalizeSpaceDescription,
  normalizeSpaceName,
  spaceDescriptionMaxLength,
  spaceNameMaxLength,
} from "@zeke/shared/docRules";
import { Context, Duration, Effect, Layer, Result } from "effect";
import type { DocsAnswer } from "../../docsIpc.ts";
import type { NewSpace } from "../../spacesIpc.ts";
import { Accounts, type SignedInSession } from "../accounts/Accounts.ts";
import { describeFailure, findSession } from "../accounts/accountSessions.ts";
import { Cache } from "../cache/Cache.ts";
import { callFailureSentence, callNotices } from "../docs/docNotices.ts";
import { ServerApi, type SpacesCallFailure } from "../ServerApi.ts";
import { makeSelectedWorkspaceCore } from "../workspaceLists/selectedWorkspaceList.ts";
import {
  homeOf,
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
  withSpace,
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
 * - Creating a Space adds its first members in the same request: the
 *   server makes all of it or nothing.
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

const refused = (message: string) => ({ status: "error", message }) as const;

const makeSpaces = Effect.gen(function* () {
  const accounts = yield* Accounts;
  const server = yield* ServerApi;
  const cache = yield* Cache;
  const listener = yield* SpacesListener;
  let lastLoad = 0;

  const list = yield* makeSelectedWorkspaceCore<SpacesState>({
    name: "the Spaces",
    listFor: spacesFor,
    reloadDelay: spacesReloadDelay,
    publish: (latest) => listener.changed(spacesViewOf(latest)),
    load: (held, session) => load(held, session),
    prepare: (accountId, workspaceId): Effect.Effect<void> =>
      Effect.gen(function* () {
        const cached = yield* cache.spaceList(accountId, workspaceId);
        yield* updateFor(
          accountId,
          workspaceId,
          (latest: SpacesState) => withCachedSpaces(latest, cached),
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
      lastLoad += 1;
      const number = lastLoad;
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
      lastLoad += 1;
      const number = lastLoad;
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

  return Spaces.of({
    view: Effect.map(list.current, spacesViewOf),
    refresh: (accountId, workspaceId) => list.refresh(accountId, workspaceId),
    openHome,
    createSpace,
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
  }
>()("@zeke/desktop/Spaces") {
  static readonly layer = Layer.effect(Spaces, makeSpaces);
}
