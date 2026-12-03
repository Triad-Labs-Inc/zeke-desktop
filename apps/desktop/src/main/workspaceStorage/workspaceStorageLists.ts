import type {
  SelectedWorkspaceStorageView,
  WorkspaceStorage,
  WorkspaceStorageStatus,
} from "@zeke/shared";

/**
 * What the app knows about the selected workspace's file storage, for
 * Settings › Messages' "Storage" row. Plain values and pure functions;
 * `WorkspaceStorage` keeps them in one `Ref` and tells the window after
 * every change. The rules are the custom emoji's (`customEmojiLists.ts`):
 *
 * - It follows the selection (`followSelection`), read with the selecting
 *   account's token, only while that account is `signed-in`.
 * - It is read only while the section is on screen (`shown`): nobody
 *   else needs it, and the server answers it only to owners and admins.
 * - Only the latest load counts (`load`): another workspace or token
 *   makes a late answer change nothing.
 * - A failed load keeps what it had and only changes the status.
 */

/** The workspace the storage is for, and the token it is read with. */
export interface StorageTarget {
  readonly accountId: string;
  readonly workspaceId: string;
  /** The account's signed-in token; `undefined` while it is not `signed-in`. */
  readonly token: string | undefined;
}

export interface WorkspaceStorageState {
  readonly target: StorageTarget | undefined;
  readonly status: WorkspaceStorageStatus;
  readonly storage: WorkspaceStorage | null;
  /** Whether Settings › Messages is on screen: the storage is read only then. */
  readonly shown: boolean;
  readonly load: number | undefined;
  /** The number of the last load, to number the next one. */
  readonly lastLoad: number;
}

export const noWorkspaceStorage: WorkspaceStorageState = {
  target: undefined,
  status: "loading",
  storage: null,
  shown: false,
  load: undefined,
  lastLoad: 0,
};

/** A load to run: `workspaceId`'s storage, with `token`. */
export interface StartedStorageLoad {
  readonly workspaceId: string;
  readonly token: string;
  readonly load: number;
}

const isOnScreen = (state: WorkspaceStorageState, accountId: string, workspaceId: string) =>
  state.target !== undefined &&
  state.target.accountId === accountId &&
  state.target.workspaceId === workspaceId;

/** Starts a load for the target, if it has a token and the section is on screen. */
export const startLoad = (
  state: WorkspaceStorageState,
): readonly [StartedStorageLoad | undefined, WorkspaceStorageState] => {
  const { target } = state;
  if (target === undefined || target.token === undefined || !state.shown) {
    return [undefined, state];
  }
  const load = state.lastLoad + 1;
  return [
    { workspaceId: target.workspaceId, token: target.token, load },
    { ...state, load, lastLoad: load },
  ];
};

/**
 * Brings the state in line with the selection: another workspace starts
 * from nothing (the section, still shown, keeps showing); the same one
 * with a new token reads again and keeps what it had meanwhile. Answers
 * the load to start, if any.
 */
export const followSelection = (
  state: WorkspaceStorageState,
  selection: StorageTarget | null,
): readonly [StartedStorageLoad | undefined, WorkspaceStorageState] => {
  const kept = { shown: state.shown, lastLoad: state.lastLoad };
  if (selection === null) {
    return [undefined, { ...noWorkspaceStorage, ...kept }];
  }
  if (!isOnScreen(state, selection.accountId, selection.workspaceId)) {
    return startLoad({
      ...noWorkspaceStorage,
      ...kept,
      target: selection,
      status: selection.token === undefined ? "unreachable" : "loading",
    });
  }
  if (state.target?.token === selection.token) {
    return [undefined, state];
  }
  if (selection.token === undefined) {
    return [undefined, { ...state, target: selection, status: "unreachable", load: undefined }];
  }
  return startLoad({ ...state, target: selection });
};

/** Records the answer to load number `load`, if it is still the latest. */
export const finishLoad = (
  state: WorkspaceStorageState,
  load: number,
  storage: WorkspaceStorage | undefined,
): WorkspaceStorageState => {
  if (state.load !== load) {
    return state;
  }
  return storage === undefined
    ? { ...state, status: "unreachable", load: undefined }
    : { ...state, status: "loaded", storage, load: undefined };
};

/** The workspace's part of the view, or `null` when none is selected. */
export const storageForView = (
  state: WorkspaceStorageState,
): SelectedWorkspaceStorageView | null =>
  state.target === undefined
    ? null
    : {
        accountId: state.target.accountId,
        workspaceId: state.target.workspaceId,
        status: state.status,
        storage: state.storage,
      };
