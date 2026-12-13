import { Extension } from "@tiptap/core";
import { Fragment, Slice } from "@tiptap/pm/model";
import { Plugin, PluginKey, type EditorState } from "@tiptap/pm/state";
import { dropPoint, insertPoint } from "@tiptap/pm/transform";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import {
  docImageContentTypeOf,
  docImageKindOf,
  docImageMaxBytes,
  docImageMaxPixels,
  docImageMaxSide,
} from "@zeke/shared/docImageRules";
import { imageSizeOf } from "@zeke/shared/imageSizes";
import { findBlock } from "./mediaCommands.ts";
import {
  docImageUploadFileOf,
  type DocImageAdapter,
  type DocImageUploadFile,
  type UploadedDocImage,
} from "./mediaTypes.ts";

/**
 * Images on their way into a doc. Nothing reaches the `Y.Doc` until the
 * server has the image: while it uploads, or after it failed, the block
 * is a widget decoration this window alone draws (a placeholder with a
 * progress bar, Cancel, or Retry), so the others never see a block whose
 * image does not exist. Only `uploadImage`'s answer becomes a `docImage`,
 * inserted where the placeholder has moved to by then.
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

/**
 * Why `file` cannot go in a doc, in plain words, or `null` when it can:
 * the server's own limits, checked here first so a refused image never
 * leaves the machine. The kind is read from the bytes, never the name.
 */
export const docImageUploadProblem = (file: DocImageUploadFile): string | null => {
  if (file.bytes.length === 0) return uploadMessages.empty;
  if (file.bytes.length > docImageMaxBytes) return uploadMessages.tooBig;
  if (docImageKindOf(file.bytes) === null) return uploadMessages.unsupported;
  const size = imageSizeOf(file.bytes);
  if (size === null) return uploadMessages.unreadable;
  if (
    size.width > docImageMaxSide ||
    size.height > docImageMaxSide ||
    size.width * size.height > docImageMaxPixels
  ) {
    return uploadMessages.tooManyPixels;
  }
  return null;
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

type Source = DocImageUploadFile | Promise<DocImageUploadFile>;

interface UploadRecord {
  entry: UploadEntry;
  readonly source: Source;
  file: DocImageUploadFile | null;
  abort: AbortController | null;
}

type UploadMeta =
  | { readonly add: ReadonlyArray<{ readonly id: string; readonly pos: number }> }
  | { readonly remove: ReadonlyArray<string> };

const isUploadMeta = (value: unknown): value is UploadMeta =>
  typeof value === "object" && value !== null && ("add" in value || "remove" in value);

export const imageUploadsKey = new PluginKey<DecorationSet>("zekeDocImageUploads");

export interface ImageUploadController {
  readonly getEntries: () => ReadonlyArray<UploadEntry>;
  readonly subscribe: (listener: () => void) => () => void;
  /** Placeholders for `sources` at the block position nearest `pos`, uploaded in order. */
  readonly insert: (pos: number, sources: ReadonlyArray<Source>) => void;
  /** Uploads `source` as the new image of the image block `blockId`. */
  readonly replace: (blockId: string, source: Source) => void;
  readonly retry: (id: string) => void;
  /** Cancels an upload, or dismisses a failed one: the entry and its placeholder go. */
  readonly remove: (id: string) => void;
  /** Whether new images may be added now: the body edits and an uploader is given. */
  readonly canUpload: () => boolean;
  readonly attach: (view: EditorView) => void;
  /** Ends every upload: the view went (the editor was destroyed). */
  readonly detach: (view: EditorView) => void;
}

// A widget's spec, typed: ProseMirror hands it over as `any`.
const uploadSpecIs =
  (test: (uploadId: string) => boolean) => (spec: Readonly<Record<string, unknown>>) => {
    const uploadId = spec["uploadId"];
    return typeof uploadId === "string" && test(uploadId);
  };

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

/** Where the placeholder `id` stands now, mapped through every change since it was added. */
const placeholderPos = (state: EditorState, id: string): number | null =>
  imageUploadsKey.getState(state)?.find(
    undefined,
    undefined,
    uploadSpecIs((uploadId) => uploadId === id),
  )[0]?.from ?? null;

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
    const imageAttrs = { imageId: uploaded.id, width: uploaded.width, height: uploaded.height };
    if (record.entry.target.kind === "replace") {
      const found = findBlock(state, record.entry.target.blockId);
      drop(id);
      if (found === null || found.node.type.name !== "docImage" || !current.editable) return;
      // Everything but the image stays: the block id (and so its comments), size, caption, alt.
      current.dispatch(
        state.tr.setNodeMarkup(found.pos, undefined, { ...found.node.attrs, ...imageAttrs }),
      );
      return;
    }
    const at = placeholderPos(state, id);
    drop(id);
    const type = imageNodeOf(state);
    const transaction = state.tr.setMeta(imageUploadsKey, { remove: [id] } satisfies UploadMeta);
    if (at !== null && type !== undefined && current.editable) {
      const pos = insertPoint(state.doc, at, type) ?? state.doc.content.size;
      transaction.insert(pos, type.create(imageAttrs));
    }
    current.dispatch(transaction);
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
      } catch {
        fail(uploadMessages.unreadable, false);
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

  return {
    getEntries: () => entries,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    insert: (pos, sources) => {
      if (view === null || sources.length === 0) return;
      const at = imageInsertPosOf(view.state, pos);
      const ids = sources.map((source) => add({ kind: "insert" }, source));
      publish();
      dispatchMeta({ add: ids.map((id) => ({ id, pos: at })) });
      for (const id of ids) void run(id);
    },
    replace: (blockId, source) => {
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
      void run(id);
    },
    remove: (id) => {
      const record = drop(id);
      if (record?.entry.target.kind === "insert") dispatchMeta({ remove: [id] });
    },
    canUpload: () => view !== null && view.editable && getAdapter()?.uploadImage !== undefined,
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

/** Opens a file input for images; resolves with nothing when it is closed. */
export const pickWithFileInput = (): Promise<ReadonlyArray<DocImageUploadFile>> =>
  new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = docImageAccept;
    input.multiple = true;
    input.addEventListener(
      "change",
      () => {
        resolve(Promise.all(Array.from(input.files ?? []).map(docImageUploadFileOf)));
      },
      { once: true },
    );
    input.addEventListener("cancel", () => resolve([]), { once: true });
    input.click();
  });

/** The app's picker when it has one, else a file input. */
export const pickImages = (
  adapter: DocImageAdapter | undefined,
): Promise<ReadonlyArray<DocImageUploadFile>> =>
  (adapter?.pickImages?.() ?? pickWithFileInput()).catch(() => []);

const uploadsPlugin = (controller: ImageUploadController) =>
  new Plugin<DecorationSet>({
    key: imageUploadsKey,
    state: {
      init: () => DecorationSet.empty,
      apply: (transaction, previous, _old, state) => {
        let set = previous.map(transaction.mapping, transaction.doc);
        const meta: unknown = transaction.getMeta(imageUploadsKey);
        if (!isUploadMeta(meta)) return set;
        if ("remove" in meta) {
          const gone = new Set(meta.remove);
          return set.remove(
            set.find(
              undefined,
              undefined,
              uploadSpecIs((uploadId) => gone.has(uploadId)),
            ),
          );
        }
        const hosts = new Map(
          controller
            .getEntries()
            .flatMap((entry) => (entry.host === null ? [] : [[entry.id, entry.host] as const])),
        );
        const widgets = meta.add.flatMap(({ id, pos }) => {
          const host = hosts.get(id);
          if (host === undefined) return [];
          // `side: 1` keeps later placeholders after an image put where they stood.
          return [
            Decoration.widget(Math.min(pos, state.doc.content.size), () => host, {
              key: id,
              uploadId: id,
              side: 1,
              ignoreSelection: true,
              stopEvent: () => true,
            }),
          ];
        });
        set = set.add(state.doc, widgets);
        return set;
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
      decorations: (state) => imageUploadsKey.getState(state),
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
        drop: (view, event) => {
          if (!controller.canUpload()) return false;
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
