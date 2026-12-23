import type { StudioDocumentAssetRef, StudioDocumentPatchOp, StudioScope } from "@zeke/shared";
import { canonicalJsonStringify } from "@zeke/shared/studioState";
import {
  studioBoardAssetIds,
  type StudioBoardBody,
  studioBoardFrozenKey,
  studioBoardVersion,
} from "@zeke/shared/studioBoards";
import {
  studioMaxDocumentPatchOps,
  type StudioDocumentPatchRequest,
} from "@zeke/shared/studioDocumentContracts";
import {
  mergeStudioBoard,
  sameStudioBoard,
  StudioBoardReader,
  studioBoardToYDoc,
} from "@zeke/doc-format/whiteboardFile";
import { whiteboardRootNames } from "@zeke/doc-format/whiteboardEditing";
import * as Y from "yjs";
import type { StudioDocumentIpcAnswer, StudioDocumentPatchResult } from "../../studioIpc.ts";
import { studioDocTitleOf } from "./studioDocEditing.ts";
import type { StudioBoardFile } from "./studioStoreTypes.ts";
import {
  dropPendingDocSave,
  isTransientPendingDocSaveError,
  stashPendingDocSave,
} from "./studioWorkspaceSwitch.ts";

/**
 * An open private whiteboard: the `Y.Doc` the canvas edits, and its file in
 * Studio's library. A moment after each edit the board is saved as a new
 * version. A version saved elsewhere (another window, an agent, a restore)
 * is merged into the open board item by item (`mergeStudioBoard`), so there
 * is never a conflict to settle: a save that finds a newer version takes
 * it in and tries again. A version in the format of a newer app is shown and
 * never written over: until the file is in a format this app writes again,
 * the board is read-only.
 */

/** How long after the last edit it saves. */
export const boardSaveDelayMs = 800;
/** How long someone who never pauses goes unsaved. */
export const boardSaveMaxDelayMs = 5_000;
/** How often one save meets a version newer than the one it just merged. */
const maxAttempts = 5;
/** The most new pictures one save declares, beside a new title and the board. */
const newAssetsPerSave = studioMaxDocumentPatchOps - 2;

/** What a session reads of a save's answer. */
export interface StudioBoardSaved {
  readonly document: Pick<StudioDocumentPatchResult["document"], "title" | "assets">;
  readonly version: Pick<StudioDocumentPatchResult["version"], "versionNumber">;
}

export interface StudioBoardFileAccess {
  readonly patch: (
    request: StudioDocumentPatchRequest,
  ) => Promise<StudioDocumentIpcAnswer<StudioBoardSaved>>;
  /** The newest saved version; `null` when it cannot be read. */
  readonly readLatest: () => Promise<StudioBoardFile | null>;
  /** The board closed with edits it may not write over a newer app's file. */
  readonly onLeftUnsaved: (title: string) => void;
}

export interface StudioBoardSessionState {
  readonly title: string;
  readonly status: "idle" | "saving" | "saved" | "unsaved";
  readonly error: string | null;
  /** False for an older version, and while the file is in a newer app's format. */
  readonly canEdit: boolean;
}

/** The origin of what was changed elsewhere: nothing of it is this person's to undo or to save. */
export const outsideChange = Symbol("outside change");
const keptContent = Symbol("kept content");

const notRead = "This whiteboard changed elsewhere and could not be read again. Try again.";
const savedByNewer =
  "This whiteboard was saved by a newer version of Zeke, so your last changes are not saved. Duplicate it to keep them, or update Zeke.";

export class StudioBoardSession {
  readonly ydoc: Y.Doc;
  readonly #fileId: string;
  readonly #scope: StudioScope | undefined;
  readonly #access: StudioBoardFileAccess;
  readonly #isOlder: boolean;
  readonly #reader: StudioBoardReader;
  readonly #items: Y.Map<unknown>;
  readonly #assets = new Map<string, StudioDocumentAssetRef>();
  /** What each target's cards showed when copied, for a card duplicated or pasted here. */
  readonly #frozen = new Map<string, unknown>();
  readonly #listeners = new Set<() => void>();
  /** The file as the open board and it last agreed. */
  #base: StudioBoardFile;
  #state: StudioBoardSessionState;
  #chain: Promise<unknown> = Promise.resolve();
  #timer: ReturnType<typeof setTimeout> | null = null;
  #unsavedSince: number | null = null;
  #isOpen = false;

  constructor(options: {
    readonly fileId: string;
    readonly file: StudioBoardFile;
    /** The workspace the board was opened in: its saves go there or nowhere. */
    readonly scope: StudioScope | undefined;
    /** An older version than the file's latest: only shown. */
    readonly readOnly: boolean;
    readonly access: StudioBoardFileAccess;
  }) {
    this.#fileId = options.fileId;
    this.#scope = options.scope;
    this.#access = options.access;
    this.#isOlder = options.readOnly;
    this.#base = options.file;
    this.#state = {
      title: options.file.title,
      status: "idle",
      error: null,
      canEdit: this.#canWrite(),
    };
    this.ydoc = studioBoardToYDoc(options.file.body);
    this.#items = this.ydoc.getMap<unknown>(whiteboardRootNames.items);
    this.#reader = new StudioBoardReader(this.ydoc);
    this.#know(options.file);
    this.ydoc.on("update", this.#onUpdate);
    this.#items.observe(this.#onItems);
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  readonly state = (): StudioBoardSessionState => this.#state;

  /** Declares a picture just added to the library, before an item shows it. */
  addAsset(asset: StudioDocumentAssetRef): void {
    this.#assets.set(asset.assetId, asset);
  }

  assetOf(assetId: string): StudioDocumentAssetRef | undefined {
    return this.#assets.get(assetId);
  }

  /** The board and its pictures as this window shows them, unsaved edits too. */
  contents(): Pick<StudioBoardFile, "body" | "assets"> {
    const body = this.#reader.body();
    return { body, assets: this.#shownAssets(body) };
  }

  setTitle(title: string): void {
    if (!this.#canWrite() || title === this.#state.title) return;
    this.#tell({ title });
    this.#schedule();
  }

  dismissError(): void {
    this.#tell({ error: null });
  }

  /**
   * Marks the board as shown. The answer saves what is left, then lets the
   * board go unless it is shown again; it resolves once that is done.
   */
  open(): () => Promise<void> {
    this.#isOpen = true;
    return async () => {
      this.#isOpen = false;
      await this.save();
      if (this.#isOpen) return;
      if (this.#isNewerFormat() && this.#hasUnsaved())
        this.#access.onLeftUnsaved(this.#state.title);
      this.#reader.destroy();
      this.ydoc.destroy();
    };
  }

  /** Saves every edit made so far, after any save already on its way; answers whether it did. */
  readonly save = (): Promise<boolean> => {
    this.#stopTimer();
    return this.#afterSaves(() => this.#save());
  };

  /** Takes in a version of the file saved elsewhere; one no newer than the last save is left alone. */
  takeSaved(file: StudioBoardFile): Promise<void> {
    return this.#afterSaves(() => {
      if (!this.#isNewer(file)) return Promise.resolve();
      this.#merge(file);
      // What this window has besides is saved over it. A held save that went
      // through meanwhile leaves nothing, and the board is saved after all.
      if (this.#hasUnsaved()) {
        if (this.#canWrite()) this.#schedule();
        else this.#refuseNewer();
      } else if (this.#state.status !== "idle") this.#settled();
      return Promise.resolve();
    });
  }

  #afterSaves<Answer>(run: () => Promise<Answer>): Promise<Answer> {
    const next = this.#chain.then(run, run);
    this.#chain = next;
    return next;
  }

  #isNewer({ versionNumber }: StudioBoardFile) {
    return versionNumber !== null && versionNumber > (this.#base.versionNumber ?? 0);
  }

  /** Whether the file is in a format only a newer app writes. */
  #isNewerFormat() {
    return this.#base.body.version > studioBoardVersion;
  }

  #canWrite() {
    return !this.#isOlder && !this.#isNewerFormat();
  }

  /** What is not saved here stays on the board, and is never written over a newer app's file. */
  #refuseNewer(): false {
    this.#stopTimer();
    return this.#failed(savedByNewer);
  }

  #know({ body, assets }: StudioBoardFile) {
    for (const asset of assets) this.#assets.set(asset.assetId, asset);
    for (const item of body.items) {
      const frozen = item[studioBoardFrozenKey];
      if (frozen !== undefined) this.#frozen.set(canonicalJsonStringify(item["target"]), frozen);
    }
  }

  #merge(file: StudioBoardFile) {
    this.#know(file);
    mergeStudioBoard(this.ydoc, this.#base.body, file.body, outsideChange);
    // A name being typed stays; one left alone follows the file.
    if (this.#state.title === this.#base.title) this.#tell({ title: file.title });
    this.#base = file;
    this.#tell({ canEdit: this.#canWrite() });
  }

  #shownAssets(body: StudioBoardBody): ReadonlyArray<StudioDocumentAssetRef> {
    return [...studioBoardAssetIds(body)].flatMap((id) => this.#assets.get(id) ?? []);
  }

  #changesOf(body: StudioBoardBody, base = this.#base): ReadonlyArray<StudioDocumentPatchOp> {
    const title = studioDocTitleOf(this.#state.title);
    const renames = title !== "" && title !== studioDocTitleOf(base.title);
    const isSame = sameStudioBoard(body, base.body);
    const declared = new Set(base.assets.map((asset) => asset.assetId));
    return [
      ...(renames ? [{ op: "set_title" as const, title }] : []),
      ...(isSame
        ? []
        : [
            ...this.#shownAssets(body)
              .filter((asset) => !declared.has(asset.assetId))
              .map((asset) => ({ op: "upsert_asset" as const, asset })),
            { op: "replace_body" as const, body },
          ]),
    ];
  }

  /**
   * What of `body` one save can carry: all of it, or, with more new pictures
   * than a save may declare, the board without what shows the rest. Those
   * follow in the next save; declared ahead of their items, main would drop
   * them as unused.
   */
  #savableNow(body: StudioBoardBody, base = this.#base): StudioBoardBody {
    const declared = new Set(base.assets.map((asset) => asset.assetId));
    const undeclared = this.#shownAssets(body).filter(({ assetId }) => !declared.has(assetId));
    const later = new Set(undeclared.slice(newAssetsPerSave).map(({ assetId }) => assetId));
    if (later.size === 0) return body;
    const waits = (item: StudioBoardBody["items"][number]) =>
      [...studioBoardAssetIds({ ...body, items: [item] })].some((id) => later.has(id));
    return { ...body, items: body.items.filter((item) => !waits(item)) };
  }

  /** Every save it takes until the file holds all of `whole`, the next one first. */
  #savesOf(whole: StudioBoardBody): ReadonlyArray<ReadonlyArray<StudioDocumentPatchOp>> {
    const saves: Array<ReadonlyArray<StudioDocumentPatchOp>> = [];
    let base = this.#base;
    for (let body: StudioBoardBody | null = null; body !== whole;) {
      body = this.#savableNow(whole, base);
      saves.push(this.#changesOf(body, base));
      base = { ...base, title: this.#state.title, body, assets: this.#shownAssets(body) };
    }
    return saves;
  }

  #hasUnsaved() {
    return !this.#isOlder && this.#changesOf(this.#reader.body()).length > 0;
  }

  async #save(): Promise<boolean> {
    if (this.#isOlder) return true;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const whole = this.#reader.body();
      const body = this.#savableNow(whole);
      const ops = this.#changesOf(body);
      if (ops.length === 0) {
        if (this.#state.status !== "idle") this.#settled();
        return true;
      }
      if (this.#isNewerFormat()) return this.#refuseNewer();
      this.#tell({ status: "saving" });
      const request = {
        fileId: this.#fileId,
        expectedBaseVersionNumber: this.#base.versionNumber ?? 0,
        ops,
      };
      // This save carries the whole board, so an older held one is spent.
      if (this.#scope !== undefined) dropPendingDocSave(this.#scope, this.#fileId);
      const answer = await this.#access.patch(request);
      if (answer.ok) {
        const { document, version } = answer.data;
        this.#base = {
          versionNumber: version.versionNumber,
          title: document.title,
          body,
          assets: document.assets,
        };
        if (body !== whole) {
          attempt -= 1;
          continue;
        }
        this.#settled();
        return true;
      }
      if (answer.error === "version_conflict") {
        const latest = await this.#access.readLatest();
        if (latest === null) return this.#failed(notRead);
        if (this.#isNewer(latest)) this.#merge(latest);
        continue;
      }
      if (this.#scope !== undefined && isTransientPendingDocSaveError(answer.error)) {
        // The app moved to another workspace first: held until this board's is active again.
        const [, ...later] = this.#savesOf(whole);
        stashPendingDocSave(this.#scope, request, later);
        return this.#failed(null);
      }
      return this.#failed(answer.message);
    }
    if (this.#isNewerFormat() && this.#hasUnsaved()) return this.#refuseNewer();
    this.#schedule();
    return false;
  }

  #settled() {
    if (this.#timer === null) this.#tell({ status: "saved", error: null });
    else this.#tell({ error: null });
  }

  #failed(error: string | null): false {
    this.#tell({ status: "unsaved", error });
    return false;
  }

  #schedule() {
    if (!this.#canWrite()) return;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#unsavedSince ??= Date.now();
    const left = this.#unsavedSince + boardSaveMaxDelayMs - Date.now();
    this.#timer = setTimeout(() => void this.save(), Math.max(0, Math.min(boardSaveDelayMs, left)));
    this.#tell({ status: "saving" });
  }

  #stopTimer() {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    this.#unsavedSince = null;
  }

  readonly #onUpdate = (_update: Uint8Array, origin: unknown) => {
    if (origin !== outsideChange) this.#schedule();
  };

  /** A copy of a card is made of what a card is in a Space, so what it showed is put back. */
  readonly #onItems = (event: Y.YMapEvent<unknown>) => {
    if (event.transaction.origin === outsideChange) return;
    for (const id of event.keysChanged) {
      const item = this.#items.get(String(id));
      if (!(item instanceof Y.Map) || item.get("type") !== "card") continue;
      const frozen = this.#frozen.get(canonicalJsonStringify(item.get("target")));
      if (frozen === undefined || item.has(studioBoardFrozenKey)) continue;
      this.ydoc.transact(() => item.set(studioBoardFrozenKey, frozen), keptContent);
    }
  };

  #tell(change: Partial<StudioBoardSessionState>) {
    const next = { ...this.#state, ...change };
    const { title, status, error, canEdit } = this.#state;
    if (
      next.title === title &&
      next.status === status &&
      next.error === error &&
      next.canEdit === canEdit
    ) {
      return;
    }
    this.#state = next;
    for (const listener of this.#listeners) listener();
  }
}
