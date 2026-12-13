import { act, fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DocBlockCommentTarget, DocImageAdapter, DocImageViewInfo } from "../src/index.ts";
import { paragraph, renderDocEditor, seededDoc, text } from "./helpers.tsx";
import { flush, imageBlock, imageId, nodesOf, replacementImageId } from "./mediaHelpers.ts";

const imageDoc = (attrs: Record<string, unknown> = {}) =>
  seededDoc([
    paragraph(text("Fernhill weekly notes")),
    imageBlock(attrs),
    paragraph(text("After")),
  ]);

const srcOf = (id: string) => `zeke-file://doc-image/acct/ws/doc/${id}`;

const adapterWith = (overrides: Partial<DocImageAdapter> = {}): DocImageAdapter => ({
  imageSrc: srcOf,
  ...overrides,
});

const setup = async (
  props: Parameters<typeof renderDocEditor>[1],
  attrs: Record<string, unknown> = {},
) => {
  const ydoc = imageDoc(attrs);
  const view = renderDocEditor(ydoc, { imageAdapter: adapterWith(), ...props });
  await flush();
  return { ydoc, ...view, user: userEvent.setup() };
};

const imageAttrs = (view: { editor: () => Parameters<typeof nodesOf>[0] }) =>
  nodesOf(view.editor(), "docImage")[0]?.attrs ?? {};

const figure = (container: HTMLElement) => {
  const element = container.querySelector(".zeke-doc-image");
  if (!(element instanceof HTMLElement)) throw new Error("No image block.");
  return element;
};

const imageElement = (container: HTMLElement) => {
  const element = container.querySelector(".zeke-doc-image__img");
  if (!(element instanceof HTMLImageElement)) throw new Error("No image.");
  return element;
};

const openMore = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(screen.getByRole("button", { name: "More actions" }));
  return screen.getByRole("menu", { name: "More image actions" });
};

const menuLabels = () => screen.queryAllByRole("menuitem").map((item) => item.textContent ?? "");

afterEach(() => {
  vi.restoreAllMocks();
});

describe("drawing an image", () => {
  it("draws the adapter's address with its block id, alignment, width and caption", async () => {
    const { container } = await setup(
      { mode: "view" },
      { align: "right", widthPercent: 55, caption: "The Kestrel van", alt: "A white van" },
    );
    const block = figure(container);
    expect(block.getAttribute("data-block-id")).toBe("img-1");
    expect(block.getAttribute("data-align")).toBe("right");
    const image = imageElement(container);
    expect(image.getAttribute("src")).toBe(srcOf(imageId));
    expect(image.alt).toBe("A white van");
    expect(container.querySelector<HTMLElement>(".zeke-doc-image__frame")?.style.width).toBe("55%");
    expect(within(block).getByText("The Kestrel van").tagName).toBe("FIGCAPTION");
  });

  it("draws at its natural width up to the text's when no width is stored", async () => {
    const { container } = await setup({ mode: "view" });
    const frame = container.querySelector<HTMLElement>(".zeke-doc-image__frame");
    expect(frame?.style.width).toBe("800px");
    expect(frame?.style.maxWidth).toBe("100%");
  });

  it("follows a source the adapter learns later", async () => {
    let known: string | null = null;
    const listeners = new Set<() => void>();
    const imageAdapter: DocImageAdapter = {
      imageSrc: () => known,
      subscribeImageSrc: (_id, onChange) => {
        listeners.add(onChange);
        return () => listeners.delete(onChange);
      },
    };
    const { container } = await setup({ mode: "view", imageAdapter });
    expect(container.querySelector(".zeke-doc-image__img")).toBeNull();
    expect(screen.getByLabelText("Loading image")).toBeTruthy();
    act(() => {
      known = "data:image/png;base64,AAAA";
      for (const listener of listeners) listener();
    });
    expect(imageElement(container).getAttribute("src")).toBe("data:image/png;base64,AAAA");
  });

  it("shows a calm fallback when the image does not load, and Retry asks again", async () => {
    const { container, user } = await setup({ mode: "view" });
    fireEvent.error(imageElement(container));
    expect(screen.getByText("This image didn’t load.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(imageElement(container).getAttribute("src")).toBe(`${srcOf(imageId)}?attempt=2`);
  });

  it("retries a failed data: image by remounting it cleanly", async () => {
    const dataUrl = "data:image/png;base64,AAAA";
    const imageAdapter: DocImageAdapter = { imageSrc: () => dataUrl };
    const { container, user } = await setup({ mode: "view", imageAdapter });
    fireEvent.error(imageElement(container));
    expect(screen.getByText("This image didn’t load.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(screen.queryByText("This image didn’t load.")).toBeNull();
    expect(imageElement(container).getAttribute("src")).toBe(dataUrl);
  });
});

describe("the floating toolbar", () => {
  it("aligns the image in the Y.Doc", async () => {
    const view = await setup({ mode: "edit" });
    await view.user.click(screen.getByRole("button", { name: "Align left" }));
    expect(imageAttrs(view)["align"]).toBe("left");
    expect(screen.getByRole("button", { name: "Align left" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    await view.user.click(screen.getByRole("button", { name: "Align right" }));
    expect(imageAttrs(view)["align"]).toBe("right");
    expect(figure(view.container).getAttribute("data-align")).toBe("right");
  });

  it("writes a caption on Enter and drops it on Escape", async () => {
    const view = await setup({ mode: "edit" });
    await view.user.click(screen.getByRole("button", { name: "Caption" }));
    const input = screen.getByRole("textbox", { name: "Caption" });
    expect(document.activeElement).toBe(input);
    await view.user.type(input, "  Loading bay at Fernhill  {Enter}");
    expect(imageAttrs(view)["caption"]).toBe("Loading bay at Fernhill");
    expect(nodesOf(view.editor(), "docImage")).toHaveLength(1);

    const again = screen.getByRole("textbox", { name: "Caption" });
    await view.user.click(again);
    await view.user.type(again, " extra{Backspace}{Backspace}{Escape}");
    expect(imageAttrs(view)["caption"]).toBe("Loading bay at Fernhill");
    // Backspace in the caption never reaches the editor: the block is still there.
    expect(nodesOf(view.editor(), "docImage")).toHaveLength(1);
  });

  it("sets the alternative text from the overflow menu", async () => {
    const view = await setup({ mode: "edit" });
    await openMore(view.user);
    await view.user.click(screen.getByRole("menuitem", { name: "Alt text" }));
    await view.user.type(screen.getByRole("textbox", { name: "Alt text" }), "A white van{Enter}");
    expect(imageAttrs(view)["alt"]).toBe("A white van");
    expect(imageElement(view.container).alt).toBe("A white van");
  });

  it("resets the size, duplicates with a fresh block id, and deletes undoably", async () => {
    const view = await setup({ mode: "edit" }, { widthPercent: 40 });
    await openMore(view.user);
    expect(menuLabels()).toEqual(["Alt text", "Reset size", "Duplicate", "Delete"]);
    await view.user.click(screen.getByRole("menuitem", { name: "Reset size" }));
    expect(imageAttrs(view)["widthPercent"]).toBeNull();

    await openMore(view.user);
    expect(menuLabels()).not.toContain("Reset size");
    await view.user.click(screen.getByRole("menuitem", { name: "Duplicate" }));
    const images = nodesOf(view.editor(), "docImage");
    expect(images).toHaveLength(2);
    expect(images[0]?.attrs["blockId"]).toBe("img-1");
    expect(images[1]?.attrs["blockId"]).toEqual(expect.any(String));
    expect(images[1]?.attrs["blockId"]).not.toBe("img-1");
    expect(images[1]?.attrs["imageId"]).toBe(imageId);

    act(() => {
      view.editor().commands.undo();
    });
    expect(nodesOf(view.editor(), "docImage")).toHaveLength(1);

    await flush();
    const more = screen.getAllByRole("button", { name: "More actions" })[0];
    if (more === undefined) throw new Error("No overflow button.");
    await view.user.click(more);
    await view.user.click(screen.getByRole("menuitem", { name: "Delete" }));
    expect(nodesOf(view.editor(), "docImage")).toHaveLength(0);
    act(() => {
      view.editor().commands.undo();
    });
    expect(nodesOf(view.editor(), "docImage")[0]?.attrs["blockId"]).toBe("img-1");
  });

  it("hands full screen, download and copy to the app with the image's details", async () => {
    const onOpenLightbox = vi.fn<(image: DocImageViewInfo) => void>();
    const onDownloadImage = vi.fn<(image: DocImageViewInfo) => void>();
    const onCopyImage = vi.fn<(image: DocImageViewInfo) => void>();
    const view = await setup(
      { mode: "edit", imageAdapter: adapterWith({ onOpenLightbox, onDownloadImage, onCopyImage }) },
      { caption: "Bay 4", widthPercent: 60, align: "left" },
    );
    const info: DocImageViewInfo = {
      blockId: "img-1",
      imageId,
      width: 800,
      height: 600,
      widthPercent: 60,
      align: "left",
      caption: "Bay 4",
      alt: "",
      openCommentCount: 0,
    };
    await view.user.click(screen.getByRole("button", { name: "Full screen" }));
    expect(onOpenLightbox).toHaveBeenCalledWith(info);
    await view.user.click(screen.getByRole("button", { name: "Download" }));
    expect(onDownloadImage).toHaveBeenCalledWith(info);
    await openMore(view.user);
    expect(menuLabels()[0]).toBe("Copy image");
    await view.user.click(screen.getByRole("menuitem", { name: "Copy image" }));
    expect(onCopyImage).toHaveBeenCalledWith(info);
  });
});

const sized = (container: HTMLElement, rowWidth: number, frameWidth: number) => {
  const row = container.querySelector<HTMLElement>(".zeke-doc-image__row");
  const frame = container.querySelector<HTMLElement>(".zeke-doc-image__frame");
  if (row === null || frame === null) throw new Error("No image frame.");
  vi.spyOn(row, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, rowWidth, 300));
  vi.spyOn(frame, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, frameWidth, 300));
};

const handle = (container: HTMLElement, side: "left" | "right") => {
  const element = container.querySelector(`.zeke-doc-image__handle[data-side="${side}"]`);
  if (element === null) throw new Error(`No ${side} handle.`);
  return element;
};

describe("resizing", () => {
  it("previews the width while dragging and stores it, clamped, on release", async () => {
    const view = await setup({ mode: "edit" });
    sized(view.container, 600, 480);
    const frame = view.container.querySelector<HTMLElement>(".zeke-doc-image__frame");

    // Centred: the right handle widens it by twice the move.
    fireEvent.pointerDown(handle(view.container, "right"), { button: 0, clientX: 300 });
    fireEvent.pointerMove(window, { clientX: 330 });
    expect(frame?.style.width).toBe("90%");
    expect(imageAttrs(view)["widthPercent"]).toBeNull();
    fireEvent.pointerMove(window, { clientX: 500 });
    fireEvent.pointerUp(window);
    expect(imageAttrs(view)["widthPercent"]).toBe(100);

    // Dragging the left handle to the right narrows it, never below 20%.
    sized(view.container, 600, 600);
    fireEvent.pointerDown(handle(view.container, "left"), { button: 0, clientX: 0 });
    fireEvent.pointerMove(window, { clientX: 400 });
    fireEvent.pointerUp(window);
    expect(imageAttrs(view)["widthPercent"]).toBe(20);
  });

  it("keeps the stored width when the drag is cancelled", async () => {
    const view = await setup({ mode: "edit" }, { widthPercent: 50 });
    sized(view.container, 600, 300);
    fireEvent.pointerDown(handle(view.container, "right"), { button: 0, clientX: 0 });
    fireEvent.pointerMove(window, { clientX: 60 });
    fireEvent.pointerCancel(window);
    expect(imageAttrs(view)["widthPercent"]).toBe(50);
    expect(view.container.querySelector<HTMLElement>(".zeke-doc-image__frame")?.style.width).toBe(
      "50%",
    );
  });
});

describe("comments on an image", () => {
  const openBlockComments = new Map([["img-1", ["comment-a", "comment-b"]]]);

  it("shows the open count, selects the first comment, and offers Comment", async () => {
    const onSelectComment = vi.fn<(id: string) => void>();
    const onRequestBlockComment = vi.fn<(target: DocBlockCommentTarget) => void>();
    const view = await setup(
      { mode: "comment", openBlockComments, onSelectComment, onRequestBlockComment },
      { caption: "Bay 4" },
    );
    const badge = screen.getByRole("button", { name: "2 open comments" });
    expect(badge.textContent).toBe("2");
    await view.user.click(badge);
    expect(onSelectComment).toHaveBeenCalledWith("comment-a");

    await view.user.click(screen.getByRole("button", { name: "Comment" }));
    expect(onRequestBlockComment).toHaveBeenCalledWith({ blockId: "img-1", quote: "Bay 4" });
    // A commenter changes nothing: no alignment, caption field or handles.
    expect(screen.queryByRole("button", { name: "Align left" })).toBeNull();
    expect(view.container.querySelector(".zeke-doc-image__handle")).toBeNull();
  });

  it("rings the block when its comment is selected or one is being written", async () => {
    const view = await setup({ mode: "edit", openBlockComments });
    expect(figure(view.container).getAttribute("data-comment")).toBeNull();
    act(() => view.rerender({ mode: "edit", openBlockComments, activeCommentId: "comment-b" }));
    expect(figure(view.container).getAttribute("data-comment")).toBe("active");
    act(() => view.rerender({ mode: "edit", draftCommentBlockId: "img-1" }));
    expect(figure(view.container).getAttribute("data-comment")).toBe("active");
    act(() => view.rerender({ mode: "edit", activeCommentId: "comment-b" }));
    expect(figure(view.container).getAttribute("data-comment")).toBeNull();
  });

  it("scrolls to the image for a comment on it", async () => {
    const scrolled: Element[] = [];
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      configurable: true,
      value(this: Element) {
        scrolled.push(this);
      },
    });
    try {
      const view = await setup({ mode: "comment", openBlockComments });
      act(() => view.handle.current?.scrollToComment("comment-b"));
      expect(scrolled).toEqual([figure(view.container)]);
      act(() => view.handle.current?.scrollToBlock("img-1"));
      expect(scrolled).toHaveLength(2);
      act(() => view.handle.current?.scrollToComment("comment-unknown"));
      expect(scrolled).toHaveLength(2);
    } finally {
      Reflect.deleteProperty(Element.prototype, "scrollIntoView");
    }
  });
});

describe("a viewer", () => {
  it("gets only full screen, download and copy: no edits, handles or comments", async () => {
    const view = await setup({
      mode: "view",
      openBlockComments: new Map([["img-1", ["comment-a"]]]),
      activeCommentId: "comment-a",
      onRequestBlockComment: vi.fn<(target: DocBlockCommentTarget) => void>(),
      imageAdapter: adapterWith({
        onOpenLightbox: vi.fn<(image: DocImageViewInfo) => void>(),
        onDownloadImage: vi.fn<(image: DocImageViewInfo) => void>(),
        onCopyImage: vi.fn<(image: DocImageViewInfo) => void>(),
        uploadImage: vi.fn<NonNullable<DocImageAdapter["uploadImage"]>>(),
      }),
    });
    const toolbar = screen.getByRole("toolbar", { name: "Image" });
    expect(
      within(toolbar)
        .getAllByRole("button")
        .map((button) => button.ariaLabel),
    ).toEqual(["Full screen", "Download", "More actions"]);
    await openMore(view.user);
    expect(menuLabels()).toEqual(["Copy image"]);
    expect(view.container.querySelector(".zeke-doc-image__handle")).toBeNull();
    expect(view.container.querySelector(".zeke-doc-image__badge")).toBeNull();
    expect(figure(view.container).getAttribute("data-comment")).toBeNull();
    expect(screen.queryByRole("textbox", { name: "Caption" })).toBeNull();
  });

  it("gets no toolbar at all when the app offers nothing to do", async () => {
    await setup({ mode: "view" });
    expect(screen.queryByRole("toolbar", { name: "Image" })).toBeNull();
  });
});

describe("the iPhone (showImageToolbar={false})", () => {
  it("draws no toolbar or handles, and a tap opens the app's sheet", async () => {
    const onTapImage = vi.fn<(image: DocImageViewInfo) => void>();
    const view = await setup({
      mode: "edit",
      showImageToolbar: false,
      openBlockComments: new Map([["img-1", ["comment-a"]]]),
      imageAdapter: adapterWith({
        onTapImage,
        onOpenLightbox: vi.fn<(image: DocImageViewInfo) => void>(),
      }),
    });
    expect(screen.queryByRole("toolbar", { name: "Image" })).toBeNull();
    expect(view.container.querySelector(".zeke-doc-image__handle")).toBeNull();
    await view.user.click(imageElement(view.container));
    expect(onTapImage).toHaveBeenCalledWith(
      expect.objectContaining({ blockId: "img-1", imageId, openCommentCount: 1 }),
    );
  });

  it("tells a viewer's sheet of no comments", async () => {
    const onTapImage = vi.fn<(image: DocImageViewInfo) => void>();
    const view = await setup({
      mode: "view",
      showImageToolbar: false,
      openBlockComments: new Map([["img-1", ["comment-a"]]]),
      imageAdapter: adapterWith({ onTapImage }),
    });
    await view.user.click(imageElement(view.container));
    expect(onTapImage).toHaveBeenCalledWith(expect.objectContaining({ openCommentCount: 0 }));
  });
});

describe("handle commands", () => {
  it("updates an image's attributes by block id, checked by the doc's rules", async () => {
    const view = await setup({ mode: "edit" });
    act(() =>
      view.handle.current?.updateImageAttrs("img-1", {
        caption: "  Bay 4 ",
        align: "left",
        widthPercent: 7,
        alt: "x".repeat(501),
      }),
    );
    expect(imageAttrs(view)).toMatchObject({
      caption: "Bay 4",
      align: "left",
      widthPercent: 20,
      alt: "",
    });
  });

  it("deletes a block by id, and refuses both while the body only reads", async () => {
    const view = await setup({ mode: "edit" });
    act(() => view.rerender({ mode: "comment" }));
    act(() => view.handle.current?.updateImageAttrs("img-1", { caption: "No" }));
    act(() => view.handle.current?.deleteBlock("img-1"));
    expect(imageAttrs(view)["caption"]).toBe("");
    act(() => view.rerender({ mode: "edit" }));
    act(() => view.handle.current?.deleteBlock("img-1"));
    expect(nodesOf(view.editor(), "docImage")).toHaveLength(0);
  });

  it("adds an image the app uploaded as a block of its own, only while editing", async () => {
    const view = await setup({ mode: "comment" });
    const uploaded = { id: replacementImageId, width: 1200, height: 900 };
    act(() => view.handle.current?.insertImage(uploaded));
    expect(nodesOf(view.editor(), "docImage")).toHaveLength(1);
    act(() => view.rerender({ mode: "edit" }));
    act(() => view.handle.current?.insertImage(uploaded));
    const images = nodesOf(view.editor(), "docImage");
    expect(images).toHaveLength(2);
    expect(images.map((node): unknown => node.attrs["imageId"])).toContain(replacementImageId);
    const added = images.find((node) => node.attrs["imageId"] === replacementImageId);
    expect(added?.attrs).toMatchObject({ width: 1200, height: 900 });
    // The doc gives the new block an id of its own.
    expect(typeof added?.attrs["blockId"]).toBe("string");
    expect(added?.attrs["blockId"]).not.toBe("img-1");
  });

  it("shows a replacement in place, keeping its block id, caption, alt, width and alignment", async () => {
    const view = await setup(
      { mode: "edit" },
      { caption: "Bay 4", alt: "A van", widthPercent: 60, align: "left" },
    );
    act(() =>
      view.handle.current?.setImage("img-1", { id: replacementImageId, width: 640, height: 480 }),
    );
    expect(imageAttrs(view)).toMatchObject({
      blockId: "img-1",
      imageId: replacementImageId,
      width: 640,
      height: 480,
      caption: "Bay 4",
      alt: "A van",
      widthPercent: 60,
      align: "left",
    });
    act(() => view.rerender({ mode: "view" }));
    act(() => view.handle.current?.setImage("img-1", { id: imageId, width: 1, height: 1 }));
    expect(imageAttrs(view)["imageId"]).toBe(replacementImageId);
  });
});
