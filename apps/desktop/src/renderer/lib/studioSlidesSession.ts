import {
  type StudioDocumentAssetRef,
  type StudioDocumentPatchRequest,
  studioMaxDocumentAssets,
} from "@zeke/shared/studioDocumentContracts";
import {
  collectReferencedSlideAssetIds,
  studioMaxSlideImageBytes,
  studioSlideImageMimeTypes,
  studioSlideImageRefusals,
  type StudioSlideResolvedAsset,
  type StudioSlidesDeck,
} from "@zeke/shared/studioSlides";
import {
  applyStudioSlidesCommand,
  applyStudioSlidesCommands,
  type StudioSlidesCommand,
} from "@zeke/shared/studioSlidesCommands";
import type {
  StudioAnswer,
  StudioDocumentIpcAnswer,
  StudioDocumentPatchResult,
  StudioImportSlidesImageRequest,
  StudioSlidesImageImport,
} from "../../studioIpc.ts";
import type {
  SlidesApplyOptions,
  SlidesImageAnswer,
  SlidesImageOptions,
  SlidesSession,
  SlidesSessionProblem,
  SlidesSessionSnapshot,
} from "./slidesSession.ts";
import { chooseDeclaredAssets, fitAssetChangesToPatch } from "./studioSlidesAssetChoice.ts";

/**
 * The Studio implementation of the slides session. Edits show at once and
 * are saved on their own, one save at a time, each carrying the version it was
 * made on. An agent's newer version is taken as it arrives when nothing is
 * unsaved; otherwise the person chooses to reload or reapply, so their change
 * is never silently replaced. Undo history is cleared whenever another writer
 * changes the deck, so undo never removes an agent's edit. A picture taken for
 * the deck is copied into the library at once and declared by the next save.
 *
 * Which pictures a save declares: every one the saved deck shows; then, of
 * the ones the document declares or this session has just taken, while there
 * is room, first the ones the undo history may bring back or another writer's
 * latest version declared, then up to `keptUnusedAssets` more, the newest, so
 * a picture cut and pasted back after a reopen still shows; the rest are
 * removed, as many as one patch holds, the oldest first, and the rest by later
 * saves. A deck so never fills its asset limit with pictures nothing uses,
 * and no save is refused for holding too many. The session keeps every picture
 * it has seen declared or taken, so one a save removed is declared again when
 * an undo or a paste shows it, and only then: one whose library file was
 * deleted fails only the saves that show it, which the person can undo or
 * delete.
 */

export const studioSlidesUndoLimit = 100;
/** How many pictures nothing shows or may bring back a save still declares, the newest. */
export const keptUnusedAssets = 16;
/** A version's asset ids once each; a repeated id would be removed twice and fail every save. */
const uniqueIds = (assets: ReadonlyArray<StudioDocumentAssetRef>): ReadonlyArray<string> => [
  ...new Set(assets.map((asset) => asset.assetId)),
];
const slideImageTypes: ReadonlySet<string> = new Set(studioSlideImageMimeTypes);
const mergeWindowMs = 1_500;

/** A picture's bytes as a data URL, in chunks so a large one never overflows the call stack. */
const dataUrlOf = (mimeType: string, bytes: Uint8Array): string => {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  }
  return `data:${mimeType};base64,${btoa(binary)}`;
};

export interface StudioSlidesVersion {
  readonly deck: StudioSlidesDeck;
  /** The pictures this version declares, in the order they were declared. */
  readonly assets: ReadonlyArray<StudioDocumentAssetRef>;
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
  assets: StudioSlidesAssetChanges,
) => Promise<StudioSlidesSaveAnswer>;

/** The pictures a save declares and the declared ones it removes. */
export interface StudioSlidesAssetChanges {
  readonly declare: ReadonlyArray<StudioDocumentAssetRef>;
  readonly remove: ReadonlyArray<string>;
}

/** Copies a picture into the library; Studio's `importStudioSlidesImage`. */
export type StudioSlidesImportImage = (
  request: Pick<StudioImportSlidesImageRequest, "name" | "bytes">,
) => Promise<StudioAnswer<StudioSlidesImageImport>>;

export interface StudioSlidesSessionOptions {
  readonly deck: StudioSlidesDeck;
  /** The pictures the opened version declares. */
  readonly assets: ReadonlyArray<StudioDocumentAssetRef>;
  readonly versionId: string | null;
  readonly versionNumber: number | null;
  readonly canEdit: boolean;
  readonly save: StudioSlidesSave;
  /** Asks the host to load the latest saved version and pass it to `receiveVersion`. */
  readonly requestLatest: () => void;
  readonly importImage: StudioSlidesImportImage;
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
  async (deck, base, assets) => {
    const answer = await patchDocument({
      fileId,
      ...(base.versionId !== null ? { expectedBaseVersionId: base.versionId } : {}),
      ...(base.versionNumber !== null ? { expectedBaseVersionNumber: base.versionNumber } : {}),
      ops: [
        ...assets.remove.map((assetId) => ({ op: "remove_asset" as const, assetId })),
        ...assets.declare.map((asset) => ({ op: "upsert_asset" as const, asset })),
        { op: "replace_body", body: { deck } },
      ],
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
  let notice: SlidesSessionSnapshot["notice"] = null;
  let latest: StudioSlidesVersion | null = null;
  let awaitingLatest: "reload" | "reapply" | null = null;
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let savedWaiters: Array<(saved: boolean) => void> = [];
  // The host may show our own new version before the save call returns; a
  // version that arrives mid-save is judged once the save has settled.
  let arrivedDuringSave: StudioSlidesVersion | null = null;
  let sentCount = 0;
  let sentDeck = options.deck;
  // The previews of pictures this session took, kept while a save may still
  // declare them; a later paste of one loads it from the library instead.
  let addedImages: Readonly<Record<string, StudioSlideResolvedAsset>> = {};
  const keepPreviewsOf = (ids: ReadonlySet<string>) => {
    if (Object.keys(addedImages).every((id) => ids.has(id))) return;
    addedImages = Object.fromEntries(Object.entries(addedImages).filter(([id]) => ids.has(id)));
  };
  // The pictures the base version declares, and every picture any version
  // seen here declared or this session took, oldest first, each with the
  // file the latest version gave it. Known ones are kept for good, so one a
  // save removed can be declared again when undo or a paste brings it back.
  let declaredIds: ReadonlyArray<string> = uniqueIds(options.assets);
  const knownAssets = new Map<string, StudioDocumentAssetRef>();
  let pictureIds: ReadonlySet<string> = new Set();
  const remember = (assets: ReadonlyArray<StudioDocumentAssetRef>) => {
    const replaced = new Set<string>();
    for (const asset of assets) {
      const known = knownAssets.get(asset.assetId);
      if (
        known !== undefined &&
        known.libraryFileId === asset.libraryFileId &&
        known.mimeType === asset.mimeType
      ) {
        continue;
      }
      if (known !== undefined) replaced.add(asset.assetId);
      knownAssets.set(asset.assetId, asset);
    }
    pictureIds = new Set(knownAssets.keys());
    // A preview of a picture another writer pointed at another file is stale.
    keepPreviewsOf(new Set(Object.keys(addedImages).filter((id) => !replaced.has(id))));
  };
  remember(options.assets);
  // Pictures taken since the last save that considered them; that save
  // declares them or drops them for good.
  const takenUnsaved = new Set<string>();
  let sentTaken: ReadonlySet<string> = new Set();
  // The pictures another writer's version declared that ours did not; kept
  // while there is room until the next such version, as an agent may declare
  // a picture in one patch and show it in a later one.
  let declaredByOthers: ReadonlySet<string> = new Set();
  let sentAssetIds: ReadonlyArray<string> = declaredIds;

  let snapshot: SlidesSessionSnapshot = buildSnapshot();

  const usedByDeck = new WeakMap<StudioSlidesDeck, ReadonlySet<string>>();
  const usedIds = (of: StudioSlidesDeck): ReadonlySet<string> => {
    let used = usedByDeck.get(of);
    if (used === undefined) {
      used = collectReferencedSlideAssetIds(of);
      usedByDeck.set(of, used);
    }
    return used;
  };

  /** An edit may not show more pictures than a document holds, unless it adds none. */
  const showsTooMany = (after: StudioSlidesDeck, before: StudioSlidesDeck): boolean => {
    const shown = usedIds(after).size;
    return shown > studioMaxDocumentAssets && shown > usedIds(before).size;
  };

  /** The pictures to declare with a save of `saved`, by the rule above. */
  const assetsToDeclare = (saved: StudioSlidesDeck): ReadonlyArray<string> => {
    const wanted = new Set(declaredByOthers);
    for (const entry of [...undoStack, ...redoStack]) {
      for (const id of usedIds(entry.before)) wanted.add(id);
      for (const id of usedIds(entry.after)) wanted.add(id);
    }
    return chooseDeclaredAssets({
      known: [...knownAssets.keys()],
      shown: usedIds(saved),
      keepable: new Set([...declaredIds, ...takenUnsaved]),
      wanted,
      spare: keptUnusedAssets,
    });
  };

  function buildSnapshot(): SlidesSessionSnapshot {
    const blocked = problem?.kind === "conflict";
    return {
      deck,
      addedImages,
      pictureIds,
      canEdit: options.canEdit,
      canUndo: options.canEdit && !blocked && undoStack.length > 0,
      canRedo: options.canEdit && !blocked && redoStack.length > 0,
      saving,
      problem,
      notice,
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
    // Each conflict's actions act only while it is the current problem, so a
    // late click on a cleared or superseded conflict's banner does nothing.
    const whileCurrent = (action: () => void) => () => {
      if (problem === conflict) {
        action();
      }
    };
    const conflict: SlidesSessionProblem = {
      kind: "conflict",
      message,
      latestVersionNumber,
      reload: whileCurrent(reloadLatest),
      reapply: canReapply ? whileCurrent(reapplyEdits) : null,
    };
    problem = conflict;
  };

  const saveNow = async (): Promise<void> => {
    if (saving || pending.length === 0 || problem?.kind === "conflict") {
      return;
    }
    saving = true;
    sentCount = pending.length;
    sentDeck = deck;
    const wasDeclared = new Set(declaredIds);
    const toKeep = new Set(assetsToDeclare(sentDeck));
    const toDeclare = [...toKeep].filter((id) => !wasDeclared.has(id));
    const fitted = fitAssetChangesToPatch({
      declaredCount: declaredIds.length,
      declare: toDeclare,
      remove: declaredIds.filter((id) => !toKeep.has(id)),
      shown: usedIds(sentDeck),
    });
    const declaring = new Set(fitted.declare);
    const removing = new Set(fitted.remove);
    sentAssetIds = [...knownAssets.keys()].filter((id) =>
      wasDeclared.has(id) ? !removing.has(id) : declaring.has(id),
    );
    // A taken picture the patch had no room to declare stays taken for the next save.
    const leftOut = new Set(toDeclare.filter((id) => !declaring.has(id)));
    sentTaken = new Set([...takenUnsaved].filter((id) => !leftOut.has(id)));
    const assets: StudioSlidesAssetChanges = {
      declare: fitted.declare.flatMap((id) => {
        const ref = knownAssets.get(id);
        return ref !== undefined ? [ref] : [];
      }),
      remove: fitted.remove,
    };
    changed();
    const answer = await options.save(
      sentDeck,
      { versionId: base.versionId, versionNumber: base.versionNumber },
      assets,
    );
    saving = false;
    const arrived = arrivedDuringSave;
    arrivedDuringSave = null;
    settleSave(answer);
    if (arrived !== null) {
      session.receiveVersion(arrived);
    }
    // Saved after the version that arrived mid-save was judged, so a newer
    // writer's version raises a conflict instead of being saved over.
    if (answer.ok && pending.length > 0) {
      void saveNow();
    }
  };

  const settleSave = (answer: StudioSlidesSaveAnswer) => {
    if (answer.ok) {
      ownVersionIds.add(answer.versionId);
      base = { deck: sentDeck, versionId: answer.versionId, versionNumber: answer.versionNumber };
      pending = pending.slice(sentCount);
      declaredIds = sentAssetIds;
      for (const id of sentTaken) takenUnsaved.delete(id);
      keepPreviewsOf(new Set([...declaredIds, ...takenUnsaved]));
      if (problem?.kind === "error") {
        problem = null;
      }
      changed();
      return;
    }
    if (answer.conflict) {
      conflictProblem(answer.latestVersionNumber, answer.message);
      changed();
      options.requestLatest();
      return;
    }
    problem = { kind: "error", message: answer.message };
    changed();
  };

  const adopt = (version: StudioSlidesVersion) => {
    base = {
      deck: version.deck,
      versionId: version.versionId,
      versionNumber: version.versionNumber,
    };
    deck = version.deck;
    const ours = new Set(declaredIds);
    declaredIds = uniqueIds(version.assets);
    declaredByOthers = new Set(declaredIds.filter((id) => !ours.has(id)));
    remember(version.assets);
    keepPreviewsOf(new Set([...declaredIds, ...takenUnsaved]));
    pending = [];
    undoStack = [];
    redoStack = [];
    latest = null;
    problem = null;
    notice = null;
  };

  const reapplyOnto = (version: StudioSlidesVersion) => {
    const replayed: Array<StudioSlidesCommand> = [];
    let next = version.deck;
    let tooMany = false;
    for (const edit of pending) {
      if (edit.kind !== "commands") {
        continue;
      }
      for (const command of edit.commands) {
        // A command whose target the other writer removed is skipped, as is
        // one past the picture limit `apply` keeps; the rest still apply.
        // Commands replay in the order they were made, so one past the limit
        // is left out even when a later delete would have made room.
        const result = applyStudioSlidesCommand(next, command);
        if (!result.ok) {
          continue;
        }
        if (showsTooMany(result.deck, next)) {
          tooMany = true;
          continue;
        }
        next = result.deck;
        replayed.push(command);
      }
    }
    adopt(version);
    deck = next;
    pending = replayed.length > 0 ? [{ kind: "commands", commands: replayed }] : [];
    if (tooMany) {
      notice = { message: studioSlideImageRefusals.notReapplied };
    }
    scheduleSave(0);
  };

  function reloadLatest(): void {
    cancelSave();
    if (latest !== null) {
      adopt(latest);
      changed();
      return;
    }
    awaitingLatest = "reload";
    options.requestLatest();
  }

  function reapplyEdits(): void {
    if (latest !== null) {
      reapplyOnto(latest);
      changed();
      return;
    }
    awaitingLatest = "reapply";
    options.requestLatest();
  }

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
      if (showsTooMany(result.deck, deck)) {
        return studioSlideImageRefusals.tooMany;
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

    addImage: async (image: File, imageOptions: SlidesImageOptions): Promise<SlidesImageAnswer> => {
      if (!options.canEdit) {
        return { ok: false, message: "This deck is read-only." };
      }
      // Refused before its bytes are read; the import checks the bytes again.
      if (image.type !== "" && !slideImageTypes.has(image.type)) {
        return { ok: false, message: studioSlideImageRefusals.notAPicture };
      }
      if (image.size > studioMaxSlideImageBytes) {
        return { ok: false, message: studioSlideImageRefusals.tooLarge };
      }
      if (usedIds(deck).size + imageOptions.adds > studioMaxDocumentAssets) {
        return { ok: false, message: studioSlideImageRefusals.tooMany };
      }
      const bytes = new Uint8Array(await image.arrayBuffer());
      const answer = await options.importImage({ name: image.name, bytes });
      if (!answer.ok) {
        return { ok: false, message: answer.message };
      }
      const assetId = `image-${crypto.randomUUID()}`;
      const { libraryFileId, mimeType, size } = answer.data;
      remember([{ assetId, libraryFileId, mimeType }]);
      takenUnsaved.add(assetId);
      addedImages = {
        ...addedImages,
        [assetId]: { dataUrl: dataUrlOf(mimeType, bytes), mimeType },
      };
      changed();
      return { ok: true, assetId, size };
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
