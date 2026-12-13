import { act, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi, type Mock } from "vitest";
import * as Y from "yjs";
import type { DocLinkPreviewAdapter, DocLinkPreviewData } from "../src/index.ts";
import { pastedPreviewUrlOf } from "../src/index.ts";
import { docOf, paragraph, renderDocEditor, seededDoc, text } from "./helpers.tsx";
import { deferred, flush, nodesOf, paste } from "./mediaHelpers.ts";

const pageId = "3c2b1a09-8f7e-4d6c-9b5a-4e3d2c1b0a99";
const url = "https://fernhill.example.com/notes";

const ready = (overrides: Partial<DocLinkPreviewData> = {}): DocLinkPreviewData => ({
  pageId,
  url,
  state: "ready",
  siteName: "Fernhill",
  title: "Weekly notes",
  description: "What shipped and what is next.",
  hasImage: true,
  hasIcon: true,
  ...overrides,
});

type Ask = DocLinkPreviewAdapter["readLinkPreview"];

const answering = (answer: Ask) => vi.fn<Ask>(answer);

const adapterWith = (
  overrides: Omit<Partial<DocLinkPreviewAdapter>, "readLinkPreview" | "resolveLinkPreview"> & {
    readonly readLinkPreview?: Mock<Ask>;
    readonly resolveLinkPreview?: Mock<Ask>;
  } = {},
) => ({
  pictureSrc: (id: string, picture: string) =>
    `zeke-file://doc-link-preview/acct/ws/doc/${id}/${picture}`,
  ...overrides,
  readLinkPreview: overrides.readLinkPreview ?? answering(async () => ready()),
  resolveLinkPreview: overrides.resolveLinkPreview ?? answering(async () => ready()),
});

const previewDoc = (urls: ReadonlyArray<string> = [url]) =>
  seededDoc([
    paragraph(text("See the notes")),
    ...urls.map((address, index) => ({
      type: "docLinkPreview",
      attrs: { blockId: `lp-${index}`, url: address },
    })),
  ]);

const setup = async (props: Parameters<typeof renderDocEditor>[1], ydoc: Y.Doc = previewDoc()) => {
  const view = renderDocEditor(ydoc, props);
  await flush();
  return { ydoc, ...view, user: userEvent.setup() };
};

const card = (container: HTMLElement) =>
  container.querySelector<HTMLAnchorElement>(".zeke-doc-link-preview__card");

describe("a link preview card", () => {
  it("shows the site, title, description and pictures once read, and opens the link", async () => {
    const onOpenLink = vi.fn<(href: string) => void>();
    const linkPreviewAdapter = adapterWith();
    const view = await setup({ mode: "edit", linkPreviewAdapter, onOpenLink });
    expect(linkPreviewAdapter.readLinkPreview).toHaveBeenCalledWith(url);
    // Showing a card never makes the server read the page, even for an editor.
    expect(linkPreviewAdapter.resolveLinkPreview).not.toHaveBeenCalled();
    const block = view.container.querySelector(".zeke-doc-link-preview");
    expect(block?.getAttribute("data-block-id")).toBe("lp-0");
    expect(screen.getByText("Fernhill")).toBeTruthy();
    expect(screen.getByText("Weekly notes")).toBeTruthy();
    expect(screen.getByText("What shipped and what is next.")).toBeTruthy();
    expect(view.container.querySelector(".zeke-doc-link-preview__icon")?.getAttribute("src")).toBe(
      `zeke-file://doc-link-preview/acct/ws/doc/${pageId}/icon`,
    );
    expect(view.container.querySelector(".zeke-doc-link-preview__image")?.getAttribute("src")).toBe(
      `zeke-file://doc-link-preview/acct/ws/doc/${pageId}/image`,
    );

    const link = card(view.container);
    if (link === null) throw new Error("No card.");
    await view.user.click(link);
    expect(onOpenLink).toHaveBeenCalledWith(url);
    expect(onOpenLink).toHaveBeenCalledTimes(1);
  });

  it("shows a quiet skeleton while the preview is read", async () => {
    const answer = deferred<DocLinkPreviewData | null>();
    const view = await setup({
      mode: "view",
      linkPreviewAdapter: adapterWith({ readLinkPreview: answering(() => answer.promise) }),
    });
    expect(screen.getByLabelText("Loading link preview")).toBeTruthy();
    answer.resolve(ready());
    await flush();
    expect(screen.queryByLabelText("Loading link preview")).toBeNull();
    expect(card(view.container)).not.toBeNull();
  });

  it("uses a cached preview without asking", async () => {
    const cached = adapterWith({ getCachedPreview: () => ready({ title: "From the cache" }) });
    await setup({ mode: "view", linkPreviewAdapter: cached });
    expect(screen.getByText("From the cache")).toBeTruthy();
    expect(cached.readLinkPreview).not.toHaveBeenCalled();
  });

  it("asks once for a link shown twice", async () => {
    const linkPreviewAdapter = adapterWith();
    await setup({ mode: "view", linkPreviewAdapter }, previewDoc([url, url]));
    expect(linkPreviewAdapter.readLinkPreview).toHaveBeenCalledTimes(1);
    expect(screen.getAllByText("Weekly notes")).toHaveLength(2);
  });

  it("falls back to a plain link row when there is no preview, still opening the link", async () => {
    const onOpenLink = vi.fn<(href: string) => void>();
    const view = await setup({
      mode: "edit",
      onOpenLink,
      linkPreviewAdapter: adapterWith({ readLinkPreview: answering(async () => null) }),
    });
    const row = view.container.querySelector(".zeke-doc-link-preview__row");
    expect(row?.textContent).toBe(url);
    if (row === null) throw new Error("No row.");
    await view.user.click(row);
    expect(onOpenLink).toHaveBeenCalledWith(url);
    expect(screen.getByRole("button", { name: "Remove preview" })).toBeTruthy();
  });

  it("shows the plain row when previews are not offered at all", async () => {
    const view = await setup({ mode: "view" });
    expect(view.container.querySelector(".zeke-doc-link-preview__row")?.textContent).toBe(url);
  });

  it.each(["view", "comment"] as const)(
    "only reads the preview for someone in %s mode, never resolving it",
    async (mode) => {
      const linkPreviewAdapter = adapterWith();
      await setup({ mode, linkPreviewAdapter });
      expect(linkPreviewAdapter.readLinkPreview).toHaveBeenCalledWith(url);
      expect(linkPreviewAdapter.resolveLinkPreview).not.toHaveBeenCalled();
      expect(screen.getByText("Weekly notes")).toBeTruthy();
    },
  );

  it("loads the card once an adapter that arrived late is given", async () => {
    const view = await setup({ mode: "view" });
    expect(view.container.querySelector(".zeke-doc-link-preview__row")).not.toBeNull();
    const linkPreviewAdapter = adapterWith();
    act(() => view.rerender({ mode: "view", linkPreviewAdapter }));
    await flush();
    expect(linkPreviewAdapter.readLinkPreview).toHaveBeenCalledWith(url);
    expect(card(view.container)).not.toBeNull();
    expect(screen.getByText("Weekly notes")).toBeTruthy();
  });
});

describe("removing a preview", () => {
  it("× removes the card alone, undoably, while editing", async () => {
    const view = await setup({ mode: "edit", linkPreviewAdapter: adapterWith() });
    await view.user.click(screen.getByRole("button", { name: "Remove preview" }));
    expect(nodesOf(view.editor(), "docLinkPreview")).toHaveLength(0);
    expect(docOf(view.ydoc).content).toEqual([paragraph(text("See the notes"))]);

    act(() => {
      view.editor().commands.undo();
    });
    expect(nodesOf(view.editor(), "docLinkPreview")[0]?.attrs).toMatchObject({
      blockId: "lp-0",
      url,
    });
  });

  it.each(["view", "comment"] as const)("is never offered in %s mode", async (mode) => {
    await setup({ mode, linkPreviewAdapter: adapterWith() });
    expect(screen.queryByRole("button", { name: "Remove preview" })).toBeNull();
  });
});

const pasteLink = async (view: Awaited<ReturnType<typeof setup>>, pasted: string) => {
  act(() => {
    view.editor().commands.focus("end");
  });
  paste(view.body(), { text: pasted });
  await flush();
};

describe("pasting a link", () => {
  it("reads only one public web link standing alone", () => {
    expect(pastedPreviewUrlOf(" http://fernhill.example.com/notes ")).toBe(url);
    expect(pastedPreviewUrlOf("see https://fernhill.example.com/notes")).toBeUndefined();
    expect(pastedPreviewUrlOf("http://localhost:3000/")).toBeUndefined();
    expect(pastedPreviewUrlOf("Kestrel Freight")).toBeUndefined();
  });

  it("keeps the pasted link and adds its preview under the block once ready", async () => {
    const linkPreviewAdapter = adapterWith();
    const ydoc = seededDoc([paragraph(text("Notes: "))]);
    const view = await setup({ mode: "edit", linkPreviewAdapter }, ydoc);
    await pasteLink(view, "http://fernhill.example.com/notes");

    expect(linkPreviewAdapter.resolveLinkPreview).toHaveBeenCalledWith(url);
    expect(linkPreviewAdapter.resolveLinkPreview).toHaveBeenCalledTimes(1);
    const blocks = docOf(ydoc).content ?? [];
    expect(blocks.map((node) => node.type)).toEqual(["paragraph", "docLinkPreview"]);
    expect(blocks[0]?.content?.map((node) => node.text).join("")).toBe(
      "Notes: http://fernhill.example.com/notes",
    );
    expect(blocks[0]?.content?.[1]?.marks?.[0]).toMatchObject({
      type: "link",
      attrs: { href: "http://fernhill.example.com/notes" },
    });
    expect(blocks[1]?.attrs).toEqual({ url });

    // × takes the card away and the link stays.
    await view.user.click(screen.getByRole("button", { name: "Remove preview" }));
    expect(docOf(ydoc).content?.map((node) => node.type)).toEqual(["paragraph"]);
    expect(view.body().textContent).toContain("http://fernhill.example.com/notes");
  });

  it("adds no card when the link is not alone, the page has no preview, or it is already there", async () => {
    const none = adapterWith({
      resolveLinkPreview: answering(async () => ready({ state: "none" })),
    });
    const ydoc = new Y.Doc();
    const view = await setup({ mode: "edit", linkPreviewAdapter: none }, ydoc);
    await pasteLink(view, "see https://fernhill.example.com/notes");
    expect(none.resolveLinkPreview).not.toHaveBeenCalled();
    await pasteLink(view, " https://kestrel.example.com/freight");
    expect(none.resolveLinkPreview).toHaveBeenCalledTimes(1);
    expect(nodesOf(view.editor(), "docLinkPreview")).toHaveLength(0);

    const existing = await setup(
      { mode: "edit", linkPreviewAdapter: adapterWith() },
      seededDoc([
        paragraph(text("See ")),
        { type: "docLinkPreview", attrs: { blockId: "lp-0", url } },
      ]),
    );
    act(() => {
      existing.editor().commands.focus(4);
    });
    paste(existing.body(), { text: url });
    await flush();
    expect(nodesOf(existing.editor(), "docLinkPreview")).toHaveLength(1);
  });

  it("adds no card when the body stopped editing before the preview came", async () => {
    const answer = deferred<DocLinkPreviewData | null>();
    const linkPreviewAdapter = adapterWith({ resolveLinkPreview: answering(() => answer.promise) });
    const ydoc = new Y.Doc();
    const view = await setup({ mode: "edit", linkPreviewAdapter }, ydoc);
    await pasteLink(view, url);
    act(() => view.rerender({ mode: "view", linkPreviewAdapter }));
    answer.resolve(ready());
    await flush();
    expect(nodesOf(view.editor(), "docLinkPreview")).toHaveLength(0);
  });

  it("adds no card when the pasted link was removed before resolve finished", async () => {
    const answer = deferred<DocLinkPreviewData | null>();
    const linkPreviewAdapter = adapterWith({
      resolveLinkPreview: answering(() => answer.promise),
    });
    const ydoc = seededDoc([paragraph(text("Notes: "))]);
    const view = await setup({ mode: "edit", linkPreviewAdapter }, ydoc);
    await pasteLink(view, url);
    act(() => {
      view.editor().commands.undo();
    });
    expect(view.body().textContent).toBe("Notes: ");
    answer.resolve(ready());
    await flush();
    expect(nodesOf(view.editor(), "docLinkPreview")).toHaveLength(0);
  });

  it("an undo right after takes the card alone and leaves the pasted link", async () => {
    const linkPreviewAdapter = adapterWith();
    const ydoc = seededDoc([paragraph(text("Notes: "))]);
    const view = await setup({ mode: "edit", linkPreviewAdapter }, ydoc);
    await pasteLink(view, url);
    expect(docOf(ydoc).content?.map((node) => node.type)).toEqual(["paragraph", "docLinkPreview"]);

    act(() => {
      view.editor().commands.undo();
    });
    expect(docOf(ydoc).content?.map((node) => node.type)).toEqual(["paragraph"]);
    expect(view.body().textContent).toBe(`Notes: ${url}`);
  });

  it("adds no card when the adapter cannot resolve previews", async () => {
    const readOnly = {
      readLinkPreview: answering(async () => ready()),
      pictureSrc: () => null,
    } satisfies DocLinkPreviewAdapter;
    const ydoc = new Y.Doc();
    const view = await setup({ mode: "edit", linkPreviewAdapter: readOnly }, ydoc);
    await pasteLink(view, url);
    expect(nodesOf(view.editor(), "docLinkPreview")).toHaveLength(0);
    expect(readOnly.readLinkPreview).not.toHaveBeenCalled();
  });

  it("asks nothing without an adapter", async () => {
    const ydoc = new Y.Doc();
    const view = await setup({ mode: "edit" }, ydoc);
    await pasteLink(view, url);
    expect(nodesOf(view.editor(), "docLinkPreview")).toHaveLength(0);
    expect(view.body().textContent).toBe(url);
  });
});
