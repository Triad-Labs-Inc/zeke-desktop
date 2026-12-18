import {
  applyDeckCommentAnchorToYDoc,
  deckCommentTextRange,
  deckRootNames,
  readDeckCommentAnchors,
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
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { makeSpaceDeck } from "../src/renderer/lib/spaceDeck.ts";

/**
 * A Space deck's comment anchors in the editor's copy (`spaceDeck.ts`):
 * the room writes them as remote updates, outside the maps undo tracks,
 * so an editor's undo and redo never take one away, and a text anchor
 * follows what the editor types.
 */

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

/** The room's anchor for `commentId`, written in its own copy and delivered as a remote update. */
const anchorFromRoom = (
  editor: Y.Doc,
  commentId: string,
  anchor: (room: Y.Doc) => Parameters<typeof applyDeckCommentAnchorToYDoc>[1],
) => {
  const room = new Y.Doc();
  Y.applyUpdate(room, Y.encodeStateAsUpdate(editor));
  const delta = applyDeckCommentAnchorToYDoc(room, anchor(room), commentId);
  if (delta === null) throw new Error("The room refused the anchor.");
  Y.applyUpdate(editor, delta, "remote");
};

const paragraphsOf = (ydoc: Y.Doc) => {
  const slide = ydoc.getMap<Y.Map<Y.Map<Y.Map<unknown>>>>(deckRootNames.slides).get("slide-a");
  const text = slide?.get("elements")?.get("el-text")?.get("paragraphs");
  if (!(text instanceof Y.Text)) throw new Error("No text box.");
  return text;
};

describe("comment anchors in an editor's deck", () => {
  it("are never undone or redone away, and a text anchor follows the typing", () => {
    const ydoc = new Y.Doc();
    writeDeckToYDoc(ydoc, seed);
    let time = 0;
    const deck = makeSpaceDeck(ydoc, { now: () => (time += 10_000) });

    expect(
      deck.apply([
        {
          type: "insert_text",
          slideId: "slide-a",
          elementId: "el-text",
          at: { paragraph: 0, offset: 0 },
          text: "Oh, ",
        },
      ]),
    ).toBeNull();
    anchorFromRoom(ydoc, "comment-slide", () => ({ slideId: "slide-a" }));
    anchorFromRoom(ydoc, "comment-shape", () => ({ slideId: "slide-a", elementId: "el-shape" }));
    // "world" in "Oh, Hello world".
    anchorFromRoom(ydoc, "comment-text", (room) => ({
      slideId: "slide-a",
      elementId: "el-text",
      range: deckCommentTextRange(paragraphsOf(room), 10, 15),
    }));
    const textOf = () => {
      const range = readDeckCommentAnchors(ydoc).get("comment-text")?.range;
      return range === undefined || range === null
        ? null
        : paragraphsOf(ydoc).toJSON().slice(range.from, range.to);
    };
    expect(textOf()).toBe("world");

    // Typing before the commented word, then undoing everything typed.
    expect(
      deck.apply([
        {
          type: "insert_text",
          slideId: "slide-a",
          elementId: "el-text",
          at: { paragraph: 0, offset: 10 },
          text: "big ",
        },
      ]),
    ).toBeNull();
    expect(textOf()).toBe("world");
    expect(deck.undo()).toBe(true);
    expect(deck.undo()).toBe(true);
    expect(deck.canUndo()).toBe(false);
    expect(deck.deck().slides[0]?.elements[0]).toMatchObject({
      paragraphs: [{ runs: [{ text: "Hello world" }] }],
    });
    expect([...ydoc.getMap(deckRootNames.commentAnchors).keys()].toSorted()).toEqual([
      "comment-shape",
      "comment-slide",
      "comment-text",
    ]);
    expect(textOf()).toBe("world");
    expect(deck.redo()).toBe(true);
    expect(textOf()).toBe("world");

    // Deleting the shape hides its anchor; undoing the delete shows it again.
    expect(
      deck.apply([{ type: "remove_elements", slideId: "slide-a", elementIds: ["el-shape"] }]),
    ).toBeNull();
    expect(readDeckCommentAnchors(ydoc).has("comment-shape")).toBe(false);
    expect(deck.undo()).toBe(true);
    expect(readDeckCommentAnchors(ydoc).get("comment-shape")).toEqual({
      slideId: "slide-a",
      elementId: "el-shape",
      range: null,
    });
    deck.destroy();
  });
});
