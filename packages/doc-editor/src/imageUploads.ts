import { Extension } from "@tiptap/core";
import { Fragment, Slice } from "@tiptap/pm/model";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { dropPoint, insertPoint } from "@tiptap/pm/transform";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import {
  docImageContentTypeOf,
  docImageContentTypes,
  docImageKindOf,
  docImageMaxBytes,
  type DocImageProblem,
  docImageProblem,
} from "@zeke/shared/docImageRules";
import { findBlock } from "./mediaCommands.ts";
import type { DocImageAdapter, DocImageUploadFile, UploadedDocImage } from "./mediaTypes.ts";

/**
 * Images on their way into a doc. Nothing reaches the `Y.Doc` until the
 * server has the image: while it uploads, or after it failed, the block
 * is a widget decoration this window alone draws (a placeholder with a
 * progress bar, Cancel, or Retry), so the others never see a block whose
 * image does not exist. Only `uploadImage`'s answer becomes a `docImage`,
 * inserted where the placeholder has moved to by then.
 *
 * Each placeholder's position lives in the plugin's state and is mapped
 * with `tr.mapping.map`, which never drops a position, and the widgets
 * are drawn again from it on every transaction. A widget kept only in a
 * `DecorationSet` is deleted when y-tiptap replaces the block next to it
 * (a collaborator's edit, an undo), and its upload would go on unseen.
 *
 * The entries live in a small store outside React and ProseMirror: the
 * plugin draws one empty host element per placeholder, and DocEditor
 * portals each card into its host, so a progress tick renders one card
 * and never the editor.
 */

/** The file input's choices, and what a doc takes (`docImageContentTypes`). */
export const docImageAccept = "image/png,image/jpeg,image/gif,image/webp";

export const uploadMessages = {
  empty: "This file is empty.",
  tooBig: "This image is over 25 MB.",
  unsupported: "Only PNG, JPEG, GIF and WebP images can go in a doc.",
  unreadable: "This image can’t be read.",
  tooManyPixels: "This image is too large to add (over 50 megapixels).",
  failed: "The image didn’t upload.",
} as const;

/** Refused before its bytes are read: a huge video or archive must never be loaded whole. */
export class DocImageFileRefused extends Error {}

// An empty or generic type says nothing: the bytes decide, once read.
const unknownFileTypes: ReadonlySet<string> = new Set(["", "application/octet-stream"]);
const imageFileTypes: ReadonlySet<string> = new Set([...docImageContentTypes, ...unknownFileTypes]);

/** Why a browser `File` cannot go in a doc, read from its size and type alone, or `null`. */
export const imageFileProblem = (file: Pick<File, "size" | "type">): string | null => {
  if (file.size > docImageMaxBytes) return uploadMessages.tooBig;
  if (!imageFileTypes.has(file.type.toLowerCase())) return uploadMessages.unsupported;
  return null;
};

/**
 * A browser `File` (picked, pasted or dropped) read into a
 * {@link DocImageUploadFile}. An oversized or non-image file is refused
 * with {@link DocImageFileRefused} before anything is read.
 */
export const docImageUploadFileOf = async (file: File): Promise<DocImageUploadFile> => {
  const problem = imageFileProblem(file);
  if (problem !== null) throw new DocImageFileRefused(problem);
  return {
    bytes: new Uint8Array(await file.arrayBuffer()),
    ...(file.name === "" ? {} : { name: file.name }),
    ...(file.type === "" ? {} : { contentType: file.type }),
  };
};

/**
 * Why `file` cannot go in a doc, in plain words, or `null` when it can:
 * the server's own limits, checked here first so a refused image never
 * leaves the machine. The kind is read from the bytes, never the name.
 */
export const docImageUploadProblem = (file: DocImageUploadFile): string | null => {
  const problem = docImageProblem(file.bytes);
  return problem === null ? null : uploadProblemMessages[problem];
};

const uploadProblemMessages: Readonly<Record<DocImageProblem, string>> = {
  empty: uploadMessages.empty,
  "too-big": uploadMessages.tooBig,
  "not-an-image": uploadMessages.unsupported,
  unreadable: uploadMessages.unreadable,
  "too-many-pixels": uploadMessages.tooManyPixels,
};

export type UploadTarget =
  { readonly kind: "insert" } | { readonly kind: "replace"; readonly blockId: string };

export interface UploadEntry {
  readonly id: string;
  readonly target: UploadTarget;
  readonly status: "uploading" | "failed";
  /** From 0 to 1, or `null` while the uploader has said nothing. */
  readonly progress: number | null;
  /** A local `blob:` address of the bytes for the dimmed preview, revoked when the entry goes. */
  readonly previewUrl: string | null;
  readonly message: string | null;
  /** Whether trying again could help: false when the image itself is refused. */
  readonly retryable: boolean;
  /** Where an insert's card is portalled; `null` for a replacement. */
  readonly host: HTMLElement | null;
}

export type Source = DocImageUploadFile | Promise<DocImageUploadFile>;

interface UploadRecord {
  entry: UploadEntry;
  readonly source: Source;
  file: DocImageUploadFile | null;
  abort: AbortController | null;
}

interface Placeholder {
  readonly id: string;
  /** A top-level block boundary, mapped through every change since it was added. */
  readonly pos: number;
}

interface UploadsState {
  /** In the order they were added: placeholders at one position draw in this order. */
  readonly placeholders: ReadonlyArray<Placeholder>;
  readonly decorations: DecorationSet;
}

type UploadMeta =
  | { readonly add: ReadonlyArray<Placeholder> }
  | { readonly remove: ReadonlyArray<string> }
  /** `id`'s image went in at its placeholder: the ones added before it, there too, stay before it. */
  | { readonly finished: string };

const isUploadMeta = (value: unknown): value is UploadMeta =>
  typeof value === "object" &&
  value !== null &&
  ("add" in value || "remove" in value || "finished" in value);

export const imageUploadsKey = new PluginKey<UploadsState>("zekeDocImageUploads");

export interface ImageUploadController {
  readonly getEntries: () => ReadonlyArray<UploadEntry>;
  readonly subscribe: (listener: () => void) => () => void;
  /** Placeholders for `sources` at the block position nearest `pos`, inserted in order. */
  readonly insert: (pos: number, sources: ReadonlyArray<Source>) => void;
  /** Uploads `source` as the new image of the image block `blockId`. */
  readonly replace: (blockId: string, source: Source) => void;
  readonly retry: (id: string) => void;
  /** Cancels an upload, or dismisses a failed one: the entry and its placeholder go. */
  readonly remove: (id: string) => void;
  /** Cancels every upload and dismisses every failure: the body stopped editing. */
  readonly clear: () => void;
  /** Whether new images may be added now: the body edits and an uploader is given. */
  readonly canUpload: () => boolean;
  readonly attach: (view: EditorView) => void;
  /** Ends every upload: the view went (the editor was destroyed). */
  readonly detach: (view: EditorView) => void;
}

const imageNodeOf = (state: EditorState) => state.schema.nodes["docImage"];

/**
 * The position nearest `pos` where a new block goes: before or after the
 * text block holding it, by which half `pos` is in, as a drop would.
 * Before an empty line, so the line stays to keep writing in.
 */
export const imageInsertPosOf = (state: EditorState, pos: number): number => {
  const type = imageNodeOf(state);
  const at = Math.max(0, Math.min(pos, state.doc.content.size));
  if (type === undefined) return at;
  const slice = new Slice(Fragment.from(type.create()), 0, 0);
  return dropPoint(state.doc, at, slice) ?? state.doc.content.size;
};

const previewUrlOf = (file: DocImageUploadFile): string | null => {
  const kind = docImageKindOf(file.bytes);
  // jsdom, and some WebViews, have no object URLs: the card shows no preview then.
  if (kind === null || typeof URL.createObjectURL !== "function") return null;
  return URL.createObjectURL(
    new Blob([new Uint8Array(file.bytes)], { type: docImageContentTypeOf(kind) }),
  );
};

const revoke = (url: string | null) => {
  if (url !== null && typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(url);
};

const errorMessageOf = (error: unknown): string =>
  error instanceof Error && error.message.trim() !== "" ? error.message : uploadMessages.failed;

/**
 * The top-level block boundary nearest `pos`: where a placeholder draws
 * and its image goes, so a position a change moved inside a block still
 * lands between blocks.
 */
export const blockBoundaryOf = (doc: ProseMirrorNode, pos: number): number => {
  const at = Math.max(0, Math.min(pos, doc.content.size));
  const $at = doc.resolve(at);
  if ($at.depth === 0) return at;
  const before = $at.before(1);
  const after = $at.after(1);
  return at - before <= after - at ? before : after;
};

/** Where the placeholder `id` stands now, or `null` when it has none. */
const placeholderPos = (state: EditorState, id: string): number | null =>
  imageUploadsKey.getState(state)?.placeholders.find((placeholder) => placeholder.id === id)?.pos ??
  null;

export const createImageUploadController = (
  getAdapter: () => DocImageAdapter | undefined,
): ImageUploadController => {
  const records = new Map<string, UploadRecord>();
  const listeners = new Set<() => void>();
  let entries: ReadonlyArray<UploadEntry> = [];
  let view: EditorView | null = null;

  const publish = () => {
    entries = [...records.values()].map((record) => record.entry);
    for (const listener of listeners) listener();
  };

  const patch = (id: string, change: Partial<UploadEntry>) => {
    const record = records.get(id);
    if (record === undefined) return;
    record.entry = { ...record.entry, ...change };
    publish();
  };

  const dispatchMeta = (meta: UploadMeta) => {
    if (view === null || view.isDestroyed) return;
    view.dispatch(view.state.tr.setMeta(imageUploadsKey, meta));
  };

  const drop = (id: string) => {
    const record = records.get(id);
    if (record === undefined) return null;
    records.delete(id);
    record.abort?.abort();
    revoke(record.entry.previewUrl);
    publish();
    return record;
  };

  const finish = (id: string, uploaded: UploadedDocImage) => {
    const record = records.get(id);
    if (record === undefined) return;
    // Done: dropping the entry must not abort what already finished.
    record.abort = null;
    const current = view;
    if (current === null || current.isDestroyed) {
      drop(id);
      return;
    }
    const { state } = current;
    if (record.entry.target.kind === "replace") {
      drop(id);
      setUploadedImage(current, record.entry.target.blockId, uploaded);
      return;
    }
    // A placeholder is never dropped by a change; the end of the doc is only a last resort.
    const at = blockBoundaryOf(state.doc, placeholderPos(state, id) ?? state.doc.content.size);
    drop(id);
    // The placeholder goes in the same change as its image, or alone when the body no longer edits.
    const finished = state.tr.setMeta(imageUploadsKey, { finished: id } satisfies UploadMeta);
    if (!insertUploadedImage(current, at, uploaded, finished)) current.dispatch(finished);
  };

  const run = async (id: string) => {
    const record = records.get(id);
    if (record === undefined) return;
    record.abort?.abort();
    const abort = new AbortController();
    record.abort = abort;
    patch(id, { status: "uploading", progress: null, message: null, retryable: true });
    const fail = (message: string, retryable: boolean) => {
      if (!abort.signal.aborted) patch(id, { status: "failed", message, retryable });
    };

    let file = record.file;
    if (file === null) {
      try {
        file = await record.source;
      } catch (error) {
        fail(
          error instanceof DocImageFileRefused ? error.message : uploadMessages.unreadable,
          false,
        );
        return;
      }
      if (abort.signal.aborted) return;
      record.file = file;
    }
    const problem = docImageUploadProblem(file);
    if (problem !== null) {
      fail(problem, false);
      return;
    }
    if (record.entry.target.kind === "insert" && record.entry.previewUrl === null) {
      patch(id, { previewUrl: previewUrlOf(file) });
    }
    const uploadImage = getAdapter()?.uploadImage;
    if (uploadImage === undefined) {
      fail(uploadMessages.failed, false);
      return;
    }
    try {
      const uploaded = await uploadImage(file, {
        signal: abort.signal,
        onProgress: (fraction) => {
          if (abort.signal.aborted || !Number.isFinite(fraction)) return;
          patch(id, { progress: Math.max(0, Math.min(1, fraction)) });
        },
      });
      if (!abort.signal.aborted) finish(id, uploaded);
    } catch (error) {
      fail(errorMessageOf(error), true);
    }
  };

  const add = (target: UploadTarget, source: Source): string => {
    const id = crypto.randomUUID();
    const host =
      target.kind === "insert" && typeof document !== "undefined"
        ? document.createElement("div")
        : null;
    if (host !== null) {
      host.className = "zeke-doc-upload";
      host.contentEditable = "false";
      host.setAttribute("data-upload-id", id);
    }
    records.set(id, {
      entry: {
        id,
        target,
        status: "uploading",
        progress: null,
        previewUrl: null,
        message: null,
        retryable: true,
        host,
      },
      source,
      file: null,
      abort: null,
    });
    return id;
  };

  const canUpload = () => view !== null && view.editable && getAdapter()?.uploadImage !== undefined;

  return {
    getEntries: () => entries,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    insert: (pos, sources) => {
      if (!canUpload() || view === null || sources.length === 0) {
        discardSources(sources);
        return;
      }
      const at = imageInsertPosOf(view.state, pos);
      const ids = sources.map((source) => add({ kind: "insert" }, source));
      publish();
      dispatchMeta({ add: ids.map((id) => ({ id, pos: at })) });
      for (const id of ids) void run(id);
    },
    replace: (blockId, source) => {
      if (!canUpload()) {
        discardSources([source]);
        return;
      }
      // One replacement per block: a new one takes the place of the last.
      for (const record of records.values()) {
        const { target } = record.entry;
        if (target.kind === "replace" && target.blockId === blockId) drop(record.entry.id);
      }
      const id = add({ kind: "replace", blockId }, source);
      publish();
      void run(id);
    },
    retry: (id) => {
      if (!canUpload()) return;
      void run(id);
    },
    remove: (id) => {
      const record = drop(id);
      if (record?.entry.target.kind === "insert") dispatchMeta({ remove: [id] });
    },
    clear: () => {
      if (records.size === 0) return;
      const inserts = [...records.values()].flatMap((record) =>
        record.entry.target.kind === "insert" ? [record.entry.id] : [],
      );
      for (const id of records.keys()) drop(id);
      if (inserts.length > 0) dispatchMeta({ remove: inserts });
    },
    canUpload,
    attach: (next) => {
      view = next;
    },
    detach: (gone) => {
      if (view !== gone) return;
      view = null;
      for (const id of records.keys()) drop(id);
    },
  };
};

/** What placing an uploaded image uses of the editor's view. */
type PlacingView = Pick<EditorView, "state" | "editable" | "dispatch">;

/**
 * Adds an uploaded image as a block of its own at the block boundary
 * nearest `at`, in `transaction` (a finished upload's, which also drops
 * its placeholder) or a new one. False, dispatching nothing, when the
 * body does not edit. The iPhone, which uploads from its own picker,
 * places its images this way too.
 */
export const insertUploadedImage = (
  view: PlacingView,
  at: number,
  image: UploadedDocImage,
  transaction: Transaction = view.state.tr,
): boolean => {
  const { state } = view;
  const type = imageNodeOf(state);
  if (type === undefined || !view.editable) return false;
  const pos = insertPoint(state.doc, at, type) ?? state.doc.content.size;
  view.dispatch(
    transaction.insert(
      pos,
      type.create({ imageId: image.id, width: image.width, height: image.height }),
    ),
  );
  return true;
};

/**
 * Shows an uploaded image in the image block `blockId`, as a finished
 * Replace does: everything but the image stays, the block id (and so its
 * comments), size, caption and alternative text. False when there is no
 * such image block or the body does not edit.
 */
export const setUploadedImage = (
  view: PlacingView,
  blockId: string,
  image: UploadedDocImage,
): boolean => {
  const found = findBlock(view.state, blockId);
  if (found === null || found.node.type.name !== "docImage" || !view.editable) return false;
  view.dispatch(
    view.state.tr.setNodeMarkup(found.pos, undefined, {
      ...found.node.attrs,
      imageId: image.id,
      width: image.width,
      height: image.height,
    }),
  );
  return true;
};

/**
 * Whether an in-flight drag carries files: browsers leave `files` empty
 * during `dragover`, so we read `types` and `items` instead.
 */
const carriesFiles = (data: DataTransfer | null): boolean => {
  if (data === null) return false;
  if (Array.from(data.types ?? []).includes("Files")) return true;
  return Array.from(data.items ?? []).some((item) => item.kind === "file");
};

/** The files of a paste or drop, from `files` or, failing that, its file items. */
export const filesOf = (data: DataTransfer | null): ReadonlyArray<File> => {
  if (data === null) return [];
  const files = Array.from(data.files ?? []);
  if (files.length > 0) return files;
  return Array.from(data.items ?? []).flatMap((item) => {
    const file = item.kind === "file" ? item.getAsFile() : null;
    return file === null ? [] : [file];
  });
};

/**
 * Opens a file input for images; resolves with nothing when it is closed.
 * Each file is read only once its placeholder starts, so a refused one
 * shows why there rather than holding the others back.
 */
export const pickWithFileInput = (multiple = true): Promise<ReadonlyArray<Source>> =>
  new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = docImageAccept;
    input.multiple = multiple;
    input.addEventListener(
      "change",
      () => {
        const picked = Array.from(input.files ?? []);
        const chosen = multiple ? picked : picked.slice(0, 1);
        resolve(chosen.map(docImageUploadFileOf));
      },
      { once: true },
    );
    input.addEventListener("cancel", () => resolve([]), { once: true });
    input.click();
  });

/** Silences rejections on picked file promises that will not be uploaded. */
export const discardSources = (sources: ReadonlyArray<Source>) => {
  for (const source of sources) {
    if (source instanceof Promise) void source.catch(() => {});
  }
};

/** The app's picker when it has one, else a file input. */
export const pickImages = (
  adapter: DocImageAdapter | undefined,
  options?: { readonly multiple?: boolean },
): Promise<ReadonlyArray<Source>> =>
  (
    adapter?.pickImages?.({ multiple: options?.multiple ?? true }) ??
    pickWithFileInput(options?.multiple ?? true)
  ).catch(() => []);

const noUploads: UploadsState = { placeholders: [], decorations: DecorationSet.empty };

/** Maps each placeholder through `transaction`, then applies its meta. */
const nextPlaceholders = (
  previous: ReadonlyArray<Placeholder>,
  transaction: Transaction,
  meta: UploadMeta | null,
): ReadonlyArray<Placeholder> => {
  const { doc, mapping } = transaction;
  // An image put at a placeholder pushes the later ones after it (`assoc`
  // 1); the earlier ones at the same position stay before it, so images
  // keep their order whichever finishes first.
  const finishedIndex =
    meta !== null && "finished" in meta
      ? previous.findIndex((placeholder) => placeholder.id === meta.finished)
      : -1;
  const finishedAt = previous[finishedIndex]?.pos;
  const mapped = previous.flatMap((placeholder, index) => {
    if (meta !== null && "finished" in meta && placeholder.id === meta.finished) return [];
    if (meta !== null && "remove" in meta && meta.remove.includes(placeholder.id)) return [];
    const assoc = index < finishedIndex && placeholder.pos === finishedAt ? -1 : 1;
    return [{ id: placeholder.id, pos: blockBoundaryOf(doc, mapping.map(placeholder.pos, assoc)) }];
  });
  if (meta === null || !("add" in meta)) return mapped;
  return [...mapped, ...meta.add.map(({ id, pos }) => ({ id, pos: blockBoundaryOf(doc, pos) }))];
};

const decorationsOf = (
  doc: ProseMirrorNode,
  placeholders: ReadonlyArray<Placeholder>,
  controller: ImageUploadController,
): DecorationSet => {
  if (placeholders.length === 0) return DecorationSet.empty;
  const hosts = new Map(
    controller
      .getEntries()
      .flatMap((entry) => (entry.host === null ? [] : [[entry.id, entry.host] as const])),
  );
  return DecorationSet.create(
    doc,
    placeholders.flatMap(({ id, pos }) => {
      const host = hosts.get(id);
      if (host === undefined) return [];
      // The same `key` and host each time, so redrawing keeps the card's DOM.
      return [
        Decoration.widget(pos, () => host, {
          key: id,
          side: 1,
          ignoreSelection: true,
          stopEvent: () => true,
        }),
      ];
    }),
  );
};

const uploadsPlugin = (controller: ImageUploadController) =>
  new Plugin<UploadsState>({
    key: imageUploadsKey,
    state: {
      init: () => noUploads,
      apply: (transaction, previous, _old, state) => {
        const raw: unknown = transaction.getMeta(imageUploadsKey);
        const meta = isUploadMeta(raw) ? raw : null;
        if (meta === null && previous.placeholders.length === 0) return previous;
        if (meta === null && !transaction.docChanged) return previous;
        const placeholders = nextPlaceholders(previous.placeholders, transaction, meta);
        if (placeholders.length === 0) return noUploads;
        return { placeholders, decorations: decorationsOf(state.doc, placeholders, controller) };
      },
    },
    view: (editorView) => {
      controller.attach(editorView);
      return {
        destroy: () => {
          controller.detach(editorView);
        },
      };
    },
    props: {
      decorations: (state) => imageUploadsKey.getState(state)?.decorations,
      handlePaste: (view, event) => {
        if (!controller.canUpload()) return false;
        const data = event.clipboardData;
        // Text copied from a document often comes with a picture of itself: the text wins.
        if (data === null || (data.getData("text/plain") ?? "").trim() !== "") return false;
        const files = filesOf(data);
        if (files.length === 0) return false;
        controller.insert(view.state.selection.from, files.map(docImageUploadFileOf));
        return true;
      },
      handleDOMEvents: {
        dragenter: (view, event) => {
          if (view.dragging !== null || !carriesFiles(event.dataTransfer)) return false;
          // Stop ProseMirror's default dragenter handler from accepting files when uploads are off.
          return !controller.canUpload();
        },
        dragover: (view, event) => {
          if (view.dragging !== null || !carriesFiles(event.dataTransfer)) return false;
          // Stop ProseMirror's default dragover handler from accepting files when uploads are off.
          if (!controller.canUpload()) return true;
          event.preventDefault();
          if (event.dataTransfer !== null) {
            event.dataTransfer.dropEffect = "copy";
          }
          return true;
        },
        drop: (view, event) => {
          if (view.dragging !== null || !controller.canUpload()) return false;
          const files = filesOf(event.dataTransfer);
          if (files.length === 0) return false;
          event.preventDefault();
          const at =
            view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos ??
            view.state.selection.from;
          controller.insert(at, files.map(docImageUploadFileOf));
          return true;
        },
      },
    },
  });

/** The Tiptap extension around the uploads plugin. */
export const DocImageUploads = Extension.create<{ controller: ImageUploadController | null }>({
  name: "zekeDocImageUploads",
  addOptions: () => ({ controller: null }),
  addProseMirrorPlugins() {
    const { controller } = this.options;
    return controller === null ? [] : [uploadsPlugin(controller)];
  },
});
