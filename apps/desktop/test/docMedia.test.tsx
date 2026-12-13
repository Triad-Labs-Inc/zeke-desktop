// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { docYjsFragmentName } from "@zeke/doc-format";
import { docImageUrl } from "@zeke/shared/docImageRules";
import { docLinkPreviewPictureUrl } from "@zeke/shared/docLinkPreviewRules";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { DocEncoded, DocLinkPreviewEncoded } from "../src/docsIpc.ts";
import { App } from "../src/renderer/App.tsx";
import { createLinkPreviewCache } from "../src/renderer/lib/useDocMedia.ts";
import {
  channelsView,
  engineDocs,
  engineId,
  installEditorShims,
  oneAccount,
  openDocsPlace,
  workspacesAs,
} from "./docsFixtures.tsx";
import { fakeDoc, fakeLinkPreview, uploadImageId } from "./fakeDocs.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";
import { pngOf } from "./emojiImages.ts";

installDialogShims();
installEditorShims();

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/**
 * A doc's images and link previews in the window (`useDocMedia`,
 * `DocImageViewer`): images draw from the app's scheme by ids only, open
 * in the doc's lightbox with Save through main and Copy image through
 * Chromium's `copyImageAt` (every kind it draws, a GIF and a WebP too:
 * `scripts/electron-check.mjs` proves it in Electron), an editor picks
 * and uploads images and unfurls a pasted link, and anyone who may open
 * the doc (a viewer too) sees its listed previews.
 */

const docId = "30000000-0000-4000-8000-000000000001";
const imageId = "5f0c6a7e-8a3b-4c51-9b7e-2d4f1e6a9c10";
const pageId = "3c2b1a09-8f7e-4d6c-9b5a-4e3d2c1b0a99";
const url = "https://kestrel.example.com/freight";

const board = (role: DocEncoded["role"]) =>
  fakeDoc(docId, "Bay plan", { isOwner: role === "edit", isShared: true, role });

/** A room's state holding a paragraph, an image captioned "Bay 4", and a preview of `previewUrl`. */
function mediaText(previewUrl = url) {
  const ydoc = new Y.Doc();
  const paragraph = new Y.XmlElement("paragraph");
  paragraph.insert(0, [new Y.XmlText("Loading bays")]);
  const image = new Y.XmlElement("docImage");
  const preview = new Y.XmlElement("docLinkPreview");
  ydoc.getXmlFragment(docYjsFragmentName).insert(0, [paragraph, image, preview]);
  image.setAttribute("blockId", "img-1");
  image.setAttribute("imageId", imageId);
  // Sides are numbers in a doc; the element's default type takes strings only.
  const sides: Y.XmlElement<{ [key: string]: string | number }> = image;
  sides.setAttribute("width", 800);
  sides.setAttribute("height", 600);
  image.setAttribute("caption", "Bay 4");
  image.setAttribute("alt", "A van at bay 4");
  preview.setAttribute("blockId", "lp-1");
  preview.setAttribute("url", previewUrl);
  return Y.encodeStateAsUpdate(ydoc);
}

const callsOf = (zeke: ReturnType<typeof stubZeke>, name: string) =>
  zeke.docCalls.filter((call) => call.name === name);

const setUp = (role: DocEncoded["role"], extra: Partial<Parameters<typeof stubZeke>[0]> = {}) => {
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(),
    channels: channelsView(),
    docs: engineDocs([board(role)]),
    linkPreviews: { [docId]: [fakeLinkPreview(pageId, url)] },
    ...extra,
  });
  return { zeke, user: userEvent.setup() };
};

/** Opens the doc and waits for the room's text with its image. */
async function openBoard(
  zeke: ReturnType<typeof stubZeke>,
  user: ReturnType<typeof userEvent.setup>,
  update: Uint8Array = mediaText(),
) {
  const nav = await openDocsPlace(user);
  await user.click(within(nav).getByRole("button", { name: "Bay plan" }));
  const page = await screen.findByRole("main", { name: "Bay plan" });
  const body = await waitFor(() => {
    const element = page.querySelector<HTMLElement>(".ProseMirror");
    if (element === null) throw new Error("The doc's body did not render.");
    return element;
  });
  act(() => zeke.pushDocSessionEvent({ kind: "update", sessionId: "s-1", update }));
  await waitFor(() => expect(body.querySelector("[data-block-id='img-1']")).not.toBeNull());
  return { page, body };
}

/** The first link preview card in `body`, once it shows. */
const cardOf = (body: HTMLElement) =>
  waitFor(() => {
    const card = body.querySelector<HTMLElement>(".zeke-doc-link-preview__card");
    if (card === null) throw new Error("No card yet.");
    return card;
  });

type PreviewLoad = () => Promise<
  | { readonly status: "done"; readonly value: ReadonlyArray<DocLinkPreviewEncoded> }
  | { readonly status: "error"; readonly message: string }
>;

const answer = (previews: ReadonlyArray<DocLinkPreviewEncoded>) =>
  Promise.resolve({ status: "done", value: previews } as const);

/** `element` laid out at 100, 50, 600 by 400, as a browser would. */
const placeOnScreen = (element: Element) =>
  vi
    .spyOn(element, "getBoundingClientRect")
    .mockReturnValue(DOMRect.fromRect({ x: 100, y: 50, width: 600, height: 400 }));

const copiesOf = (zeke: ReturnType<typeof stubZeke>) =>
  zeke.messageFileCalls.filter((call) => call.name === "copyImageAt");

const imageSrc = docImageUrl({ accountId: adaAccount.id, workspaceId: engineId, docId, imageId });

describe("A doc's images", () => {
  it("draw from the app's scheme by ids only, and open in the doc's lightbox", async () => {
    const { zeke, user } = setUp("edit");
    render(<App />);
    const { body } = await openBoard(zeke, user);
    const image = await waitFor(() => {
      const element = body.querySelector<HTMLImageElement>(".zeke-doc-image__img");
      if (element === null) throw new Error("No image yet.");
      return element;
    });
    expect(image.getAttribute("src")).toBe(imageSrc);
    expect(image.getAttribute("alt")).toBe("A van at bay 4");

    const block = body.querySelector<HTMLElement>("[data-block-id='img-1']");
    if (block === null) throw new Error("No image block.");
    await user.click(within(block).getByRole("button", { name: "Full screen" }));
    const viewer = await screen.findByRole("dialog", { name: "Bay 4" });
    expect(within(viewer).getByText("800 × 600")).toBeTruthy();
    const large = within(viewer).getByRole("img", { name: "A van at bay 4" });
    expect(large.getAttribute("src")).toBe(imageSrc);
    // The caption under the stage.
    expect(within(viewer).getAllByText("Bay 4").length).toBeGreaterThan(0);

    // Copy image waits for the whole picture, then copies what Chromium drew.
    const copy = within(viewer).getByRole("button", { name: "Copy image" });
    expect(copy.getAttribute("aria-disabled")).toBe("true");
    fireEvent.load(large);
    placeOnScreen(large);
    await user.click(copy);
    expect(await within(viewer).findByRole("button", { name: "Copied" })).toBeTruthy();
    expect(copiesOf(zeke)).toEqual([{ name: "copyImageAt", x: 400, y: 250 }]);
    await user.click(within(viewer).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(callsOf(zeke, "saveDocImage")).toEqual([
        {
          name: "saveDocImage",
          args: [
            {
              accountId: adaAccount.id,
              workspaceId: engineId,
              docId,
              imageId,
              suggestedName: "Bay 4",
            },
          ],
        },
      ]),
    );

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Bay 4" })).toBeNull());
  });

  it("tries a failed large image again with a new attempt", async () => {
    const { zeke, user } = setUp("view");
    render(<App />);
    const { body } = await openBoard(zeke, user);
    const block = body.querySelector<HTMLElement>("[data-block-id='img-1']");
    if (block === null) throw new Error("No image block.");
    await user.click(within(block).getByRole("button", { name: "Full screen" }));
    const viewer = await screen.findByRole("dialog", { name: "Bay 4" });
    act(() => {
      within(viewer).getByRole("img", { name: "A van at bay 4" }).dispatchEvent(new Event("error"));
    });
    expect(within(viewer).getByRole("alert").textContent).toBe("This picture could not be loaded.");
    await user.click(within(viewer).getByRole("button", { name: "Try again" }));
    expect(within(viewer).getByRole("img", { name: "A van at bay 4" }).getAttribute("src")).toBe(
      `${imageSrc}?attempt=1`,
    );
  });

  it("copies from the image's own menu through copyImageAt, and says when it could not", async () => {
    const failure = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const answers = [() => Promise.resolve(true), () => Promise.reject(new Error("gone"))];
    const { zeke, user } = setUp("view", { copyImageAt: () => answers.shift()!() });
    render(<App />);
    const { body } = await openBoard(zeke, user);
    const block = body.querySelector<HTMLElement>("[data-block-id='img-1']");
    const image = block?.querySelector("img");
    if (block === null || image === null || image === undefined) throw new Error("No image.");
    placeOnScreen(image);
    const copyFromMenu = async () => {
      await user.click(within(block).getByRole("button", { name: "More actions" }));
      await user.click(await within(block).findByRole("menuitem", { name: "Copy image" }));
    };
    await copyFromMenu();
    await waitFor(() => expect(copiesOf(zeke)).toEqual([{ name: "copyImageAt", x: 400, y: 250 }]));
    expect(screen.queryByText("Couldn't copy the image.")).toBeNull();
    await copyFromMenu();
    expect(await screen.findByText("Couldn't copy the image.")).toBeTruthy();
    expect(failure).toHaveBeenCalledWith("Could not copy a doc image");
    // Nothing went to main but the point.
    expect(zeke.docCalls.map((call) => call.name)).not.toContain("saveDocImage");
  });

  it("opens one Save dialog for a second press while the first is open", async () => {
    let finish: (() => void) | undefined;
    const { zeke, user } = setUp("view");
    const save = vi.spyOn(window.zeke, "saveDocImage").mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ status: "done", value: "saved" });
        }),
    );
    render(<App />);
    const { body } = await openBoard(zeke, user);
    const block = body.querySelector<HTMLElement>("[data-block-id='img-1']");
    if (block === null) throw new Error("No image block.");
    await user.click(within(block).getByRole("button", { name: "Download" }));
    await user.click(within(block).getByRole("button", { name: "Download" }));
    expect(save).toHaveBeenCalledTimes(1);
    await act(async () => finish?.());
    await user.click(within(block).getByRole("button", { name: "Download" }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  });

  it("downloads from the image's toolbar through main, for a viewer too", async () => {
    const { zeke, user } = setUp("view");
    render(<App />);
    const { body } = await openBoard(zeke, user);
    const block = body.querySelector<HTMLElement>("[data-block-id='img-1']");
    if (block === null) throw new Error("No image block.");
    // A viewer can neither upload nor change it.
    expect(within(block).queryByRole("button", { name: "Align left" })).toBeNull();
    await user.click(within(block).getByRole("button", { name: "Download" }));
    await waitFor(() => expect(callsOf(zeke, "saveDocImage")).toHaveLength(1));
    expect(callsOf(zeke, "uploadDocImage")).toEqual([]);
  });

  it("lets an editor pick images with the app's picker and uploads their bytes through main", async () => {
    const png = new Uint8Array(33);
    png.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
    new DataView(png.buffer).setUint32(16, 64);
    new DataView(png.buffer).setUint32(20, 48);
    const { zeke, user } = setUp("edit", { pickedImages: [{ bytes: png, name: "van.png" }] });
    render(<App />);
    const { body } = await openBoard(zeke, user);
    act(() => {
      const editor: unknown = Reflect.get(body, "editor");
      const commands: unknown =
        typeof editor === "object" && editor !== null ? Reflect.get(editor, "commands") : null;
      const focus: unknown =
        typeof commands === "object" && commands !== null ? Reflect.get(commands, "focus") : null;
      if (typeof focus === "function") Reflect.apply(focus, commands, ["start"]);
    });
    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    await user.keyboard("/image");
    await user.keyboard("{Enter}");

    await waitFor(() =>
      expect(callsOf(zeke, "pickDocImages")).toEqual([
        { name: "pickDocImages", args: [{ multiple: true }] },
      ]),
    );
    await waitFor(() => expect(callsOf(zeke, "uploadDocImage")).toHaveLength(1));
    expect(callsOf(zeke, "uploadDocImage")[0]?.args).toEqual([
      { accountId: adaAccount.id, workspaceId: engineId, docId, bytes: png },
    ]);
    const uploaded = docImageUrl({
      accountId: adaAccount.id,
      workspaceId: engineId,
      docId,
      imageId: uploadImageId(1),
    });
    await waitFor(() =>
      expect(
        [...body.querySelectorAll(".zeke-doc-image__img")].map((each) => each.getAttribute("src")),
      ).toContain(uploaded),
    );
  });

  it("accepts dragged images in an editable doc (inside the body and on the canvas) without double-uploading", async () => {
    const { zeke, user } = setUp("edit");
    render(<App />);
    const { page, body } = await openBoard(zeke, user);
    const file = new File([pngOf(32, 32).slice()], "dropped.png", { type: "image/png" });

    // Dragging files over the window frames an editable doc; dropping clears the frame.
    expect(page.querySelector("[data-file-drop-frame]")).toBeNull();
    fireEvent.dragEnter(body, { dataTransfer: { types: ["Files"], files: [] } });
    expect(page.querySelector("[data-file-drop-frame]")).not.toBeNull();

    // Inside .ProseMirror: dragover stays copy (AttachmentsProvider does not override it to none)
    // and dropping uploads once rather than twice.
    const bodyOver = {
      dataTransfer: { types: ["Files"], files: [] as ReadonlyArray<File>, dropEffect: "none" },
    };
    expect(fireEvent.dragOver(body, bodyOver)).toBe(false);
    expect(bodyOver.dataTransfer.dropEffect).toBe("copy");

    fireEvent.drop(body, {
      dataTransfer: { types: ["Files"], files: [file], dropEffect: "copy" },
    });
    await waitFor(() => expect(callsOf(zeke, "uploadDocImage")).toHaveLength(1));
    expect(page.querySelector("[data-file-drop-frame]")).toBeNull();

    // Outside .ProseMirror (on the doc page canvas): dragover stays copy and drop uploads too.
    const canvas = page.querySelector<HTMLElement>("article")?.parentElement;
    if (canvas === null || canvas === undefined) throw new Error("No doc canvas.");
    fireEvent.dragEnter(canvas, { dataTransfer: { types: ["Files"], files: [] } });
    expect(page.querySelector("[data-file-drop-frame]")).not.toBeNull();
    const canvasOver = {
      dataTransfer: { types: ["Files"], files: [] as ReadonlyArray<File>, dropEffect: "none" },
    };
    expect(fireEvent.dragOver(canvas, canvasOver)).toBe(false);
    expect(canvasOver.dataTransfer.dropEffect).toBe("copy");

    fireEvent.drop(canvas, {
      dataTransfer: { types: ["Files"], files: [file], dropEffect: "copy" },
    });
    await waitFor(() => expect(callsOf(zeke, "uploadDocImage")).toHaveLength(2));
    expect(page.querySelector("[data-file-drop-frame]")).toBeNull();
  });

  it.each(["view", "comment"] as const)(
    "blocks dragged images and shows no drop frame for a %s role",
    async (role) => {
      const { zeke, user } = setUp(role);
      render(<App />);
      const { page, body } = await openBoard(zeke, user);
      const file = new File([pngOf(32, 32).slice()], "dropped.png", { type: "image/png" });

      fireEvent.dragEnter(body, { dataTransfer: { types: ["Files"], files: [] } });
      expect(page.querySelector("[data-file-drop-frame]")).toBeNull();
      const over = {
        dataTransfer: { types: ["Files"], files: [] as ReadonlyArray<File>, dropEffect: "copy" },
      };
      expect(fireEvent.dragOver(body, over)).toBe(false);
      expect(over.dataTransfer.dropEffect).toBe("none");
      fireEvent.drop(body, {
        dataTransfer: { types: ["Files"], files: [file], dropEffect: "none" },
      });
      // Let any accidental async `file.arrayBuffer()` read settle before checking.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(callsOf(zeke, "uploadDocImage")).toHaveLength(0);
    },
  );
});

describe("A doc's link previews", () => {
  it("show to a viewer from the doc's own list, pictures through the app's scheme", async () => {
    const { zeke, user } = setUp("view");
    render(<App />);
    const { body } = await openBoard(zeke, user);
    const card = await cardOf(body);
    expect(within(card).getByText("Kestrel Freight")).toBeTruthy();
    const picture = (name: "image" | "icon") =>
      docLinkPreviewPictureUrl({
        accountId: adaAccount.id,
        workspaceId: engineId,
        docId,
        pageId,
        picture: name,
      });
    expect(body.querySelector(".zeke-doc-link-preview__image")?.getAttribute("src")).toBe(
      picture("image"),
    );
    expect(body.querySelector(".zeke-doc-link-preview__icon")?.getAttribute("src")).toBe(
      picture("icon"),
    );
    expect(callsOf(zeke, "listDocLinkPreviews")).toEqual([
      {
        name: "listDocLinkPreviews",
        args: [{ accountId: adaAccount.id, workspaceId: engineId, docId }],
      },
    ]);
    // Reading a card never resolves, and a viewer has no Remove.
    expect(callsOf(zeke, "resolveDocLinkPreview")).toEqual([]);
    expect(within(body).queryByRole("button", { name: "Remove preview" })).toBeNull();
  });

  it("read the list once more for a preview just added elsewhere", async () => {
    const other = "https://alder.example.com/";
    const { zeke, user } = setUp("comment");
    render(<App />);
    const { body } = await openBoard(zeke, user);
    await cardOf(body);
    expect(callsOf(zeke, "listDocLinkPreviews")).toHaveLength(1);

    zeke.setLinkPreviews(docId, [
      fakeLinkPreview(pageId, url),
      fakeLinkPreview("6c2b1a09-8f7e-4d6c-9b5a-4e3d2c1b0a77", other, { title: "Alder Docks" }),
    ]);
    act(() =>
      zeke.pushDocSessionEvent({ kind: "update", sessionId: "s-1", update: mediaText(other) }),
    );
    await waitFor(() => expect(body.textContent).toContain("Alder Docks"));
    expect(callsOf(zeke, "listDocLinkPreviews")).toHaveLength(2);
  });

  it("unfurl an editor's pasted link through main, and show its card at once", async () => {
    const pasted = "https://harbour.example.com/schedule";
    const { zeke, user } = setUp("edit", {
      resolvable: {
        [pasted]: fakeLinkPreview("7d2b1a09-8f7e-4d6c-9b5a-4e3d2c1b0a55", pasted, {
          title: "Harbour schedule",
        }),
      },
    });
    render(<App />);
    const { body } = await openBoard(zeke, user);
    act(() => {
      const editor: unknown = Reflect.get(body, "editor");
      const commands: unknown =
        typeof editor === "object" && editor !== null ? Reflect.get(editor, "commands") : null;
      const focus: unknown =
        typeof commands === "object" && commands !== null ? Reflect.get(commands, "focus") : null;
      if (typeof focus === "function") Reflect.apply(focus, commands, ["start"]);
    });
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: {
        getData: (type: string) => (type === "text/plain" ? pasted : ""),
        files: [],
        items: [],
        types: ["text/plain"],
      },
    });
    act(() => {
      body.dispatchEvent(event);
    });
    await waitFor(() =>
      expect(callsOf(zeke, "resolveDocLinkPreview")).toEqual([
        {
          name: "resolveDocLinkPreview",
          args: [{ accountId: adaAccount.id, workspaceId: engineId, docId, url: pasted }],
        },
      ]),
    );
    await waitFor(() => expect(body.textContent).toContain("Harbour schedule"));
  });
});

describe("The link preview memory", () => {
  it("shares one load between concurrent reads, and reads again once for a missing link", async () => {
    const load = vi.fn<PreviewLoad>(() => answer([fakeLinkPreview(pageId, url)]));
    const cache = createLinkPreviewCache(load);
    const [first, second] = await Promise.all([cache.read(url), cache.read(url)]);
    expect(first?.title).toBe("Kestrel Freight");
    expect(second).toBe(first);
    expect(load).toHaveBeenCalledTimes(1);
    expect(cache.cached(url)).toBe(first);

    expect(await cache.read("https://missing.example.com/")).toBeNull();
    expect(await cache.read("https://missing.example.com/")).toBeNull();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("reads a page still loading again each time, and keeps a resolved page", async () => {
    let state: "loading" | "ready" = "loading";
    const load = vi.fn<PreviewLoad>(() => answer([fakeLinkPreview(pageId, url, { state })]));
    const cache = createLinkPreviewCache(load);
    expect((await cache.read(url))?.state).toBe("loading");
    state = "ready";
    expect((await cache.read(url))?.state).toBe("ready");
    expect(load).toHaveBeenCalledTimes(3);

    const resolved = fakeLinkPreview(pageId, "https://new.example.com/");
    cache.put(resolved);
    expect(await cache.read("https://new.example.com/")).toEqual(resolved);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it("keeps transient load failures retryable so the editor retries and recovers", async () => {
    const load = vi
      .fn<PreviewLoad>()
      .mockResolvedValueOnce({ status: "error", message: "No." })
      .mockResolvedValueOnce({ status: "error", message: "No." })
      .mockResolvedValue({ status: "done", value: [fakeLinkPreview(pageId, url)] });
    const cache = createLinkPreviewCache(load);
    expect((await cache.read(url))?.state).toBe("loading");
    expect((await cache.read(url))?.state).toBe("loading");
    expect((await cache.read(url))?.pageId).toBe(pageId);
    expect(load).toHaveBeenCalledTimes(3);
  });
});
