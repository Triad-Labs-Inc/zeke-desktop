import type { StudioDocumentPatchRequest } from "@zeke/shared/studioDocumentContracts";
import type { StudioSlidesDeck } from "@zeke/shared/studioSlides";
import {
  applyStudioSlidesCommand,
  applyStudioSlidesCommands,
  type StudioSlidesCommand,
} from "@zeke/shared/studioSlidesCommands";
import type { StudioDocumentIpcAnswer, StudioDocumentPatchResult } from "../../studioIpc.ts";
import type {
  SlidesApplyOptions,
  SlidesSession,
  SlidesSessionProblem,
  SlidesSessionSnapshot,
} from "./slidesSession.ts";

/**
 * The Studio implementation of the slides session. Edits show at once and
 * are saved on their own, one save at a time, each carrying the version it was
 * made on. An agent's newer version is taken as it arrives when nothing is
 * unsaved; otherwise the person chooses to reload or reapply, so their change
 * is never silently replaced. Undo history is cleared whenever another writer
 * changes the deck, so undo never removes an agent's edit.
 */

export const studioSlidesUndoLimit = 100;
const mergeWindowMs = 1_500;

export interface StudioSlidesVersion {
  readonly deck: StudioSlidesDeck;
  readonly versionId: string;
  readonly versionNumber: number;
}

export type StudioSlidesSaveAnswer =
  | { readonly ok: true; readonly versionId: string; readonly versionNumber: number }
  | {
      readonly ok: false;
      readonly conflict: boolean;
      readonly message: string;
      readonly latestVersionNumber?: number;
    };

export type StudioSlidesSave = (
  deck: StudioSlidesDeck,
  base: { readonly versionId: string | null; readonly versionNumber: number | null },
) => Promise<StudioSlidesSaveAnswer>;

export interface StudioSlidesSessionOptions {
  readonly deck: StudioSlidesDeck;
  readonly versionId: string | null;
  readonly versionNumber: number | null;
  readonly canEdit: boolean;
  readonly save: StudioSlidesSave;
  /** Asks the host to load the latest saved version and pass it to `receiveVersion`. */
  readonly requestLatest: () => void;
  readonly saveDelayMs?: number;
}

export interface StudioSlidesSession extends SlidesSession {
  /** The host saw a saved version of this deck, ours or someone else's. */
  readonly receiveVersion: (version: StudioSlidesVersion) => void;
}

/** Saves a deck through Studio's versioned document patch. */
export const makeStudioSlidesSave =
  (
    fileId: string,
    patchDocument: (
      request: StudioDocumentPatchRequest,
    ) => Promise<StudioDocumentIpcAnswer<StudioDocumentPatchResult>>,
  ): StudioSlidesSave =>
  async (deck, base) => {
    const answer = await patchDocument({
      fileId,
      ...(base.versionId !== null ? { expectedBaseVersionId: base.versionId } : {}),
      ...(base.versionNumber !== null ? { expectedBaseVersionNumber: base.versionNumber } : {}),
      ops: [{ op: "replace_body", body: { deck } }],
    });
    if (answer.ok) {
      return {
        ok: true,
        versionId: answer.data.version.versionId,
        versionNumber: answer.data.version.versionNumber,
      };
    }
    return {
      ok: false,
      conflict: answer.error === "version_conflict",
      message: answer.message,
      ...(answer.error === "version_conflict" && answer.latestVersion !== undefined
        ? { latestVersionNumber: answer.latestVersion.versionNumber }
        : {}),
    };
  };

/** One unsaved change: commands to replay, or an undo or redo that restored a deck. */
type PendingEdit =
  | { readonly kind: "commands"; readonly commands: ReadonlyArray<StudioSlidesCommand> }
  | { readonly kind: "restore" };

interface HistoryEntry {
  readonly before: StudioSlidesDeck;
  after: StudioSlidesDeck;
  readonly mergeKey: string | undefined;
  at: number;
}

export const createStudioSlidesSession = (
  options: StudioSlidesSessionOptions,
): StudioSlidesSession => {
  const saveDelayMs = options.saveDelayMs ?? 400;
  const listeners = new Set<() => void>();
  const ownVersionIds = new Set<string>();

  let base: {
    deck: StudioSlidesDeck;
    versionId: string | null;
    versionNumber: number | null;
  } = { deck: options.deck, versionId: options.versionId, versionNumber: options.versionNumber };
  let deck = options.deck;
  let pending: Array<PendingEdit> = [];
  let undoStack: Array<HistoryEntry> = [];
  let redoStack: Array<HistoryEntry> = [];
  let saving = false;
  let problem: SlidesSessionProblem | null = null;
  let latest: StudioSlidesVersion | null = null;
  let awaitingLatest: "reload" | "reapply" | null = null;
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let savedWaiters: Array<(saved: boolean) => void> = [];
  // The host may show our own new version before the save call returns; a
  // version that arrives mid-save is judged once the save has settled.
  let arrivedDuringSave: StudioSlidesVersion | null = null;
  let sentCount = 0;
  let sentDeck = options.deck;

  let snapshot: SlidesSessionSnapshot = buildSnapshot();

  function buildSnapshot(): SlidesSessionSnapshot {
    const blocked = problem?.kind === "conflict";
    return {
      deck,
      canEdit: options.canEdit,
      canUndo: options.canEdit && !blocked && undoStack.length > 0,
      canRedo: options.canEdit && !blocked && redoStack.length > 0,
      saving,
      problem,
    };
  }

  const isSettled = (): boolean => pending.length === 0 && !saving;

  const changed = () => {
    snapshot = buildSnapshot();
    for (const listener of listeners) {
      listener();
    }
    if (isSettled() || problem !== null) {
      const saved = problem === null;
      const waiters = savedWaiters;
      savedWaiters = [];
      for (const resolve of waiters) {
        resolve(saved);
      }
    }
  };

  const cancelSave = () => {
    if (saveTimer !== null) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
  };

  const scheduleSave = (delayMs = saveDelayMs) => {
    if (!options.canEdit || problem?.kind === "conflict") {
      return;
    }
    cancelSave();
    saveTimer = setTimeout(() => {
      saveTimer = null;
      void saveNow();
    }, delayMs);
  };

  const conflictProblem = (latestVersionNumber: number | undefined, message: string) => {
    const canReapply = pending.every((edit) => edit.kind === "commands");
    problem = {
      kind: "conflict",
      message,
      latestVersionNumber,
      canReapply,
      dismissed: false,
    };
  };

  const saveNow = async (): Promise<void> => {
    if (saving || pending.length === 0 || problem?.kind === "conflict") {
      return;
    }
    saving = true;
    sentCount = pending.length;
    sentDeck = deck;
    changed();
    const answer = await options.save(sentDeck, {
      versionId: base.versionId,
      versionNumber: base.versionNumber,
    });
    saving = false;
    const arrived = arrivedDuringSave;
    arrivedDuringSave = null;
    settleSave(answer);
    if (arrived !== null) {
      session.receiveVersion(arrived);
    }
  };

  const settleSave = (answer: StudioSlidesSaveAnswer) => {
    if (answer.ok) {
      ownVersionIds.add(answer.versionId);
      base = { deck: sentDeck, versionId: answer.versionId, versionNumber: answer.versionNumber };
      pending = pending.slice(sentCount);
      if (problem?.kind === "error") {
        problem = null;
      }
      changed();
      if (pending.length > 0) {
        scheduleSave(0);
      }
      return;
    }
    if (answer.conflict) {
      conflictProblem(answer.latestVersionNumber, answer.message);
      changed();
      options.requestLatest();
      return;
    }
    problem = {
      kind: "error",
      message: answer.message,
      latestVersionNumber: undefined,
      canReapply: false,
      dismissed: false,
    };
    changed();
  };

  const adopt = (version: StudioSlidesVersion) => {
    base = {
      deck: version.deck,
      versionId: version.versionId,
      versionNumber: version.versionNumber,
    };
    deck = version.deck;
    pending = [];
    undoStack = [];
    redoStack = [];
    latest = null;
    problem = null;
  };

  const reapplyOnto = (version: StudioSlidesVersion) => {
    const replayed: Array<StudioSlidesCommand> = [];
    let next = version.deck;
    for (const edit of pending) {
      if (edit.kind !== "commands") {
        continue;
      }
      for (const command of edit.commands) {
        // A command whose target the other writer removed is skipped; the rest still apply.
        const result = applyStudioSlidesCommand(next, command);
        if (result.ok) {
          next = result.deck;
          replayed.push(command);
        }
      }
    }
    adopt(version);
    deck = next;
    pending = replayed.length > 0 ? [{ kind: "commands", commands: replayed }] : [];
    scheduleSave(0);
  };

  const session: StudioSlidesSession = {
    getSnapshot: () => snapshot,

    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    apply: (commands: ReadonlyArray<StudioSlidesCommand>, applyOptions?: SlidesApplyOptions) => {
      if (!options.canEdit) {
        return "This deck is read-only.";
      }
      const result = applyStudioSlidesCommands(deck, commands);
      if (!result.ok) {
        return result.message;
      }
      if (result.deck === deck) {
        return null;
      }
      const now = Date.now();
      const top = undoStack.at(-1);
      if (
        applyOptions?.mergeKey !== undefined &&
        top !== undefined &&
        top.mergeKey === applyOptions.mergeKey &&
        now - top.at < mergeWindowMs
      ) {
        top.after = result.deck;
        top.at = now;
      } else {
        undoStack = [
          ...undoStack,
          { before: deck, after: result.deck, mergeKey: applyOptions?.mergeKey, at: now },
        ].slice(-studioSlidesUndoLimit);
      }
      redoStack = [];
      deck = result.deck;
      pending.push({ kind: "commands", commands });
      changed();
      scheduleSave();
      return null;
    },

    undo: () => {
      const entry = undoStack.at(-1);
      if (entry === undefined || !snapshot.canUndo) {
        return;
      }
      undoStack = undoStack.slice(0, -1);
      redoStack = [...redoStack, entry];
      deck = entry.before;
      pending.push({ kind: "restore" });
      changed();
      scheduleSave();
    },

    redo: () => {
      const entry = redoStack.at(-1);
      if (entry === undefined || !snapshot.canRedo) {
        return;
      }
      redoStack = redoStack.slice(0, -1);
      undoStack = [...undoStack, { ...entry, mergeKey: undefined }];
      deck = entry.after;
      pending.push({ kind: "restore" });
      changed();
      scheduleSave();
    },

    reloadLatest: () => {
      cancelSave();
      if (latest !== null) {
        adopt(latest);
        changed();
        return;
      }
      awaitingLatest = "reload";
      options.requestLatest();
    },

    reapplyEdits: () => {
      if (problem?.kind !== "conflict" || !problem.canReapply) {
        return;
      }
      if (latest !== null) {
        reapplyOnto(latest);
        changed();
        return;
      }
      awaitingLatest = "reapply";
      options.requestLatest();
    },

    dismissProblem: () => {
      if (problem === null) {
        return;
      }
      problem = problem.kind === "error" ? null : { ...problem, dismissed: true };
      changed();
    },

    showProblem: () => {
      if (problem?.dismissed !== true) {
        return;
      }
      problem = { ...problem, dismissed: false };
      changed();
    },

    whenSaved: () => {
      if (pending.length > 0 && !saving) {
        cancelSave();
        void saveNow();
      }
      if (isSettled() || problem !== null) {
        return Promise.resolve(problem === null);
      }
      return new Promise((resolve) => {
        savedWaiters.push(resolve);
      });
    },

    receiveVersion: (version) => {
      if (saving) {
        arrivedDuringSave = version;
        return;
      }
      const isNewer = base.versionNumber === null || version.versionNumber > base.versionNumber;
      if (
        ownVersionIds.has(version.versionId) ||
        version.versionId === base.versionId ||
        !isNewer
      ) {
        return;
      }
      if (awaitingLatest !== null) {
        const choice = awaitingLatest;
        awaitingLatest = null;
        if (choice === "reload") {
          adopt(version);
        } else {
          reapplyOnto(version);
        }
        changed();
        return;
      }
      if (isSettled() && problem?.kind !== "conflict") {
        cancelSave();
        adopt(version);
        changed();
        return;
      }
      latest = version;
      if (problem?.kind !== "conflict") {
        cancelSave();
        conflictProblem(version.versionNumber, "This deck changed while you were editing.");
        changed();
      }
    },
  };

  return session;
};
