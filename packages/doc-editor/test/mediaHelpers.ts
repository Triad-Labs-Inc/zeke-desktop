import { act } from "@testing-library/react";
import type { Editor, JSONContent } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";

export const imageId = "5f0c6a7e-8a3b-4c51-9b7e-2d4f1e6a9c10";
export const replacementImageId = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";

export const imageBlock = (attrs: Record<string, unknown> = {}): JSONContent => ({
  type: "docImage",
  attrs: { blockId: "img-1", imageId, width: 800, height: 600, ...attrs },
});

/** Lets node views (portalled after a microtask) and settled promises render. */
export const flush = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

/** The nodes of type `name` in the editor, with their attributes (block ids included). */
export const nodesOf = (editor: Editor, name: string): ProseMirrorNode[] => {
  const found: ProseMirrorNode[] = [];
  editor.state.doc.descendants((node) => {
    if (node.type.name === name) found.push(node);
    return true;
  });
  return found;
};

/** A PNG's signature and IHDR chunk: enough for its kind and size to be read. */
export const pngBytes = (width = 64, height = 48): Uint8Array => {
  const bytes = new Uint8Array(33);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  bytes.set([8, 6, 0, 0, 0], 24);
  return bytes;
};

export const pngFile = (name = "kestrel-van.png", width = 64, height = 48) =>
  new File([new Uint8Array(pngBytes(width, height))], name, { type: "image/png" });

export interface Deferred<A> {
  readonly promise: Promise<A>;
  readonly resolve: (value: A) => void;
  readonly reject: (error: unknown) => void;
}

export const deferred = <A>(): Deferred<A> => {
  const { promise, resolve, reject } = Promise.withResolvers<A>();
  return { promise, resolve, reject };
};

interface FakeTransfer {
  readonly text?: string;
  readonly files?: ReadonlyArray<File>;
}

const transferOf = ({ text = "", files = [] }: FakeTransfer) => ({
  getData: (type: string) => (type === "text/plain" ? text : ""),
  files,
  items: [],
  types: [...(text === "" ? [] : ["text/plain"]), ...(files.length === 0 ? [] : ["Files"])],
});

/** A paste on `target` as a browser sends it; jsdom has no ClipboardEvent or DataTransfer. */
export const paste = (target: Element, transfer: FakeTransfer) => {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: transferOf(transfer) });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
};

/** A drop of files on `target`. */
export const drop = (target: Element, files: ReadonlyArray<File>) => {
  const event = new MouseEvent("drop", { bubbles: true, cancelable: true, clientX: 4, clientY: 4 });
  Object.defineProperty(event, "dataTransfer", { value: transferOf({ files }) });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
};

/**
 * A `dragover` (or `dragenter`) on `target`, as Chromium sends it: `files`
 * stays empty until drop, so only `types` (and `dropEffect`) are present.
 */
export const dragEvent = (
  kind: "dragenter" | "dragover",
  target: Element,
  types: ReadonlyArray<string> = ["Files"],
  initialDropEffect = "none",
) => {
  const event = new MouseEvent(kind, {
    bubbles: true,
    cancelable: true,
    clientX: 4,
    clientY: 4,
  });
  const dataTransfer = {
    getData: () => "",
    files: [] as ReadonlyArray<File>,
    items: [],
    types,
    dropEffect: initialDropEffect,
  };
  Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
  act(() => {
    target.dispatchEvent(event);
  });
  return { event, dataTransfer };
};

export const dragOver = (
  target: Element,
  types: ReadonlyArray<string> = ["Files"],
  initialDropEffect = "none",
) => dragEvent("dragover", target, types, initialDropEffect);
