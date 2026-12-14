import type {
  AccountStatus,
  AccountWorkspaces,
  WorkspaceListStatus,
  WorkspaceSelection,
  WorkspacesView,
  WorkspaceView,
} from "@zeke/shared";
import { canRenameWorkspace } from "@zeke/shared/workspacePermissions";
import type { SignedInSession } from "../accounts/Accounts.ts";
import type { RememberedSelection } from "./SelectionFile.ts";

/**
 * What the app knows about each account's workspaces this run. Plain values
 * and pure functions; `Workspaces` keeps them in one `Ref` and tells the
 * window after every change.
 *
 * Rules:
 *
 * - A list is loaded only with the token of an account whose status is
 *   `signed-in`: the server confirmed this run that the token answers for
 *   that person, so the list is theirs. While the account is `checking` or
 *   `unreachable`, it keeps the list it has, the window sees it as
 *   `unconfirmed`, and no load is sent.
 * - An account seen for the first time this run starts from the list its
 *   local cache saved (`followAccounts`' `cached`), even while `checking`
 *   or `unreachable`: the cache file is the account's own, so showing it
 *   shows nobody else's workspaces, and no call is made with it. The
 *   first load replaces it. An account that turns signed out, or whose
 *   token answers for someone else, loses its entry, and the list with it.
 * - An entry's `session` is the account's signed-in token as last followed
 *   (see `followAccounts`). A load starts, and a create or rename answer
 *   applies, only for that token: an answer from a token the account no
 *   longer holds is not put into the list. The load that followed the
 *   change may have been answered before the server acted, so `Workspaces`
 *   then loads the list again with the account's current token.
 * - Only the latest load of an account counts: an answer applies while the
 *   account's `load` is still that load's number. A new session, an account
 *   leaving `signed-in`, a sign-out or a removal moves `load` on or deletes
 *   the entry, so a late answer changes nothing.
 * - A failed load keeps the list it had and only changes the status; it
 *   never empties the list.
 * - A token the server answered 401 for is not loaded again by itself:
 *   `Accounts` checks it, and either drops it (the account is signed out
 *   and its entry goes) or confirms it, which would mean the server
 *   disagrees with itself; then the list shows as `unreachable`, even one
 *   that never loaded, and waits for "Try again".
 */

/**
 * A list's status as stored. `unconfirmed` is not one: the window's status
 * is computed from this and the account (see `viewStatus`).
 */
type StoredListStatus = Exclude<WorkspaceListStatus, "unconfirmed">;

export interface AccountList {
  readonly status: StoredListStatus;
  /** The last list loaded this run, oldest first. */
  readonly workspaces: ReadonlyArray<WorkspaceView>;
  /** Whether a load ever succeeded this run. */
  readonly everLoaded: boolean;
  /**
   * The token of the session this list follows; `undefined` while the
   * account is not `signed-in`.
   */
  readonly session: string | undefined;
  /** The number of the load still out, if any. */
  readonly load: number | undefined;
  /** A token the server answered 401 for; see the rules above. */
  readonly refusedToken: string | undefined;
}

export interface WorkspaceLists {
  /** One entry per account that is not signed out, in the accounts' order. */
  readonly byAccount: ReadonlyMap<string, AccountList>;
  /** The number of the last load started, to number the next one. */
  readonly lastLoad: number;
}

export const noLists: WorkspaceLists = { byAccount: new Map(), lastLoad: 0 };

export interface StartedLoad {
  readonly accountId: string;
  readonly token: string;
  readonly load: number;
}

/** What a load's answer was. `refused`: the server answered 401. */
type LoadOutcome =
  | { readonly kind: "loaded"; readonly workspaces: ReadonlyArray<WorkspaceView> }
  | { readonly kind: "failed" }
  | { readonly kind: "refused" };

const withEntry = (lists: WorkspaceLists, accountId: string, entry: AccountList) => ({
  ...lists,
  // `set` on a key already there keeps its place, so the order holds.
  byAccount: new Map(lists.byAccount).set(accountId, entry),
});

/**
 * Brings the lists in line with the accounts. Returns the loads to start:
 * one for each account that became `signed-in`, or got a new token, since
 * the last call. `cached` holds the cached list of each account that has
 * no entry yet (see the rules above).
 */
export const followAccounts = (
  lists: WorkspaceLists,
  accounts: ReadonlyArray<{ readonly id: string; readonly status: AccountStatus }>,
  sessions: ReadonlyArray<SignedInSession>,
  cached: ReadonlyMap<string, ReadonlyArray<WorkspaceView>>,
): readonly [ReadonlyArray<StartedLoad>, WorkspaceLists] => {
  const byAccount = new Map<string, AccountList>();
  let lastLoad = lists.lastLoad;
  const started: Array<StartedLoad> = [];

  for (const account of accounts) {
    // A signed-out or removed account's workspaces disappear.
    if (account.status === "signed-out") {
      continue;
    }
    const known = lists.byAccount.get(account.id);
    const session = sessions.find((candidate) => candidate.accountId === account.id);

    if (session === undefined) {
      // `checking` or `unreachable`: keep the list, send nothing with the
      // token, and forget any load still out.
      let status: StoredListStatus;
      if (known !== undefined && known.everLoaded) {
        // A list that loaded keeps the status of its last load.
        status = known.status;
      } else if (account.status === "checking") {
        // A list that never loaded waits for the check.
        status = "loading";
      } else {
        // A list that never loaded, of an account that cannot be reached.
        status = "unreachable";
      }
      byAccount.set(account.id, {
        status,
        workspaces: known?.workspaces ?? cached.get(account.id) ?? [],
        everLoaded: known?.everLoaded ?? false,
        session: undefined,
        load: undefined,
        refusedToken: known?.refusedToken,
      });
      continue;
    }

    if (known !== undefined && known.session === session.token) {
      byAccount.set(account.id, known);
      continue;
    }

    const base: AccountList = known ?? {
      status: "loading",
      workspaces: cached.get(account.id) ?? [],
      everLoaded: false,
      session: undefined,
      load: undefined,
      refusedToken: undefined,
    };
    if (session.token === base.refusedToken) {
      // Confirmed again after a 401: no load by itself, so the list shows
      // as `unreachable`, which offers "Try again", even if it never loaded.
      byAccount.set(account.id, {
        ...base,
        status: "unreachable",
        session: session.token,
        load: undefined,
      });
      continue;
    }
    lastLoad += 1;
    byAccount.set(account.id, {
      ...base,
      status: base.everLoaded ? base.status : "loading",
      session: session.token,
      load: lastLoad,
      refusedToken: undefined,
    });
    started.push({ accountId: account.id, token: session.token, load: lastLoad });
  }

  return [started, { byAccount, lastLoad }];
};

/**
 * Starts a new load for each of `sessions` whose account's list follows
 * that token, even a list already loaded or refused: the person asked to
 * try again, or an action found the list out of date. A session whose
 * account signed out, left `signed-in` or moved to another token is
 * skipped: the load that followed that change covers it.
 */
export const startLoads = (
  lists: WorkspaceLists,
  sessions: ReadonlyArray<SignedInSession>,
): readonly [ReadonlyArray<StartedLoad>, WorkspaceLists] => {
  let next = lists;
  const started: Array<StartedLoad> = [];
  for (const session of sessions) {
    const known = next.byAccount.get(session.accountId);
    if (known === undefined || known.session !== session.token) {
      continue;
    }
    const load = next.lastLoad + 1;
    next = withEntry({ ...next, lastLoad: load }, session.accountId, {
      ...known,
      status: known.everLoaded ? known.status : "loading",
      session: session.token,
      load,
      refusedToken: undefined,
    });
    started.push({ accountId: session.accountId, token: session.token, load });
  }
  return [started, next];
};

/** Records the answer of load number `load`, if it is still the latest. */
export const finishLoad = (
  lists: WorkspaceLists,
  accountId: string,
  load: number,
  outcome: LoadOutcome,
): WorkspaceLists => {
  const known = lists.byAccount.get(accountId);
  if (known === undefined || known.load !== load) {
    return lists;
  }
  if (outcome.kind === "loaded") {
    return withEntry(lists, accountId, {
      ...known,
      status: "loaded",
      workspaces: outcome.workspaces,
      everLoaded: true,
      load: undefined,
    });
  }
  return withEntry(lists, accountId, {
    ...known,
    status: "unreachable",
    load: undefined,
    // After a 401 the token is not loaded again by itself; see the rules above.
    refusedToken: outcome.kind === "refused" ? known.session : known.refusedToken,
  });
};

/**
 * The server answered 401 to an action sent with `token`. The list stays,
 * shown as `unreachable` until `Accounts` has checked the account again.
 * Nothing changes if the account has meanwhile moved to another token.
 */
export const refuseSession = (
  lists: WorkspaceLists,
  accountId: string,
  token: string,
): WorkspaceLists => {
  const known = lists.byAccount.get(accountId);
  if (known === undefined || known.session !== token) {
    return lists;
  }
  return withEntry(lists, accountId, {
    ...known,
    status: "unreachable",
    load: undefined,
    refusedToken: token,
  });
};

/** What putting a server's answer into a list did. */
export interface PutResult {
  /** Whether the workspace went into the list. */
  readonly applied: boolean;
  /** The load that replaces one still out, for the caller to start. */
  readonly started: ReadonlyArray<StartedLoad>;
}

/**
 * Puts the server's answer to a request sent with `session` into the
 * account's list. `change` gives the new list, or `undefined` to leave it
 * as it is. A load still out may have been answered before the change, so
 * it is replaced by a new one.
 *
 * Nothing changes when the account's list no longer follows the session's
 * token: the account signed out, left `signed-in` or moved to another token
 * meanwhile.
 */
const putIntoList = (
  lists: WorkspaceLists,
  session: SignedInSession,
  change: (workspaces: ReadonlyArray<WorkspaceView>) => ReadonlyArray<WorkspaceView> | undefined,
): readonly [PutResult, WorkspaceLists] => {
  const notPut = [{ applied: false, started: [] }, lists] as const;
  const known = lists.byAccount.get(session.accountId);
  if (known === undefined || known.session !== session.token) {
    return notPut;
  }
  const workspaces = change(known.workspaces);
  if (workspaces === undefined) {
    return notPut;
  }
  const next = withEntry(lists, session.accountId, { ...known, workspaces });
  if (known.load === undefined) {
    return [{ applied: true, started: [] }, next];
  }
  const [started, reloading] = startLoads(next, [session]);
  return [{ applied: true, started }, reloading];
};

const replaceById = (workspaces: ReadonlyArray<WorkspaceView>, workspace: WorkspaceView) =>
  workspaces.map((candidate) => (candidate.id === workspace.id ? workspace : candidate));

const isIn = (workspaces: ReadonlyArray<WorkspaceView>, workspace: WorkspaceView) =>
  workspaces.some((candidate) => candidate.id === workspace.id);

/**
 * Puts a workspace the server just created into the list: at the end, as
 * the list is oldest first, or in place if a load already brought it.
 */
export const addCreatedWorkspace = (
  lists: WorkspaceLists,
  session: SignedInSession,
  workspace: WorkspaceView,
) =>
  putIntoList(lists, session, (workspaces) =>
    isIn(workspaces, workspace) ? replaceById(workspaces, workspace) : [...workspaces, workspace],
  );

/**
 * Puts a workspace the server just renamed into the list, in place of the
 * one with its id. If the list no longer has it, nothing changes: a newer
 * load dropped it, for example because the person was removed from it
 * meanwhile, and the rename's answer must not bring it back.
 */
export const replaceRenamedWorkspace = (
  lists: WorkspaceLists,
  session: SignedInSession,
  workspace: WorkspaceView,
) =>
  putIntoList(lists, session, (workspaces) =>
    isIn(workspaces, workspace) ? replaceById(workspaces, workspace) : undefined,
  );

/** Snapshot returned when {@link previewWorkspaceRename} applies an optimistic rename. */
export interface OptimisticWorkspaceRename {
  readonly beforeName: string;
  readonly droppedLoad: boolean;
}

/**
 * Optimistically renames `workspaceId` to `name` in memory before the server
 * answers, dropping any earlier in-flight list load so a stale `GET /workspaces`
 * cannot overwrite the new name. Skips when the session is no longer current,
 * the workspace is not listed, the person is not its owner, or the name already
 * matches.
 */
export const previewWorkspaceRename = (
  lists: WorkspaceLists,
  session: SignedInSession,
  workspaceId: string,
  name: string,
): readonly [OptimisticWorkspaceRename | undefined, WorkspaceLists] => {
  const known = lists.byAccount.get(session.accountId);
  if (known === undefined || known.session !== session.token) {
    return [undefined, lists];
  }
  const target = known.workspaces.find((workspace) => workspace.id === workspaceId);
  if (target === undefined || !canRenameWorkspace(target.role) || target.name === name) {
    return [undefined, lists];
  }
  const next = withEntry(lists, session.accountId, {
    ...known,
    workspaces: known.workspaces.map((workspace) =>
      workspace.id === workspaceId ? { ...workspace, name } : workspace,
    ),
    load: undefined,
  });
  return [{ beforeName: target.name, droppedLoad: known.load !== undefined }, next];
};

/**
 * Reverts ONLY the `name` field of `workspaceId` from `optimisticName` back to
 * `beforeName` if the session still matches and nothing newer changed the name,
 * preserving concurrent changes to other fields (icon, link previews, retention).
 * Restarts a dropped list load if no newer load is in flight and the session
 * was not refused.
 */
export const revertWorkspaceRenameIfUnchanged = (
  lists: WorkspaceLists,
  session: SignedInSession,
  workspaceId: string,
  optimisticName: string,
  beforeName: string,
  restartIfDropped: boolean,
): readonly [ReadonlyArray<StartedLoad>, WorkspaceLists] => {
  const known = lists.byAccount.get(session.accountId);
  if (known === undefined || known.session !== session.token) {
    return [[], lists];
  }
  const current = known.workspaces.find((workspace) => workspace.id === workspaceId);
  const next =
    current !== undefined && current.name === optimisticName
      ? withEntry(lists, session.accountId, {
          ...known,
          workspaces: known.workspaces.map((workspace) =>
            workspace.id === workspaceId ? { ...workspace, name: beforeName } : workspace,
          ),
        })
      : lists;
  const updated = next.byAccount.get(session.accountId);
  if (
    restartIfDropped &&
    updated !== undefined &&
    updated.load === undefined &&
    updated.refusedToken !== session.token
  ) {
    return startLoads(next, [session]);
  }
  return [[], next];
};

/**
 * Takes a workspace out of the account's list at once, because the server
 * said the person left it or is no longer in it. The caller loads the list
 * again too. The caller has checked that the session's token is still the
 * one the account holds (`isCurrentSession`). Nothing changes when the
 * list follows another token: the load that followed that change covers
 * it. A list that follows no token, while the account's token is checked
 * again, is changed: the refusal came through that same token.
 */
export const removeWorkspace = (
  lists: WorkspaceLists,
  session: SignedInSession,
  workspaceId: string,
): WorkspaceLists => {
  const known = lists.byAccount.get(session.accountId);
  if (known === undefined || (known.session !== undefined && known.session !== session.token)) {
    return lists;
  }
  return withEntry(lists, session.accountId, {
    ...known,
    workspaces: known.workspaces.filter((workspace) => workspace.id !== workspaceId),
  });
};

/**
 * The status the window sees. A list whose account is not `signed-in` now
 * is `unconfirmed`, whatever its last load said, so the window offers
 * "Try again" in place of "Create a workspace". A list that never loaded
 * stays `loading` while its account is checked at start-up.
 */
const viewStatus = (list: AccountList): WorkspaceListStatus =>
  list.session === undefined && list.status !== "loading" ? "unconfirmed" : list.status;

/** The lists as the window sees them: no tokens, no load numbers. */
export const listsForView = (lists: WorkspaceLists): ReadonlyArray<AccountWorkspaces> =>
  [...lists.byAccount].map(([accountId, list]) => ({
    accountId,
    status: viewStatus(list),
    workspaces: list.workspaces,
  }));

/** Whether the pair names a workspace in the lists. */
export const isListed = (lists: ReadonlyArray<AccountWorkspaces>, selection: WorkspaceSelection) =>
  lists.some(
    (list) =>
      list.accountId === selection.accountId &&
      list.workspaces.some((workspace) => workspace.id === selection.workspaceId),
  );

/**
 * The active account id of a `WorkspacesView`: uses `activeAccountId` when
 * set, falling back to `selected?.accountId ?? accounts[0]?.accountId ?? null`
 * for fixtures that omit the optional field.
 */
export const activeAccountIdOf = (
  view: Pick<WorkspacesView, "activeAccountId" | "selected" | "accounts">,
): string | null =>
  view.activeAccountId !== undefined
    ? view.activeAccountId
    : (view.selected?.accountId ?? view.accounts[0]?.accountId ?? null);

/**
 * The active account among `lists` (all non-signed-out accounts in order):
 * `rememberedAccountId` when it is still present, else the first available
 * non-signed-out account, or `null` when none exists.
 */
export const activeAccountOf = (
  lists: ReadonlyArray<AccountWorkspaces>,
  rememberedAccountId: string | null,
): string | null => {
  if (
    rememberedAccountId !== null &&
    lists.some((list) => list.accountId === rememberedAccountId)
  ) {
    return rememberedAccountId;
  }
  return lists[0]?.accountId ?? null;
};

/**
 * Strict account-scoped workspace lists for the window: only the active
 * account's entry (at most one), never flattening multiple accounts together.
 */
export const activeListsForView = (
  lists: ReadonlyArray<AccountWorkspaces>,
  activeAccountId: string | null,
): ReadonlyArray<AccountWorkspaces> =>
  activeAccountId === null ? [] : lists.filter((list) => list.accountId === activeAccountId);

/**
 * The workspace on screen, computed from `lists` and the remembered active
 * account / per-account workspace map; never stored and never crosses into
 * another account's workspaces:
 *
 * - within the active account, its remembered workspace when listed;
 * - `null` while that account's list is still `loading` and has a remembered
 *   workspace, so start-up or switching does not flash another workspace first;
 * - otherwise the active account's first workspace, or `null` when it has none.
 */
export const selectedWorkspace = (
  lists: ReadonlyArray<AccountWorkspaces>,
  remembered: RememberedSelection,
): WorkspaceSelection | null => {
  const activeId = activeAccountOf(lists, remembered.activeAccountId);
  if (activeId === null) {
    return null;
  }
  const activeList = lists.find((candidate) => candidate.accountId === activeId);
  if (activeList === undefined) {
    return null;
  }
  const rememberedWorkspaceId = Object.hasOwn(remembered.workspaceByAccount, activeId)
    ? remembered.workspaceByAccount[activeId]
    : undefined;
  if (rememberedWorkspaceId !== undefined) {
    if (activeList.workspaces.some((workspace) => workspace.id === rememberedWorkspaceId)) {
      return { accountId: activeId, workspaceId: rememberedWorkspaceId };
    }
    if (activeList.status === "loading") {
      return null;
    }
  }
  const first = activeList.workspaces[0];
  return first === undefined ? null : { accountId: activeId, workspaceId: first.id };
};

/**
 * Main-process membership status for a specific `(accountId, workspaceId)` pair,
 * independent of which account is currently selected in the window.
 *
 * - `"confirmed"`: the account is signed in (or cached) and the workspace is listed.
 * - `"revoked"`: the account signed out/was removed, OR a server load completed
 *   this run without the workspace.
 * - `"unknown"`: the account's workspace list has not yet finished a server load
 *   (e.g., offline, checking, or still loading) so membership cannot be ruled out.
 */
export type WorkspaceMembershipStatus = "confirmed" | "unknown" | "revoked";

export const membershipStatusOf = (
  lists: WorkspaceLists,
  accountId: string,
  workspaceId: string,
): WorkspaceMembershipStatus => {
  const entry = lists.byAccount.get(accountId);
  if (entry === undefined) {
    return "revoked";
  }
  // A 401-refused token cannot authorize a workspace until re-verified.
  if (
    entry.refusedToken !== undefined &&
    (entry.session === undefined || entry.refusedToken === entry.session)
  ) {
    return "unknown";
  }
  if (entry.workspaces.some((workspace) => workspace.id === workspaceId)) {
    return "confirmed";
  }
  // Once a server load succeeded this run, absent workspaces stay revoked even across network blips.
  if (entry.everLoaded) {
    return "revoked";
  }
  return "unknown";
};
