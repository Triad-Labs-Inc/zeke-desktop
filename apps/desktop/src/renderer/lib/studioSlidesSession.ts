import type { StudioChartSpec } from "@zeke/shared/studioCharts";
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
  type StudioSlidesDeck,
} from "@zeke/shared/studioSlides";
import {
  isStudioSlidesChartCommand,
  sameStudioSlideChartData,
  studioSlidesInlineCharts,
} from "@zeke/shared/studioSlidesCharts";
import {
  applyStudioSlidesCommand,
  applyStudioSlidesCommands,
  findStudioSlideElement,
  type StudioSlidesCommand,
  type StudioSlidesCommandContext,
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
import {
  createStudioSlidesSessionAssets,
  type StudioSlidesAssetChanges,
} from "./studioSlidesSessionAssets.ts";

/**
 * The Studio implementation of the slides session. Edits show at once and
 * are saved on their own, one save at a time, each carrying the version it was
 * made on. An agent's newer version is taken as it arrives when nothing is
 * unsaved; otherwise the person chooses to reload or reapply, so their change
 * is never silently replaced. Undo history is cleared whenever another writer
 * changes the deck, so undo never removes an agent's edit. A picture taken for
 * the deck is copied into the library at once and declared by the first
 * save that shows it.
 *
 * Which pictures a save declares: every one the saved deck shows; then, of
 * the ones the document already declares, while there is room, first the
 * ones the undo history may bring back or another writer's latest version
 * declared, then up to `keptUnusedAssets` more, the newest, so
 * a picture cut and pasted back after a reopen still shows; the rest are
 * removed, as many as one patch holds, the oldest first, and the rest by later
 * saves; newest and oldest go by when the session first saw each picture. A
 * deck so never fills its asset limit with pictures nothing uses, and no save
 * is refused for holding too many. The session keeps every picture
 * it has seen declared or taken, so one a save removed is declared again when
 * an undo or a paste shows it, and only then. Main keeps a declared picture
 * whose library file is gone only while a slide shows it, so the save that
 * stops showing one drops it, whether or not this session knew it was gone.
 * An edit, undo, redo or reapplied command that could bring in more pictures
 * than one save can declare, with the removals making room for them, is
 * refused, so every save fits in one patch: while a save is in flight, each
 * picture its deck does not show counts as one main may drop, so no answer
 * main gives can leave a deck whose next save does not fit.
 */

export const studioSlidesUndoLimit = 100;
const slideImageTypes: ReadonlySet<string> = new Set(studioSlideImageMimeTypes);
const mergeWindowMs = 1_500;
export const studioSlidesTableEditsNotReapplied =
  "Some of your table changes weren't reapplied because someone else changed that table's cells.";

/** The table a command reaches by row and column number, or null for any other command. */
const tableAddressedByIndex = (
  command: StudioSlidesCommand,
): { readonly slideId: string; readonly elementId: string } | null => {
  switch (command.type) {
    case "edit_table_cell":
    case "insert_table_row":
    case "remove_table_row":
    case "insert_table_column":
    case "remove_table_column":
    case "fill_table_cells":
    case "align_table_column":
      return command;
    default:
      return null;
  }
};

const tableRows = (
  deck: StudioSlidesDeck,
  table: { readonly slideId: string; readonly elementId: string },
): ReadonlyArray<ReadonlyArray<string>> | null => {
  const element = findStudioSlideElement(deck, table.slideId, table.elementId);
  return element?.kind === "table" ? element.rows : null;
};

const sameCells = (
  a: ReadonlyArray<ReadonlyArray<string>> | null,
  b: ReadonlyArray<ReadonlyArray<string>> | null,
): boolean =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.length === b.length &&
    a.every((row, r) => row.length === b[r]!.length && row.every((text, c) => text === b[r]![c])));

/**
 * Whether another writer changed the cells of the table a command reaches by
 * position, comparing the person's deck (`mine`) with the one it replays onto.
 */
const otherWriterChangedCells = (
  command: StudioSlidesCommand,
  mine: StudioSlidesDeck,
  onto: StudioSlidesDeck,
): boolean => {
  const table = tableAddressedByIndex(command);
  if (table === null) {
    return false;
  }
  const rows = tableRows(onto, table);
  return rows !== null && !sameCells(tableRows(mine, table), rows);
};

export const studioSlidesChartEditsNotReapplied =
  "Some of your chart changes weren't reapplied because someone else changed or removed that chart.";
export const studioSlidesChartLimitNotReapplied =
  "Some of your chart changes weren't reapplied because the deck now holds as many charts or as much chart data as it can.";

/** Why a chart edit was left out of a reapply. */
type ChartLeftOut = "changed" | "limit";

const chartKey = (chart: { readonly slideId: string; readonly elementId: string }): string =>
  `${chart.slideId}\u0000${chart.elementId}`;

/** The chart a command reaches by row, series or slice number, or null for any other command. */
const chartAddressedByIndex = (
  command: StudioSlidesCommand,
): { readonly slideId: string; readonly elementId: string } | null => {
  switch (command.type) {
    case "edit_chart_cells":
    case "insert_chart_category":
    case "remove_chart_category":
    case "insert_chart_series":
    case "remove_chart_series":
      return command;
    case "colour_chart":
      return command.part.kind === "slice" ? command : null;
    default:
      return null;
  }
};

const inlineChart = (
  deck: StudioSlidesDeck,
  chart: { readonly slideId: string; readonly elementId: string },
): StudioChartSpec | undefined => {
  const element = findStudioSlideElement(deck, chart.slideId, chart.elementId);
  return element?.kind === "chart" ? element.chart : undefined;
};

/**
 * Whether another writer changed the data of the chart a command reaches by
 * position, or removed it, comparing the person's deck (`mine`) with the one
 * it replays onto.
 */
const otherWriterChangedChart = (
  command: StudioSlidesCommand,
  mine: StudioSlidesDeck,
  onto: StudioSlidesDeck,
): boolean => {
  const chart = chartAddressedByIndex(command);
  if (chart === null) {
    return false;
  }
  const own = inlineChart(mine, chart);
  return own !== undefined && !sameStudioSlideChartData(own, inlineChart(onto, chart));
};

/** The charts among a document's that are not inline in its deck, such as ones an agent declared. */
export const chartsOutsideDeck = (
  charts: ReadonlyArray<StudioChartSpec>,
  deck: StudioSlidesDeck,
): ReadonlyArray<StudioChartSpec> => {
  const inline = new Set(studioSlidesInlineCharts(deck).map((chart) => chart.id));
  return charts.filter((chart) => !inline.has(chart.id));
};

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
  /** The declared pictures whose library file is gone. */
  readonly unavailableAssetIds?: ReadonlyArray<string>;
  /** Charts the document holds outside the deck, which count toward its chart limit. */
  readonly otherCharts?: ReadonlyArray<StudioChartSpec>;
  readonly versionId: string;
  readonly versionNumber: number;
}

export type StudioSlidesSaveAnswer =
  | {
      readonly ok: true;
      readonly versionId: string;
      readonly versionNumber: number;
      /**
       * The pictures the saved version declares, which main may have pruned
       * of ones whose file is gone.
       */
      readonly assets: ReadonlyArray<StudioDocumentAssetRef>;
    }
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

/** Copies a picture into the library; Studio's `importStudioSlidesImage`. */
export type StudioSlidesImportImage = (
  request: Pick<StudioImportSlidesImageRequest, "name" | "bytes">,
) => Promise<StudioAnswer<StudioSlidesImageImport>>;

export interface StudioSlidesSessionOptions {
  readonly deck: StudioSlidesDeck;
  /** The pictures the opened version declares. */
  readonly assets: ReadonlyArray<StudioDocumentAssetRef>;
  /** The declared pictures whose library file is gone. */
  readonly unavailableAssetIds?: ReadonlyArray<string>;
  /** Charts the document holds outside the deck, which count toward its chart limit. */
  readonly otherCharts?: ReadonlyArray<StudioChartSpec>;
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
        assets: answer.data.document.assets,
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
  let commandContext: StudioSlidesCommandContext = { otherCharts: options.otherCharts ?? [] };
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
  const pictures = createStudioSlidesSessionAssets(options.assets);
  pictures.markUnavailable(options.unavailableAssetIds ?? []);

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

  /**
   * An edit may not bring in more pictures than one save can declare, with
   * the removals that make room for them, unless it needs no more than before.
   */
  const savesTooMany = (after: StudioSlidesDeck, before: StudioSlidesDeck): boolean =>
    !pictures.fitsOneSave(usedIds(after), usedIds(before));

  /** The pictures the undo history may bring back. */
  const historyIds = (): ReadonlySet<string> => {
    const ids = new Set<string>();
    for (const entry of [...undoStack, ...redoStack]) {
      for (const id of usedIds(entry.before)) ids.add(id);
      for (const id of usedIds(entry.after)) ids.add(id);
    }
    return ids;
  };

  function buildSnapshot(): SlidesSessionSnapshot {
    const blocked = problem?.kind === "conflict";
    return {
      deck,
      addedImages: pictures.previews(),
      pictureIds: pictures.pictureIds(),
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
    const assets = pictures.planSave({ shown: usedIds(sentDeck), history: historyIds() });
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
      pictures.commitSave(answer.assets, usedIds(deck));
      if (problem?.kind === "error") {
        problem = null;
      }
      changed();
      return;
    }
    pictures.cancelSave();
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
    commandContext = { otherCharts: version.otherCharts ?? [] };
    pictures.adopt(version.assets);
    pending = [];
    undoStack = [];
    redoStack = [];
    latest = null;
    problem = null;
    notice = null;
  };

  const reapplyOnto = (version: StudioSlidesVersion) => {
    const edits = pending;
    // Rows and columns have no lasting id, so each command that names a
    // table cell or a chart's row, series or slice by position is judged
    // against the table or chart as the person's own commands made it; one
    // whose table or chart data another writer changed is left out with a
    // notice, as is a chart edit whose chart another writer removed.
    let made = base.deck;
    // The person's commands were made against the charts the document held then.
    const madeContext = commandContext;
    // Adopted first, so each command is judged against the pictures it declares.
    adopt(version);
    const replayed: Array<StudioSlidesCommand> = [];
    let next = version.deck;
    let tooMany = false;
    let tableEditsLeftOut = false;
    const chartsLeftOut = new Set<ChartLeftOut>();
    // A left-out chart edit that changed the chart's data in the person's own
    // deck makes it differ from the one replayed onto, so later edits there by
    // row, series or slice are left out for the same reason, not as another
    // writer's change.
    const chartDataLeftOut = new Map<string, ChartLeftOut>();
    for (const edit of edits) {
      if (edit.kind !== "commands") {
        continue;
      }
      for (const command of edit.commands) {
        const changedCells = otherWriterChangedCells(command, made, next);
        const byIndex = chartAddressedByIndex(command);
        const earlier = byIndex === null ? undefined : chartDataLeftOut.get(chartKey(byIndex));
        const changedChart = earlier === undefined && otherWriterChangedChart(command, made, next);
        const madeBefore = made;
        const madeResult = applyStudioSlidesCommand(made, command, madeContext);
        if (madeResult.ok) {
          made = madeResult.deck;
        }
        const leaveOutChartEdit = (why: ChartLeftOut) => {
          chartsLeftOut.add(why);
          if (
            isStudioSlidesChartCommand(command) &&
            !chartDataLeftOut.has(chartKey(command)) &&
            !sameStudioSlideChartData(inlineChart(madeBefore, command), inlineChart(made, command))
          ) {
            chartDataLeftOut.set(chartKey(command), why);
          }
        };
        if (changedCells) {
          tableEditsLeftOut = true;
          continue;
        }
        if (earlier !== undefined) {
          leaveOutChartEdit(earlier);
          continue;
        }
        if (changedChart) {
          leaveOutChartEdit("changed");
          continue;
        }
        // A command whose target the other writer removed is skipped, as is
        // one past the picture or chart limits `apply` keeps; the rest still
        // apply. A left-out chart edit gets a notice, whatever refused it.
        // Commands replay in the order they were made, so one past the limit
        // is left out even when a later delete would have made room.
        const result = applyStudioSlidesCommand(next, command, commandContext);
        if (!result.ok) {
          if (result.chartLimit === true) {
            leaveOutChartEdit("limit");
          } else if (isStudioSlidesChartCommand(command)) {
            // Such as a colour for a series another writer removed.
            leaveOutChartEdit("changed");
          }
          continue;
        }
        if (showsTooMany(result.deck, next) || savesTooMany(result.deck, next)) {
          tooMany = true;
          continue;
        }
        next = result.deck;
        replayed.push(command);
      }
    }
    deck = next;
    pending = replayed.length > 0 ? [{ kind: "commands", commands: replayed }] : [];
    const leftOut = [
      ...(tooMany ? [studioSlideImageRefusals.notReapplied] : []),
      ...(tableEditsLeftOut ? [studioSlidesTableEditsNotReapplied] : []),
      ...(chartsLeftOut.has("changed") ? [studioSlidesChartEditsNotReapplied] : []),
      ...(chartsLeftOut.has("limit") ? [studioSlidesChartLimitNotReapplied] : []),
    ];
    if (leftOut.length > 0) {
      notice = { message: leftOut.join(" ") };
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
      const result = applyStudioSlidesCommands(deck, commands, commandContext);
      if (!result.ok) {
        return result.message;
      }
      if (result.deck === deck) {
        return null;
      }
      if (showsTooMany(result.deck, deck)) {
        return studioSlideImageRefusals.tooMany;
      }
      if (savesTooMany(result.deck, deck)) {
        return studioSlideImageRefusals.tooManyAtOnce;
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
      pictures.take(
        { assetId, libraryFileId, mimeType },
        { dataUrl: dataUrlOf(mimeType, bytes), mimeType },
      );
      changed();
      return { ok: true, assetId, size };
    },

    undo: () => {
      const entry = undoStack.at(-1);
      if (entry === undefined || !snapshot.canUndo) {
        return;
      }
      if (savesTooMany(entry.before, deck)) {
        notice = { message: studioSlideImageRefusals.tooManyAtOnce };
        changed();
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
      if (savesTooMany(entry.after, deck)) {
        notice = { message: studioSlideImageRefusals.tooManyAtOnce };
        changed();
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
      // Whose version it is does not matter: it says which files are gone now.
      const previewsWent = pictures.markUnavailable(version.unavailableAssetIds ?? []);
      if (!judgeVersion(version) && previewsWent) changed();
    },
  };

  /** Takes, defers or ignores a version the host saw; whether it already called `changed`. */
  function judgeVersion(version: StudioSlidesVersion): boolean {
    if (saving) {
      arrivedDuringSave = version;
      return false;
    }
    const isNewer = base.versionNumber === null || version.versionNumber > base.versionNumber;
    if (ownVersionIds.has(version.versionId) || version.versionId === base.versionId || !isNewer) {
      return false;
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
      return true;
    }
    if (isSettled() && problem?.kind !== "conflict") {
      cancelSave();
      adopt(version);
      changed();
      return true;
    }
    latest = version;
    if (problem?.kind === "conflict") {
      return false;
    }
    cancelSave();
    conflictProblem(version.versionNumber, "This deck changed while you were editing.");
    changed();
    return true;
  }

  return session;
};
