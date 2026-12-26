import type { StudioScope } from "@zeke/shared";
import type { StudioDocumentPatchRequest } from "@zeke/shared/studioDocumentContracts";
import type { StudioDocumentIpcAnswer, StudioDocumentPatchResult } from "../../studioIpc.ts";

/**
 * Studio editors save what they hold before the app moves to another
 * workspace: Main saves only into the active workspace's library, so a
 * save sent after the move is refused and the edit would be lost.
 */
const savers = new Map<() => Promise<unknown>, string>();
/** The last saves of editors that have closed, until each has answered; and whose file each is. */
const closingSaves = new Map<Promise<unknown>, string>();

/** Held saves on their way, by doc (`flushPendingDocSavesForScope`); each answers `false` once one was lost. */
const replaying = new Map<string, Promise<boolean>>();

const saveEveryStudioEditor = () =>
  Promise.allSettled([
    ...closingSaves.keys(),
    ...replaying.values(),
    ...[...savers.keys()].map((save) => save()),
  ]);
let stopSavingOnClose: (() => void) | null = null;

/** Main asks for the same before the window closes or the app quits, while there is anything to wait for. */
const followWhatIsLeft = () => {
  if (savers.size + closingSaves.size + replaying.size > 0) {
    stopSavingOnClose ??= window.zeke.onSaveStudioEdits(saveEveryStudioEditor);
  } else {
    stopSavingOnClose?.();
    stopSavingOnClose = null;
  }
};

/**
 * Runs `save`, which saves the file `fileId`, before every workspace switch,
 * before that file is downloaded and before the window closes, until the
 * answer is called.
 */
export const saveBeforeWorkspaceSwitch = (
  fileId: string,
  save: () => Promise<unknown>,
): (() => void) => {
  savers.set(save, fileId);
  followWhatIsLeft();
  return () => {
    savers.delete(save);
    followWhatIsLeft();
  };
};

/** Has the same wait for `saved`, the last save of `fileId`'s editor as it closes. */
export const waitForClosingSave = (fileId: string, saved: Promise<unknown>): void => {
  closingSaves.set(saved, fileId);
  followWhatIsLeft();
  const done = () => {
    if (closingSaves.delete(saved)) followWhatIsLeft();
  };
  void saved.then(done, done);
};

/**
 * Runs `action` once every open Studio editor has saved, or failed to. Every
 * call that can change the active workspace (switching, signing out, making
 * or joining a workspace) goes through it.
 */
export const afterStudioSaves = async <T>(action: () => Promise<T>): Promise<T> => {
  await saveEveryStudioEditor();
  return action();
};

/** Selects a workspace once every open Studio editor has saved, or failed to. */
export const selectWorkspaceAfterStudioSaves = (accountId: string, workspaceId: string) =>
  afterStudioSaves(() => window.zeke.selectWorkspace(accountId, workspaceId));

/**
 * Signs out once every open Studio editor has saved. A save refused while
 * the account signs out is dropped, and its held edits only once the sign
 * out succeeded: a failed one keeps them.
 */
export const signOutAfterStudioSaves = (accountId: string) =>
  afterStudioSaves(async () => {
    signedOutAccounts.add(accountId);
    try {
      const answer = await window.zeke.signOut(accountId);
      clearPendingDocSavesForAccount(accountId);
      return answer;
    } catch (error: unknown) {
      signedOutAccounts.delete(accountId);
      throw error;
    }
  });

/**
 * A doc save Main refused because the active workspace moved before it
 * arrived (a switch Main started, or an edit typed after the flush above).
 * It is held here, in memory only, and sent again when its workspace is
 * active again; it never goes to another workspace.
 */
interface PendingDocSave {
  readonly scope: StudioScope;
  readonly request: StudioDocumentPatchRequest;
  /** What is to follow `request`, each on the version the one before it made. */
  readonly later: ReadonlyArray<StudioDocumentPatchRequest["ops"]>;
}

type PatchDocument = (
  request: StudioDocumentPatchRequest,
  docScope?: StudioScope,
) => Promise<StudioDocumentIpcAnswer<StudioDocumentPatchResult>>;

const scopeKeyOf = (scope: StudioScope) => JSON.stringify([scope.accountId, scope.workspaceId]);
const pendingKeyOf = (scope: StudioScope, fileId: string) =>
  JSON.stringify([scope.accountId, scope.workspaceId, fileId]);

const pendingDocSaves = new Map<string, PendingDocSave>();
/** Docs whose workspace became active again while their held save was on its way. */
const replayAgain = new Set<string>();
// Accounts signing out: a save refused while their doc closes is dropped,
// not held. One is open again when a workspace of it is active again.
const signedOutAccounts = new Set<string>();

const mergesIntoDoc = ({ ops }: StudioDocumentPatchRequest) =>
  ops.some(({ op }) => op === "merge_body");

/**
 * Holds `request` until `scope` is active again; a later one for the same
 * file replaces it, unless both are a doc's edits: the first may be of an
 * editor that closed before the second's opened, which never saw them, so
 * Main is sent both and merges them. It is never sent from here: an editor
 * that is still open retries in its own save chain, so its base version moves
 * with the save.
 */
export const stashPendingDocSave = (
  scope: StudioScope,
  request: StudioDocumentPatchRequest,
  later: PendingDocSave["later"] = [],
) => {
  if (signedOutAccounts.has(scope.accountId)) {
    return;
  }
  const key = pendingKeyOf(scope, request.fileId);
  const held = pendingDocSaves.get(key)?.request;
  const both =
    held !== undefined && mergesIntoDoc(held) && mergesIntoDoc(request)
      ? { ...request, ops: [...held.ops, ...request.ops] }
      : request;
  pendingDocSaves.set(key, { scope, request: both, later });
};

/** Answers whether failing with `error` means the held save may still succeed once its workspace is active. */
export const isTransientPendingDocSaveError = (error: string) =>
  error === "scope_mismatch" || error === "not_signed_in";

/**
 * Sends a deck's or a sheet's save to `docScope`, the workspace it was
 * opened in, or nowhere. One the app left that workspace before is held
 * like a doc's; `joinHeld` puts it after one already held, for a save that
 * holds only what changed.
 */
export const patchInOpeningScope = async (
  request: StudioDocumentPatchRequest,
  docScope: StudioScope | undefined,
  patchDocument: PatchDocument,
  joinHeld = false,
): ReturnType<PatchDocument> => {
  const answer = await patchDocument(request, docScope);
  if (docScope !== undefined && !answer.ok && isTransientPendingDocSaveError(answer.error)) {
    const held = joinHeld
      ? pendingDocSaves.get(pendingKeyOf(docScope, request.fileId))?.request
      : undefined;
    if (held === undefined) {
      stashPendingDocSave(docScope, request);
    } else {
      // Both build on the older of their versions, so neither goes over a change it never saw.
      const older = [held, request].toSorted(
        (a, b) => (a.expectedBaseVersionNumber ?? 0) - (b.expectedBaseVersionNumber ?? 0),
      )[0];
      stashPendingDocSave(docScope, { ...older!, ops: [...held.ops, ...request.ops] });
    }
  } else if (docScope !== undefined && answer.ok && !joinHeld) {
    dropPendingDocSave(docScope, request.fileId);
  }
  return answer;
};

/**
 * Sends the save held under `key`, and what is to follow it, until one cannot
 * be saved now. Answers `false` when one can never be saved, so its edit is lost.
 */
const replay = async (
  key: string,
  patchDocument: PatchDocument,
  onLost: (fileId: string) => void,
): Promise<boolean> => {
  let pending = pendingDocSaves.get(key);
  while (pending !== undefined) {
    const { scope, request, later } = pending;
    const answer = await patchDocument(request, scope);
    // A newer edit took its place meanwhile, or it was dropped: this one no longer matters.
    if (pendingDocSaves.get(key) !== pending) return true;
    if (!answer.ok && isTransientPendingDocSaveError(answer.error)) return true;
    pendingDocSaves.delete(key);
    if (!answer.ok) {
      console.error("A held Studio doc edit could not be saved", answer.message);
      onLost(request.fileId);
      return false;
    }
    const [ops, ...rest] = later;
    if (ops === undefined) return true;
    const expectedBaseVersionNumber = answer.data.version.versionNumber;
    pending = {
      scope,
      request: { fileId: request.fileId, expectedBaseVersionNumber, ops },
      later: rest,
    };
    pendingDocSaves.set(key, pending);
  }
  return true;
};

/** Sends every save held for `scope`, now the active workspace; `onLost` hears of one that can never be saved. */
export const flushPendingDocSavesForScope = (
  scope: StudioScope,
  patchDocument: PatchDocument,
  onLost: (fileId: string) => void = () => undefined,
): Promise<void> => {
  signedOutAccounts.delete(scope.accountId);
  const scopeKey = scopeKeyOf(scope);
  const sends: Array<Promise<boolean>> = [];
  for (const [key, held] of pendingDocSaves) {
    if (scopeKeyOf(held.scope) !== scopeKey) continue;
    if (replaying.has(key)) {
      // What is on its way may be refused still, for the workspace that was active in between.
      replayAgain.add(key);
      continue;
    }
    const send = (async () => {
      let keptAll = true;
      do {
        replayAgain.delete(key);
        try {
          if (!(await replay(key, patchDocument, onLost))) keptAll = false;
        } catch (error: unknown) {
          console.error("A held Studio doc edit could not be saved", error);
        }
      } while (replayAgain.has(key));
      replaying.delete(key);
      followWhatIsLeft();
      return keptAll;
    })();
    replaying.set(key, send);
    followWhatIsLeft();
    sends.push(send);
  }
  return Promise.all(sends).then(() => undefined);
};

/** The held save of `fileId` in `scope` on its way, if any, so a preview reads after it. */
export const pendingDocSaveInFlight = (
  scope: StudioScope,
  fileId: string,
): Promise<unknown> | undefined => replaying.get(pendingKeyOf(scope, fileId));

/**
 * Saves every edit of `fileId` this window holds: in its open editor, on its
 * way from one that closed, now or while this waits, or held for `scope`.
 * Answers whether the library's file has them all, whatever other files do.
 */
export const saveStudioFile = async (scope: StudioScope, fileId: string): Promise<boolean> => {
  const of = <Key>(saves: ReadonlyMap<Key, string>) =>
    [...saves].filter(([, savedId]) => savedId === fileId).map(([key]) => key);
  const heldKey = pendingKeyOf(scope, fileId);
  const onTheirWay = (): ReadonlyArray<Promise<unknown>> => {
    const heldSave = replaying.get(heldKey);
    return heldSave === undefined ? of(closingSaves) : [...of(closingSaves), heldSave];
  };
  const waited = new Set<Promise<unknown>>();
  let isSaved = true;
  let next = [...onTheirWay(), ...of(savers).map((save) => save())];
  while (next.length > 0) {
    for (const save of next) waited.add(save);
    const answers = await Promise.allSettled(next);
    isSaved &&= answers.every((answer) => answer.status === "fulfilled" && answer.value !== false);
    next = onTheirWay().filter((save) => !waited.has(save));
  }
  return isSaved && !pendingDocSaves.has(heldKey);
};

/** Drops every save held for `accountId`, so a signed-out account keeps nothing. */
export const clearPendingDocSavesForAccount = (accountId: string) => {
  signedOutAccounts.add(accountId);
  for (const [key, pending] of pendingDocSaves) {
    if (pending.scope.accountId === accountId) {
      pendingDocSaves.delete(key);
    }
  }
};

/** Whether a save of `fileId` is held for `scope`, to be sent once that is active. */
export const isDocSaveHeld = (scope: StudioScope, fileId: string): boolean =>
  pendingDocSaves.has(pendingKeyOf(scope, fileId));

/**
 * The save held for `fileId` in `scope`, no longer held here: the doc's open
 * editor takes it into its own next one. It may be of an editor that closed,
 * so nothing else has those edits.
 */
export const takePendingDocSave = (
  scope: StudioScope,
  fileId: string,
): StudioDocumentPatchRequest | undefined => {
  const key = pendingKeyOf(scope, fileId);
  const held = pendingDocSaves.get(key)?.request;
  pendingDocSaves.delete(key);
  return held;
};

/** Drops the save held for `fileId` in `scope`, once a newer one of the whole file replaces it. */
export const dropPendingDocSave = (scope: StudioScope, fileId: string) => {
  pendingDocSaves.delete(pendingKeyOf(scope, fileId));
};

/** Drops every save held for a workspace the user left or deleted. */
export const clearPendingDocSavesForWorkspace = (accountId: string, workspaceId: string) => {
  const scopeKey = scopeKeyOf({ accountId, workspaceId });
  for (const [key, pending] of pendingDocSaves) {
    if (scopeKeyOf(pending.scope) === scopeKey) {
      pendingDocSaves.delete(key);
    }
  }
};

/** Test-only: how many saves are held. */
export const pendingDocSaveCountForTests = () => pendingDocSaves.size;

/** Test-only: forgets every held save, closing editor's save and signed-out account. */
export const resetPendingDocSavesForTests = () => {
  pendingDocSaves.clear();
  replaying.clear();
  replayAgain.clear();
  signedOutAccounts.clear();
  closingSaves.clear();
  followWhatIsLeft();
};
