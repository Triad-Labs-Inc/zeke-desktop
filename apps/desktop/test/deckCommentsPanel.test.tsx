// @vitest-environment jsdom
import type { DeckCommentAnchorPlace } from "@zeke/doc-format/deckEditing";
import {
  defaultStudioSlideTheme,
  type StudioSlidesDeck,
  studioSlideHeight,
  studioSlidesSchemaVersion,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import { newStudioSlideShape, newStudioSlideTextBox } from "@zeke/shared/studioSlidesObjects";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DocCommentEncoded } from "../src/docsIpc.ts";
import type { AnchoredCommentsMode } from "../src/renderer/lib/anchoredComments.ts";
import { DeckCommentsPanel } from "../src/renderer/components/deck-comments-panel.tsx";
import { deckCommentsView } from "../src/renderer/lib/deckComments.ts";
import { commentDraftsOf, keepCommentDraftsOf } from "../src/renderer/lib/commentDrafts.ts";
import type { DocCommentsController } from "../src/renderer/lib/useDocComments.ts";

/**
 * A deck's comments panel (boards B13, B14): the slide's open threads
 * with their pin numbers and what they are on, the whole deck's by
 * slide, the resolved ones on demand, and a selected thread's reply box
 * with its own Resolve button.
 */

afterEach(() => {
  cleanup();
  keepCommentDraftsOf([]);
});

const commentOf = (
  id: string,
  author: string,
  options: { resolved?: boolean; quote?: string; replies?: number } = {},
): DocCommentEncoded => ({
  _tag: "DocComment",
  id,
  docId: "deck-1",
  authorId: `u-${author}`,
  authorName: author,
  authorImage: null,
  quote: options.quote ?? "",
  body: `Note from ${author}`,
  mentionedUserIds: [],
  targetBlockId: null,
  resolvedAt: options.resolved === true ? "2026-12-01T10:00:00.000Z" : null,
  resolvedByUserId: options.resolved === true ? "u-ada" : null,
  resolvedByName: options.resolved === true ? "Ada" : null,
  createdAt: "2026-12-01T09:00:00.000Z",
  replies: Array.from({ length: options.replies ?? 0 }, (_, index) => ({
    _tag: "DocCommentReply",
    id: `${id}-r${index}`,
    commentId: id,
    authorId: "u-grace",
    authorName: "Grace",
    authorImage: null,
    body: `Reply ${index + 1}`,
    mentionedUserIds: [],
    createdAt: "2026-12-01T09:30:00.000Z",
  })),
});

const deck: StudioSlidesDeck = {
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides: [
    {
      id: "slide-a",
      elements: [
        {
          ...newStudioSlideTextBox("el-text"),
          y: 400,
          paragraphs: [{ runs: [{ text: "Revenue grew" }] }],
        },
        { ...newStudioSlideShape("el-shape", "rect", defaultStudioSlideTheme), y: 20 },
      ],
    },
    { id: "slide-b", elements: [] },
  ],
};

const comments = [
  commentOf("c-text", "Ada", { quote: "grew", replies: 2 }),
  commentOf("c-shape", "Grace"),
  commentOf("c-b", "Ada"),
  commentOf("c-gone", "Grace"),
  commentOf("c-done", "Ada", { resolved: true }),
];
const anchors = new Map<string, DeckCommentAnchorPlace>([
  ["c-text", { slideId: "slide-a", elementId: "el-text", range: { from: 8, to: 12 } }],
  ["c-shape", { slideId: "slide-a", elementId: "el-shape", range: null }],
  ["c-b", { slideId: "slide-b", elementId: null, range: null }],
  ["c-done", { slideId: "slide-a", elementId: "el-shape", range: null }],
]);

const controllerOf = (): DocCommentsController => ({
  comments,
  loading: false,
  error: null,
  createComment: vi.fn<DocCommentsController["createComment"]>(async () => null),
  replyToComment: vi.fn<DocCommentsController["replyToComment"]>(async () => null),
  setResolved: vi.fn<DocCommentsController["setResolved"]>(async () => null),
  drafts: commentDraftsOf({ accountId: "u-ada", workspaceId: "w", docId: "d" }),
});

function Harness({ controller }: { controller: DocCommentsController }) {
  const [mode, setMode] = useState<AnchoredCommentsMode>("scope");
  const [active, setActive] = useState<string | null>(null);
  return (
    <DeckCommentsPanel
      deck={deck}
      view={deckCommentsView(controller.comments, anchors, deck, "slide-a")}
      mode={mode}
      onModeChange={setMode}
      comments={controller}
      people={[]}
      activeCommentId={active}
      onSelectComment={setActive}
    />
  );
}

const cardOf = (author: string, index = 0) =>
  screen.getAllByRole("article", { name: `Comment by ${author}` })[index]!;

describe("a deck's comments panel", () => {
  it("lists the slide's open threads by pin, then the whole deck's by slide", async () => {
    const user = userEvent.setup();
    render(<Harness controller={controllerOf()} />);
    expect(screen.getByText("This slide · 2 open")).toBeTruthy();
    const shape = cardOf("Grace");
    expect(within(shape).getByText("On the shape")).toBeTruthy();
    expect(within(shape).getByText("1").dataset["pinNumber"]).toBe("1");
    const text = cardOf("Ada");
    expect(within(text).getByText("On “grew”")).toBeTruthy();
    expect(within(text).getByText("2 replies")).toBeTruthy();
    expect(screen.getByRole("button", { name: "1 resolved on this slide" })).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "All slides" }));
    expect(screen.getByText("All slides · 4 open")).toBeTruthy();
    expect(screen.getByRole("region", { name: "Slide 1" })).toBeTruthy();
    const slideB = screen.getByRole("region", { name: "Slide 2" });
    expect(within(slideB).getByText("On Slide 2")).toBeTruthy();
    const gone = screen.getByRole("region", { name: "Not on a slide" });
    expect(within(gone).getByText("Original target removed")).toBeTruthy();
    expect(screen.getByRole("button", { name: "1 resolved in this deck" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "This slide" }));
    expect(screen.getByText("This slide · 2 open")).toBeTruthy();
  });

  it("opens a thread with its replies, a reply box and its own Resolve button", async () => {
    const user = userEvent.setup();
    const controller = controllerOf();
    render(<Harness controller={controller} />);
    const text = cardOf("Ada");
    await user.click(within(text).getByRole("button", { expanded: false }));
    expect(within(text).getByText("Reply 2")).toBeTruthy();
    expect(within(text).queryByText("2 replies")).toBeNull();
    await user.type(within(text).getByRole("combobox", { name: "Reply" }), "Agreed{Enter}");
    expect(controller.replyToComment).toHaveBeenCalledWith("c-text", {
      body: "Agreed",
      mentionedUserIds: [],
    });
    await user.click(within(text).getByRole("button", { name: "Resolve" }));
    expect(controller.setResolved).toHaveBeenCalledWith("c-text", true);
  });

  it("shows the resolved threads on demand, with Reopen", async () => {
    const user = userEvent.setup();
    const controller = controllerOf();
    render(<Harness controller={controller} />);
    expect(screen.queryByText("Resolved by Ada")).toBeNull();
    await user.click(screen.getByRole("button", { name: "1 resolved on this slide" }));
    const resolved = cardOf("Ada", 1);
    await user.click(within(resolved).getByRole("button", { expanded: false }));
    expect(within(resolved).getByText("Resolved by Ada")).toBeTruthy();
    await user.click(within(resolved).getByRole("button", { name: "Reopen" }));
    expect(controller.setResolved).toHaveBeenCalledWith("c-done", false);
    await user.click(screen.getByRole("button", { name: "Hide resolved" }));
    expect(screen.getAllByRole("article", { name: "Comment by Ada" })).toHaveLength(1);
  });

  it("says so calmly when the slide has nothing open", () => {
    render(
      <DeckCommentsPanel
        deck={deck}
        view={deckCommentsView([], new Map(), deck, "slide-a")}
        mode="scope"
        onModeChange={() => {}}
        comments={{ ...controllerOf(), comments: [] }}
        people={[]}
        activeCommentId={null}
        onSelectComment={() => {}}
      />,
    );
    expect(screen.getByText("No open comments on this slide.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /resolved/ })).toBeNull();
  });
});
