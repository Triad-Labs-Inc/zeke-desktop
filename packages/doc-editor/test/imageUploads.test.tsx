import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { docYjsFragmentName } from "@zeke/doc-format";
import * as Y from "yjs";
import type {
  DocImageAdapter,
  DocImageUploadFile,
  DocImageUploadOptions,
  UploadedDocImage,
} from "../src/index.ts";
import { docImageUploadProblem } from "../src/index.ts";
import { docOf, paragraph, renderDocEditor, seededDoc, text } from "./helpers.tsx";
import {
  deferred,
  dragEvent,
  dragOver,
  drop,
  flush,
  imageBlock,
  imageId,
  nodesOf,
  paste,
  pngBytes,
  pngFile,
  replacementImageId,
  type Deferred,
} from "./mediaHelpers.ts";

const uploadedId = "0d9e8f7a-6b5c-4d3e-8f2a-1b0c9d8e7f6a";

type UploadImage = (
  file: DocImageUploadFile,
  options: DocImageUploadOptions,
) => Promise<UploadedDocImage>;

type PickImages = () => Promise<ReadonlyArray<DocImageUploadFile>>;

interface UploadCall {
  readonly file: DocImageUploadFile;
  readonly options: DocImageUploadOptions;
  readonly answer: Deferred<UploadedDocImage>;
}

const uploader = () => {
  const calls: UploadCall[] = [];
  const uploadImage = vi.fn<UploadImage>((file, options) => {
    const answer = deferred<UploadedDocImage>();
    calls.push({ file, options, answer });
    return answer.promise;
  });
  return { calls, uploadImage };
};

const adapterWith = (overrides: Partial<DocImageAdapter> = {}): DocImageAdapter => ({
  imageSrc: (id) => `https://images.example/${id}`,
  ...overrides,
});

const setup = async (doc: Y.Doc, overrides: Partial<DocImageAdapter> = {}) => {
  const upload = uploader();
  const imageAdapter = adapterWith({ uploadImage: upload.uploadImage, ...overrides });
  const view = renderDocEditor(doc, { mode: "edit", imageAdapter });
  await flush();
  return { ...view, ...upload, imageAdapter, user: userEvent.setup() };
};

const textDoc = () => seededDoc([paragraph(text("Kestrel Freight ships Fernhill orders"))]);

const placeholder = () => screen.queryByRole("group", { name: "Uploading image" });

const settle = async (call: UploadCall | undefined, image: UploadedDocImage) => {
  if (call === undefined) throw new Error("Nothing was uploaded.");
  call.answer.resolve(image);
  await flush();
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("checking an image before it uploads", () => {
  it("takes the four image kinds by their bytes and refuses the rest in plain words", () => {
    expect(docImageUploadProblem({ bytes: pngBytes() })).toBeNull();
    expect(docImageUploadProblem({ bytes: new Uint8Array() })).toBe("This file is empty.");
    expect(
      docImageUploadProblem({
        bytes: new TextEncoder().encode("<svg/>"),
        contentType: "image/png",
      }),
    ).toBe("Only PNG, JPEG, GIF and WebP images can go in a doc.");
    expect(docImageUploadProblem({ bytes: pngBytes(10_000, 10_000) })).toBe(
      "This image is too large to add (over 50 megapixels).",
    );
    const huge = new Uint8Array(25 * 1024 * 1024 + 1);
    huge.set(pngBytes());
    expect(docImageUploadProblem({ bytes: huge })).toBe("This image is over 25 MB.");
  });
});

describe("pasting an image", () => {
  it("shows a local placeholder, leaves the Y.Doc alone, and adds the image once uploaded", async () => {
    const ydoc = textDoc();
    const view = await setup(ydoc);
    const before = docOf(ydoc);
    act(() => {
      view.editor().commands.focus("end");
    });
    const event = paste(view.body(), { files: [pngFile()] });
    expect(event.defaultPrevented).toBe(true);
    await flush();

    expect(placeholder()).toBeTruthy();
    expect(docOf(ydoc)).toEqual(before);
    const [call] = view.calls;
    expect(call?.file).toMatchObject({ name: "kestrel-van.png", contentType: "image/png" });
    expect(call?.file.bytes).toEqual(pngBytes());

    const bar = screen.getByRole("progressbar", { name: "Upload progress" });
    expect(bar.getAttribute("data-indeterminate")).toBe("");
    act(() => call?.options.onProgress?.(0.42));
    expect(bar.getAttribute("aria-valuenow")).toBe("42");
    expect(bar.getAttribute("data-indeterminate")).toBeNull();
    expect(docOf(ydoc)).toEqual(before);

    await settle(call, { id: uploadedId, width: 64, height: 48 });
    expect(placeholder()).toBeNull();
    const images = nodesOf(view.editor(), "docImage");
    expect(images).toHaveLength(1);
    expect(images[0]?.attrs).toMatchObject({ imageId: uploadedId, width: 64, height: 48 });
    expect(images[0]?.attrs["blockId"]).toEqual(expect.any(String));
    expect(docOf(ydoc).content?.map((node) => node.type)).toEqual(["paragraph", "docImage"]);
  });

  it("lets plain text through even when the clipboard holds a picture of it", async () => {
    const ydoc = new Y.Doc();
    const view = await setup(ydoc);
    act(() => {
      view.editor().commands.focus("end");
    });
    paste(view.body(), { text: "Kestrel", files: [pngFile()] });
    await flush();
    expect(view.uploadImage).not.toHaveBeenCalled();
    expect(placeholder()).toBeNull();
    expect(view.body().textContent).toBe("Kestrel");
  });

  it("is not offered without an uploader, or to someone who cannot edit", async () => {
    const ydoc = textDoc();
    const view = renderDocEditor(ydoc, { mode: "edit", imageAdapter: adapterWith() });
    await flush();
    paste(view.body(), { files: [pngFile()] });
    await flush();
    expect(placeholder()).toBeNull();

    const upload = uploader();
    act(() =>
      view.rerender({
        mode: "comment",
        imageAdapter: adapterWith({ uploadImage: upload.uploadImage }),
      }),
    );
    paste(view.body(), { files: [pngFile()] });
    await flush();
    expect(upload.uploadImage).not.toHaveBeenCalled();
    expect(placeholder()).toBeNull();
  });
});

describe("refusing a file before reading it", () => {
  it("refuses a file over 25 MB without reading its bytes", async () => {
    const view = await setup(textDoc());
    const huge = pngFile("huge.png");
    Object.defineProperty(huge, "size", { value: 25 * 1024 * 1024 + 1 });
    const read = vi.spyOn(huge, "arrayBuffer");
    paste(view.body(), { files: [huge] });
    await flush();
    const failed = screen.getByRole("group", { name: "Image didn’t upload" });
    expect(within(failed).getByText("This image is over 25 MB.")).toBeTruthy();
    expect(read).not.toHaveBeenCalled();
    expect(view.uploadImage).not.toHaveBeenCalled();
  });

  it("refuses a file whose type is not an image without reading its bytes", async () => {
    const view = await setup(textDoc());
    const video = new File(["not a picture"], "kestrel.mp4", { type: "video/mp4" });
    const read = vi.spyOn(video, "arrayBuffer");
    drop(view.body(), [video]);
    await flush();
    const failed = screen.getByRole("group", { name: "Image didn’t upload" });
    expect(
      within(failed).getByText("Only PNG, JPEG, GIF and WebP images can go in a doc."),
    ).toBeTruthy();
    expect(read).not.toHaveBeenCalled();
    expect(view.uploadImage).not.toHaveBeenCalled();
  });

  it("reads a file with no type or a generic one, and judges it by its bytes", async () => {
    const view = await setup(textDoc());
    const untyped = new File([new Uint8Array(pngBytes())], "bay", {
      type: "application/octet-stream",
    });
    paste(view.body(), { files: [untyped] });
    await flush();
    expect(view.uploadImage).toHaveBeenCalledTimes(1);
  });
});

describe("dropping an image", () => {
  it("accepts a file dragover with dropEffect copy only when uploading is allowed", async () => {
    const view = await setup(textDoc());

    const fileOver = dragOver(view.body(), ["Files"]);
    expect(fileOver.event.defaultPrevented).toBe(true);
    expect(fileOver.dataTransfer.dropEffect).toBe("copy");

    // Text drags are left to ProseMirror's own dragover handler without touching dropEffect.
    const textOver = dragOver(view.body(), ["text/plain"]);
    expect(textOver.dataTransfer.dropEffect).toBe("none");

    // An internal ProseMirror drag (even with "Files" in types) is not hijacked.
    const pmView = view.editor().view;
    pmView.dragging = { slice: pmView.state.doc.slice(0, 0), move: true };
    const internalOver = dragOver(view.body(), ["Files"]);
    expect(internalOver.dataTransfer.dropEffect).toBe("none");
    drop(view.body(), [pngFile()]);
    await flush();
    expect(view.uploadImage).not.toHaveBeenCalled();
    pmView.dragging = null;

    act(() => view.rerender({ mode: "comment", imageAdapter: view.imageAdapter }));
    const commentOver = dragOver(view.body(), ["Files"]);
    expect(commentOver.event.defaultPrevented).toBe(false);
    expect(commentOver.dataTransfer.dropEffect).toBe("none");

    // Calling uploadImages with a refused File while non-editable stays quiet (no rejection).
    const refused = new File(["nope"], "doc.pdf", { type: "application/pdf" });
    act(() => view.handle.current?.uploadImages([refused]));
    await flush();
    expect(view.uploadImage).not.toHaveBeenCalled();

    act(() => view.rerender({ mode: "edit", imageAdapter: adapterWith() }));
    const noUploaderEnter = dragEvent("dragenter", view.body(), ["Files"]);
    expect(noUploaderEnter.event.defaultPrevented).toBe(false);
    const noUploaderOver = dragOver(view.body(), ["Files"]);
    expect(noUploaderOver.event.defaultPrevented).toBe(false);
    expect(noUploaderOver.dataTransfer.dropEffect).toBe("none");
  });

  it("uploads it where it was dropped", async () => {
    const ydoc = seededDoc([paragraph(text("First")), paragraph(text("Second"))]);
    const view = await setup(ydoc);
    // jsdom does no layout: say the drop landed in "Second".
    vi.spyOn(view.editor().view, "posAtCoords").mockReturnValue({
      pos: 12,
      inside: -1,
      affinity: 0,
    });
    const event = drop(view.body(), [pngFile()]);
    expect(event.defaultPrevented).toBe(true);
    await flush();
    expect(placeholder()).toBeTruthy();
    await settle(view.calls[0], { id: uploadedId, width: 64, height: 48 });
    expect(docOf(ydoc).content?.map((node) => node.type)).toEqual([
      "paragraph",
      "paragraph",
      "docImage",
    ]);
  });
});

describe("while others edit", () => {
  it("keeps the placeholder when a collaborator edits the next block, and inserts cleanly", async () => {
    const ydoc = seededDoc([paragraph(text("First")), paragraph(text("Second"))]);
    const view = await setup(ydoc);
    act(() => {
      // The end of "First": the placeholder stands between the two blocks.
      view.editor().commands.focus(6);
    });
    act(() => view.handle.current?.uploadImages([{ bytes: pngBytes() }]));
    await flush();
    expect(placeholder()).toBeTruthy();

    // Another window's edit to "Second": y-tiptap replaces that whole block.
    act(() => {
      ydoc.transact(() => {
        const second = ydoc.getXmlFragment(docYjsFragmentName).get(1);
        const words = second instanceof Y.XmlElement ? second.get(0) : null;
        if (!(words instanceof Y.XmlText)) throw new Error("No text in the second block.");
        words.insert(0, "Remote ");
      }, "another window");
    });
    await flush();
    expect(view.body().textContent).toContain("Remote Second");
    expect(placeholder()).toBeTruthy();
    expect(view.body().querySelector(".zeke-doc-upload")).not.toBeNull();

    await settle(view.calls[0], { id: uploadedId, width: 64, height: 48 });
    expect(placeholder()).toBeNull();
    const blocks = docOf(ydoc).content ?? [];
    expect(blocks.map((node) => node.type)).toEqual(["paragraph", "docImage", "paragraph"]);
    expect(blocks[0]).toEqual(paragraph(text("First")));
    expect(blocks[1]?.attrs).toMatchObject({ imageId: uploadedId });
    expect(blocks[2]).toEqual(paragraph(text("Remote Second")));
  });

  it("keeps images in the order they were added, whichever finishes first", async () => {
    const ydoc = seededDoc([paragraph(text("First"))]);
    const view = await setup(ydoc);
    act(() => {
      view.editor().commands.focus("end");
    });
    act(() => view.handle.current?.uploadImages([{ bytes: pngBytes() }, pngFile()]));
    await flush();
    await settle(view.calls[1], { id: imageId, width: 64, height: 48 });
    expect(screen.getAllByRole("group", { name: "Uploading image" })).toHaveLength(1);
    await settle(view.calls[0], { id: uploadedId, width: 64, height: 48 });
    expect(
      nodesOf(view.editor(), "docImage").map((node): unknown => node.attrs["imageId"]),
    ).toEqual([uploadedId, imageId]);
  });
});

describe("cancelling and failing", () => {
  it("Cancel aborts the upload and leaves nothing behind", async () => {
    const ydoc = textDoc();
    const view = await setup(ydoc);
    const before = docOf(ydoc);
    paste(view.body(), { files: [pngFile()] });
    await flush();
    const [call] = view.calls;
    await view.user.click(
      within(placeholder() ?? document.body).getByRole("button", { name: "Cancel" }),
    );
    expect(call?.options.signal.aborted).toBe(true);
    expect(placeholder()).toBeNull();
    expect(view.container.querySelector(".zeke-doc-upload")).toBeNull();

    // An answer after Cancel adds nothing.
    await settle(call, { id: uploadedId, width: 64, height: 48 });
    expect(docOf(ydoc)).toEqual(before);
  });

  it("refuses a file that is not an image without uploading it, and × dismisses it", async () => {
    const ydoc = textDoc();
    const view = await setup(ydoc);
    const notes = new File(["Fernhill notes"], "notes.png", { type: "image/png" });
    paste(view.body(), { files: [notes] });
    await flush();
    const failed = screen.getByRole("group", { name: "Image didn’t upload" });
    expect(
      within(failed).getByText("Only PNG, JPEG, GIF and WebP images can go in a doc."),
    ).toBeTruthy();
    expect(within(failed).queryByRole("button", { name: "Retry" })).toBeNull();
    expect(view.uploadImage).not.toHaveBeenCalled();
    await view.user.click(within(failed).getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("group", { name: "Image didn’t upload" })).toBeNull();
    expect(nodesOf(view.editor(), "docImage")).toHaveLength(0);
  });

  it("shows the server's reason quietly, and Retry uploads again", async () => {
    const ydoc = textDoc();
    const view = await setup(ydoc);
    paste(view.body(), { files: [pngFile()] });
    await flush();
    view.calls[0]?.answer.reject(new Error("This workspace has no room left for files."));
    await flush();
    const failed = screen.getByRole("group", { name: "Image didn’t upload" });
    expect(within(failed).getByText("This workspace has no room left for files.")).toBeTruthy();
    expect(nodesOf(view.editor(), "docImage")).toHaveLength(0);

    await view.user.click(within(failed).getByRole("button", { name: "Retry" }));
    expect(view.uploadImage).toHaveBeenCalledTimes(2);
    expect(placeholder()).toBeTruthy();
    await settle(view.calls[1], { id: uploadedId, width: 64, height: 48 });
    expect(nodesOf(view.editor(), "docImage")).toHaveLength(1);
  });

  it("ends uploads and failures when the body stops editing, revoking their previews", async () => {
    const created: string[] = [];
    const revoked: string[] = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      const address = `blob:preview-${created.length}`;
      created.push(address);
      return address;
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation((address) => {
      revoked.push(address);
    });
    const ydoc = textDoc();
    const view = await setup(ydoc);
    paste(view.body(), { files: [pngFile()] });
    paste(view.body(), { files: [pngFile("bay.png")] });
    await flush();
    view.calls[1]?.answer.reject(new Error("No room left."));
    await flush();
    expect(placeholder()).toBeTruthy();
    expect(screen.getByRole("group", { name: "Image didn’t upload" })).toBeTruthy();

    act(() => view.rerender({ mode: "comment", imageAdapter: view.imageAdapter }));
    await flush();
    expect(view.calls[0]?.options.signal.aborted).toBe(true);
    expect(placeholder()).toBeNull();
    expect(screen.queryByRole("group", { name: "Image didn’t upload" })).toBeNull();
    expect(view.container.querySelector(".zeke-doc-upload")).toBeNull();
    expect(created).toHaveLength(2);
    expect(revoked.toSorted()).toEqual(created.toSorted());

    // An answer after that adds nothing.
    await settle(view.calls[0], { id: uploadedId, width: 64, height: 48 });
    expect(nodesOf(view.editor(), "docImage")).toHaveLength(0);
  });

  it("aborts uploads still going when the editor goes", async () => {
    const view = await setup(textDoc());
    paste(view.body(), { files: [pngFile()] });
    await flush();
    view.unmount();
    expect(view.calls[0]?.options.signal.aborted).toBe(true);
  });
});

const typeSlash = async (view: Awaited<ReturnType<typeof setup>>, query: string) => {
  await view.user.click(view.body());
  act(() => {
    view.editor().commands.focus("end");
  });
  await view.user.keyboard(query);
};

describe("the /image command", () => {
  it("offers Image with its hint, picks, and uploads in place of the /query", async () => {
    const pickImages = vi.fn<PickImages>(async () => [{ bytes: pngBytes(), name: "bay.png" }]);
    const ydoc = new Y.Doc();
    const view = await setup(ydoc, { pickImages });
    await typeSlash(view, "/ima");
    const option = screen.getByRole("option", { name: /Image/ });
    expect(within(option).getByText("Or paste or drag an image in")).toBeTruthy();
    await view.user.keyboard("{Enter}");
    await flush();
    expect(pickImages).toHaveBeenCalledTimes(1);
    expect(pickImages).toHaveBeenCalledWith({ multiple: true });
    expect(view.body().textContent).not.toContain("/ima");
    expect(placeholder()).toBeTruthy();
    await settle(view.calls[0], { id: uploadedId, width: 64, height: 48 });
    expect(docOf(ydoc).content?.map((node) => node.type)).toEqual(["docImage", "paragraph"]);
  });

  it("is not offered without an uploader", async () => {
    const view = renderDocEditor(new Y.Doc(), { mode: "edit", imageAdapter: adapterWith() });
    const user = userEvent.setup();
    await user.click(view.body());
    await user.keyboard("/");
    expect(screen.queryByRole("option", { name: /^Image/ })).toBeNull();
  });
});

const replaceableDoc = () =>
  seededDoc([
    paragraph(text("Fernhill")),
    imageBlock({ caption: "Bay 4", alt: "A van", align: "left", widthPercent: 45 }),
  ]);

describe("replacing an image", () => {
  it("swaps the image only, keeping its block id, size, alignment, caption and alt", async () => {
    const pickImages = vi.fn<PickImages>(async () => [{ bytes: pngBytes(320, 200) }]);
    const view = await setup(replaceableDoc(), { pickImages });
    await view.user.click(screen.getByRole("button", { name: "More actions" }));
    await view.user.click(screen.getByRole("menuitem", { name: "Replace image" }));
    await flush();
    expect(screen.getByRole("group", { name: "Replacing image" })).toBeTruthy();
    // The app's picker is told only one image is wanted.
    expect(pickImages).toHaveBeenCalledWith({ multiple: false });
    expect(nodesOf(view.editor(), "docImage")[0]?.attrs["imageId"]).toBe(imageId);

    await settle(view.calls[0], { id: replacementImageId, width: 320, height: 200 });
    expect(screen.queryByRole("group", { name: "Replacing image" })).toBeNull();
    expect(nodesOf(view.editor(), "docImage")[0]?.attrs).toEqual({
      blockId: "img-1",
      imageId: replacementImageId,
      width: 320,
      height: 200,
      widthPercent: 45,
      align: "left",
      caption: "Bay 4",
      alt: "A van",
    });
  });

  it("replaces and uploads from the handle, for the iPhone's sheet and keyboard bar", async () => {
    const view = await setup(replaceableDoc());
    act(() => view.handle.current?.replaceImage("img-1", { bytes: pngBytes() }));
    await flush();
    await settle(view.calls[0], { id: replacementImageId, width: 64, height: 48 });
    expect(nodesOf(view.editor(), "docImage")[0]?.attrs["imageId"]).toBe(replacementImageId);

    act(() => {
      view.editor().commands.focus("start");
    });
    act(() => view.handle.current?.uploadImages([{ bytes: pngBytes() }, pngFile()]));
    await flush();
    expect(screen.getAllByRole("group", { name: "Uploading image" })).toHaveLength(2);
    await settle(view.calls[1], { id: uploadedId, width: 64, height: 48 });
    await settle(view.calls[2], { id: imageId, width: 64, height: 48 });
    expect(
      nodesOf(view.editor(), "docImage").map((node): unknown => node.attrs["imageId"]),
    ).toEqual([uploadedId, imageId, replacementImageId]);
  });
});
