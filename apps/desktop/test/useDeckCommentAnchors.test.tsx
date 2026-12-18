// @vitest-environment jsdom
import {
  applyDeckCommentAnchorToYDoc,
  deckCommentAnchorFor,
  writeDeckToYDoc,
} from "@zeke/doc-format/deckEditing";
import {
  defaultStudioSlideTheme,
  type StudioSlidesDeck,
  studioSlideHeight,
  studioSlidesSchemaVersion,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import { newStudioSlideShape, newStudioSlideTextBox } from "@zeke/shared/studioSlidesObjects";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { useDeckCommentAnchors } from "../src/renderer/lib/useDeckCommentAnchors.ts";

/**
 * Where a deck's comments stand, read from the window's copy of the deck
 * (`useDeckCommentAnchors.ts`): again after each local or remote change,
 * and never for a viewer.
 */

afterEach(cleanup);

const seed: StudioSlidesDeck = {
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides: [
    {
      id: "slide-a",
      elements: [
        { ...newStudioSlideTextBox("el-text"), paragraphs: [{ runs: [{ text: "Hello world" }] }] },
        newStudioSlideShape("el-shape", "rect", defaultStudioSlideTheme),
      ],
    },
  ],
};

const deckDoc = () => {
  const ydoc = new Y.Doc();
  writeDeckToYDoc(ydoc, seed);
  return ydoc;
};

/** The room anchors `commentId` in its copy and sends the change, as a remote update. */
const anchorFromRoom = (
  editor: Y.Doc,
  commentId: string,
  target: Parameters<typeof deckCommentAnchorFor>[1],
) => {
  const room = new Y.Doc();
  Y.applyUpdate(room, Y.encodeStateAsUpdate(editor));
  const anchor = deckCommentAnchorFor(room, target);
  if (anchor === null) throw new Error("No such target.");
  const delta = applyDeckCommentAnchorToYDoc(room, anchor, commentId);
  if (delta === null) throw new Error("The room refused the anchor.");
  Y.applyUpdate(editor, delta, "remote");
};

describe("a deck's comment anchors in the window", () => {
  it("reads them at once and again after a remote anchor or a local edit", () => {
    const ydoc = deckDoc();
    anchorFromRoom(ydoc, "c-slide", { slideId: "slide-a" });
    const { result } = renderHook(() => useDeckCommentAnchors(ydoc, true));
    expect([...result.current.keys()]).toEqual(["c-slide"]);

    act(() =>
      anchorFromRoom(ydoc, "c-text", { slideId: "slide-a", elementId: "el-text", from: 6, to: 11 }),
    );
    expect(result.current.get("c-text")).toEqual({
      slideId: "slide-a",
      elementId: "el-text",
      range: { from: 6, to: 11 },
    });

    // Typing before the commented word moves its range.
    act(() => {
      writeDeckToYDoc(
        ydoc,
        {
          ...seed,
          slides: [
            {
              ...seed.slides[0]!,
              elements: seed.slides[0]!.elements.map((element) =>
                element.kind === "text"
                  ? { ...element, paragraphs: [{ runs: [{ text: "Oh, Hello world" }] }] }
                  : element,
              ),
            },
          ],
        },
        seed,
      );
    });
    expect(result.current.get("c-text")?.range).toEqual({ from: 10, to: 15 });

    // A slide deleted takes its anchors with it.
    act(() => writeDeckToYDoc(ydoc, { ...seed, slides: [] }));
    expect(result.current.size).toBe(0);
  });

  it("keeps the same map while no anchor changes", () => {
    const ydoc = deckDoc();
    anchorFromRoom(ydoc, "c-shape", { slideId: "slide-a", elementId: "el-shape" });
    const { result } = renderHook(() => useDeckCommentAnchors(ydoc, true));
    const first = result.current;
    act(() => {
      ydoc.getMap("unrelated").set("k", 1);
    });
    expect(result.current).toBe(first);
  });

  it("reads and hears nothing for a viewer", () => {
    const ydoc = deckDoc();
    anchorFromRoom(ydoc, "c-slide", { slideId: "slide-a" });
    const on = vi.spyOn(ydoc, "on");
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => useDeckCommentAnchors(ydoc, enabled),
      { initialProps: { enabled: false } },
    );
    expect(result.current.size).toBe(0);
    expect(on).not.toHaveBeenCalled();

    rerender({ enabled: true });
    expect(result.current.size).toBe(1);
    const off = vi.spyOn(ydoc, "off");
    rerender({ enabled: false });
    expect(result.current.size).toBe(0);
    expect(off).toHaveBeenCalledWith("update", expect.any(Function));
  });

  it("is empty with no deck open", () => {
    const { result } = renderHook(() => useDeckCommentAnchors(null, true));
    expect(result.current.size).toBe(0);
  });
});
