import {
  type CustomEmoji,
  type CustomEmojiImportFailure,
  type CustomEmojiList,
  type CustomEmojiStatus,
  maxCustomEmoji,
  type SlackEmojiImport,
  type WorkspaceCustomEmojiView,
} from "@zeke/shared";

/**
 * What the app knows about the selected workspace's custom emoji. Plain
 * values and pure functions; `CustomEmoji` keeps them in one `Ref` and
 * tells the window after every change. The rules are the members' (see
 * `memberLists.ts`):
 *
 * - The list follows the selection (`followSelection`), loaded with the
 *   selecting account's token, only while that account is `signed-in`.
 * - Only the latest load counts (`load`, `importLoad`): another workspace
 *   or token makes a late answer change nothing. An action's answer
 *   applies only while the target is still the workspace and token it was
 *   sent with (`isTarget`).
 * - A failed load keeps the list it had and only changes the status.
 * - Every action needs the server and is never queued. Its failure stays
 *   where it was taken (`addFailure`, `removeFailure`, `importFailure`)
 *   until the next try or the window dismisses it.
 */

/** The workspace the list is for, and the token it is loaded with. */
export interface CustomEmojiTarget {
  readonly accountId: string;
  readonly workspaceId: string;
  /** The account's signed-in token; `undefined` while it is not `signed-in`. */
  readonly token: string | undefined;
}

export interface CustomEmojiState {
  readonly target: CustomEmojiTarget | undefined;
  readonly status: CustomEmojiStatus;
  readonly list: CustomEmojiList | null;
  readonly slackImport: SlackEmojiImport | null;
  /** Whether Settings › Emoji is on screen: the import is read only then. */
  readonly settingsShown: boolean;
  readonly load: number | undefined;
  readonly importLoad: number | undefined;
  /** The number of the last load of either kind, to number the next one. */
  readonly lastLoad: number;
  readonly adding: boolean;
  readonly addFailure: string | null;
  readonly removing: ReadonlySet<string>;
  readonly removeFailure: { readonly emojiId: string; readonly sentence: string } | null;
  readonly startingImport: boolean;
  readonly importFailure: CustomEmojiImportFailure | null;
  readonly notice: string | null;
}

export const noCustomEmoji: CustomEmojiState = {
  target: undefined,
  status: "loading",
  list: null,
  slackImport: null,
  settingsShown: false,
  load: undefined,
  importLoad: undefined,
  lastLoad: 0,
  adding: false,
  addFailure: null,
  removing: new Set(),
  removeFailure: null,
  startingImport: false,
  importFailure: null,
  notice: null,
};

/** A load to run: `workspaceId`'s list, or its import (`kind`), with `token`. */
export interface StartedEmojiLoad {
  readonly kind: "list" | "import";
  readonly accountId: string;
  readonly workspaceId: string;
  readonly token: string;
  readonly load: number;
}

/** Whether the state is for this account's workspace, whatever token: the one on screen. */
export const isOnScreen = (state: CustomEmojiState, accountId: string, workspaceId: string) =>
  state.target !== undefined &&
  state.target.accountId === accountId &&
  state.target.workspaceId === workspaceId;

/** Whether the state is still `workspaceId`'s, loaded with `token`: an answer applies only then. */
export const isTarget = (state: CustomEmojiState, workspaceId: string, token: string) =>
  state.target !== undefined &&
  state.target.workspaceId === workspaceId &&
  state.target.token === token;

/**
 * Starts a load of `kind` for the target, if it has a token. The import is
 * read only while Settings › Emoji is on screen.
 */
export const startLoad = (
  state: CustomEmojiState,
  kind: "list" | "import",
): readonly [StartedEmojiLoad | undefined, CustomEmojiState] => {
  const { target } = state;
  if (target === undefined || target.token === undefined) {
    return [undefined, state];
  }
  if (kind === "import" && !state.settingsShown) {
    return [undefined, state];
  }
  const load = state.lastLoad + 1;
  return [
    {
      kind,
      accountId: target.accountId,
      workspaceId: target.workspaceId,
      token: target.token,
      load,
    },
    kind === "list"
      ? { ...state, load, lastLoad: load }
      : { ...state, importLoad: load, lastLoad: load },
  ];
};

/**
 * Brings the state in line with the selection: another workspace starts
 * from nothing (Settings › Emoji, still shown, keeps showing); the same
 * one with a new token loads again and keeps its list meanwhile. Answers
 * the list's load to start, if any.
 */
export const followSelection = (
  state: CustomEmojiState,
  selection: CustomEmojiTarget | null,
): readonly [StartedEmojiLoad | undefined, CustomEmojiState] => {
  if (selection === null) {
    return [
      undefined,
      { ...noCustomEmoji, settingsShown: state.settingsShown, lastLoad: state.lastLoad },
    ];
  }
  if (!isOnScreen(state, selection.accountId, selection.workspaceId)) {
    return startLoad(
      {
        ...noCustomEmoji,
        target: selection,
        status: selection.token === undefined ? "unreachable" : "loading",
        settingsShown: state.settingsShown,
        lastLoad: state.lastLoad,
      },
      "list",
    );
  }
  if (state.target?.token === selection.token) {
    return [undefined, state];
  }
  if (selection.token === undefined) {
    return [
      undefined,
      {
        ...state,
        target: selection,
        status: "unreachable",
        load: undefined,
        importLoad: undefined,
      },
    ];
  }
  return startLoad({ ...state, target: selection }, "list");
};

/** Records the list's answer to load number `load`, if it is still the latest. */
export const finishListLoad = (
  state: CustomEmojiState,
  load: number,
  list: CustomEmojiList | undefined,
): CustomEmojiState => {
  if (state.load !== load) {
    return state;
  }
  return list === undefined
    ? { ...state, status: "unreachable", load: undefined }
    : { ...state, status: "loaded", list, load: undefined };
};

/** Records the import's answer to load number `load`, if it is still the latest. */
export const finishImportLoad = (
  state: CustomEmojiState,
  load: number,
  slackImport: SlackEmojiImport | undefined,
): CustomEmojiState => {
  if (state.importLoad !== load) {
    return state;
  }
  return slackImport === undefined
    ? { ...state, importLoad: undefined }
    : { ...state, slackImport, importLoad: undefined };
};

/** Whether an import from Slack runs, as the state last read it. */
export const isImportRunning = (state: CustomEmojiState) =>
  state.slackImport?.run?.state === "running";

/** The list with `emoji` added first (newest first), as the add's answer says. */
export const withEmojiAdded = (state: CustomEmojiState, emoji: CustomEmoji): CustomEmojiState =>
  state.list === null
    ? state
    : {
        ...state,
        list: {
          ...state.list,
          emoji: [emoji, ...state.list.emoji.filter((candidate) => candidate.id !== emoji.id)],
        },
      };

/** The list without the emoji `emojiId`. */
export const withEmojiRemoved = (state: CustomEmojiState, emojiId: string): CustomEmojiState =>
  state.list === null
    ? state
    : {
        ...state,
        list: {
          ...state.list,
          emoji: state.list.emoji.filter((candidate) => candidate.id !== emojiId),
        },
      };

/** Whether the emoji `emojiId` is one of the workspace on screen's, through `accountId`. */
export const holdsEmoji = (
  state: CustomEmojiState,
  accountId: string,
  workspaceId: string,
  emojiId: string,
) =>
  isOnScreen(state, accountId, workspaceId) &&
  state.list !== null &&
  state.list.emoji.some((emoji) => emoji.id === emojiId);

/** The workspace's part of the view, or `null` when none is selected. */
export const customEmojiForView = (state: CustomEmojiState): WorkspaceCustomEmojiView | null => {
  const { target } = state;
  if (target === undefined) {
    return null;
  }
  return {
    accountId: target.accountId,
    workspaceId: target.workspaceId,
    status: state.status,
    emoji: state.list?.emoji ?? [],
    limit: state.list?.limit ?? maxCustomEmoji,
    canAdd: state.list?.canAdd ?? false,
    canImport: state.list?.canImport ?? false,
    slackImport: state.slackImport,
    adding: state.adding,
    addFailure: state.addFailure,
    removing: [...state.removing],
    removeFailure: state.removeFailure,
    startingImport: state.startingImport,
    importFailure: state.importFailure,
  };
};
