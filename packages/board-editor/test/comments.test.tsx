import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  applyWhiteboardCommentAnchorToYDoc,
  deleteWhiteboardItems,
  moveWhiteboardItems,
  type NewWhiteboardItem,
  readWhiteboardFromYDoc,
  type WhiteboardCommentPlace,
  whiteboardItemText,
} from "@zeke/doc-format/whiteboardEditing";
import type { WhiteboardCardTarget } from "@zeke/shared/whiteboard";
import { createRef, useState } from "react";
import { describe, expect, it, vi } from "vitest";
import type * as Y from "yjs";
import { BoardEditor, type BoardEditorHandle, type BoardEditorProps } from "../src/BoardEditor.tsx";
import type {
  BoardCommentPin,
  BoardCommentPlaces,
  BoardComments,
  BoardNewComment,
} from "../src/comments.ts";
import {
  arrow,
  boardWith,
  cardItem,
  click,
  copyOf,
  fakeCards,
  openBoard,
  pen,
  press,
  ready,
  sticky,
} from "./helpers.ts";

const anchor = (ydoc: Y.Doc, id: string, place: WhiteboardCommentPlace) => {
  if (applyWhiteboardCommentAnchorToYDoc(ydoc, place, id) === null) throw new Error("Refused");
};

/** What the board tells of its comments, as numbered lines. */
const told = (places: BoardCommentPlaces | null) =>
  Object.fromEntries([...(places ?? [])].map(([id, { label, order }]) => [id, [order, label]]));

const commented = (items: ReadonlyArray<NewWhiteboardItem>) => {
  const started: Array<BoardNewComment> = [];
  const board = openBoard(boardWith(items), { onComment: (comment) => started.push(comment) });
  board.controller.setCanComment(true);
  return { ...board, started, places: () => told(board.controller.snapshot().commentPlaces) };
};

describe("where comments stand", () => {
  it("is read in the order of the board, all on one item together", () => {
    const { ydoc, places } = commented([
      sticky("right", 400, 10, { text: "Second" }),
      sticky("left", 0, 0, { text: "First" }),
      sticky("below", 0, 500, { text: "Last" }),
    ]);
    anchor(ydoc, "c1", { itemId: "below" });
    anchor(ydoc, "c2", { itemId: "right" });
    anchor(ydoc, "c3", { x: 200, y: 30 });
    anchor(ydoc, "c4", { itemId: "left" });
    anchor(ydoc, "c5", { itemId: "right" });
    expect(places()).toEqual({
      c4: [0, "On “First”"],
      c3: [1, "On the board"],
      c2: [2, "On “Second”"],
      c5: [2, "On “Second”"],
      c1: [3, "On “Last”"],
    });
    moveWhiteboardItems(ydoc, ["below"], 0, -900);
    expect(places()["c1"]).toEqual([0, "On “Last”"]);
  });

  it("is said in words that never tell what a card shows", () => {
    const targets: ReadonlyArray<readonly [WhiteboardCardTarget["kind"], string]> = [
      ["doc", "On a doc card"],
      ["sheets", "On a sheet card"],
      ["slides", "On a slides card"],
      ["message", "On a message card"],
    ];
    const id = "11111111-1111-4111-8111-111111111111";
    const { ydoc, controller, started, places } = commented([
      ...targets.map(([kind]) =>
        cardItem(
          kind,
          kind === "message" ? { kind, channelId: id, messageId: id } : { kind, docId: id },
        ),
      ),
      { id: "picture", type: "picture", box: [0, 0, 10, 10], assetId: id },
      pen("pen", [
        [0, 0],
        [9, 9],
      ]),
      arrow("arrow", [0, 0], [50, 50]),
      sticky("empty", 0, 0),
      sticky("long", 0, 0, { text: `We never\n tell them ${"it failed ".repeat(20)}` }),
    ]);
    controller.setCards(fakeCards(ready({ title: "Layoffs", label: "Doc, Layoffs" })).host);
    const { items } = readWhiteboardFromYDoc(ydoc);
    for (const item of items) anchor(ydoc, item.id, { itemId: item.id });
    const labels = Object.fromEntries(
      Object.entries(places()).map(([key, [, label]]) => [key, label]),
    );
    expect(labels).toEqual({
      ...Object.fromEntries(targets),
      picture: "On a picture",
      pen: "On a drawing",
      arrow: "On an arrow",
      empty: "On a sticky",
      long: "On “We never tell them it failed it failed…”",
    });
    controller.select(["doc"]);
    controller.startComment();
    controller.select(["long"]);
    controller.startComment();
    expect(started).toEqual([
      { place: { itemId: "doc" }, quote: "" },
      { place: { itemId: "long" }, quote: "We never tell them it failed it failed…" },
    ]);
  });

  it("names no kind of card until this person's own shows, and no longer once it is lost", () => {
    const { ydoc, controller, places } = commented([cardItem("card"), sticky("a", 600, 0)]);
    anchor(ydoc, "c1", { itemId: "card" });
    expect(places()).toEqual({ c1: [0, "On a card"] });
    const cards = fakeCards();
    controller.setCards(cards.host);
    cards.host.subscribe(() => controller.cardsChanged());
    const waiting = controller.snapshot().commentPlaces;
    for (const status of ["loading", "locked", "failed"] as const) {
      cards.set({ status });
      expect(places()).toEqual({ c1: [0, "On a card"] });
    }
    expect(controller.snapshot().commentPlaces).toBe(waiting);
    cards.set(ready());
    expect(places()).toEqual({ c1: [0, "On a doc card"] });
    cards.set({ status: "locked" });
    expect(places()).toEqual({ c1: [0, "On a card"] });
  });

  it("is kept for a deleted item, and stands again once the delete is undone", () => {
    const { ydoc, controller, places } = commented([sticky("a", 0, 0, { text: "Gone" })]);
    anchor(ydoc, "c1", { itemId: "a" });
    controller.select(["a"]);
    controller.deleteSelected();
    expect(places()).toEqual({ c1: [null, "On an item that was deleted"] });
    expect(controller.showComment("c1")).toBe(false);
    controller.undo();
    expect(places()).toEqual({ c1: [0, "On “Gone”"] });
    expect(controller.showComment("c1")).toBe(true);
  });

  it("is the same map until something in it differs", () => {
    const { ydoc, controller } = commented([
      sticky("a", 0, 0, { text: "One" }),
      sticky("b", 300, 0),
    ]);
    anchor(ydoc, "c1", { itemId: "a" });
    const before = controller.snapshot().commentPlaces;
    moveWhiteboardItems(ydoc, ["b"], 40, 0);
    expect(controller.snapshot().commentPlaces).toBe(before);
    whiteboardItemText(ydoc, "a")?.insert(3, " more");
    expect(controller.snapshot().commentPlaces).not.toBe(before);
  });
});

const opened = (canEdit = true) => {
  const started: Array<BoardNewComment> = [];
  const board = openBoard(boardWith([sticky("a", 100, 100, { text: "Hi" })]), {
    canEdit,
    onComment: (comment) => started.push(comment),
  });
  board.controller.setCanComment(true);
  return { ...board, started };
};

describe("the comment tool", () => {
  it("comments on what is clicked or on the spot, once each time it is chosen", () => {
    const { controller, started, writes, sent } = opened();
    controller.setTool("comment");
    click(controller, 150, 150);
    expect(started).toEqual([{ place: { itemId: "a" }, quote: "Hi" }]);
    expect(controller.snapshot().tool).toBe("select");
    click(controller, 600, 600);
    expect(started).toHaveLength(1);
    controller.setTool("comment");
    click(controller, 600, 500);
    expect(started[1]).toEqual({ place: { x: 600, y: 500 }, quote: "" });
    // The others see a pointer, and nothing of the comment.
    expect(writes()).toBe(0);
    expect(JSON.stringify(sent)).not.toContain("omment");
  });

  it("is all there is, with selecting, for someone who may comment and not edit", () => {
    const { controller, started, items } = opened(false);
    for (const tool of ["sticky", "pen", "frame"] as const) {
      controller.setTool(tool);
      expect(controller.snapshot().tool).toBe("select");
    }
    controller.setTool("comment");
    controller.placeWithKeyboard();
    expect(started).toEqual([{ place: { x: 500, y: 400 }, quote: "" }]);
    press(controller, [150, 150], [300, 300]);
    controller.pointerUp({ x: 300, y: 300, shift: false, alt: false, pressure: null });
    expect(items()[0]).toMatchObject({ box: [100, 100, 100, 100] });
  });

  it("goes with the right to comment, whatever was chosen", () => {
    const { controller, started } = opened();
    controller.setTool("comment");
    controller.setCanEdit(false);
    expect(controller.snapshot().tool).toBe("comment");
    controller.setCanComment(false);
    expect(controller.snapshot()).toMatchObject({ tool: "select", commentPlaces: null });
    controller.setTool("comment");
    controller.startComment();
    click(controller, 150, 150);
    expect(started).toEqual([]);
  });
});

const noPeople: ReadonlyArray<never> = [];
const pinsOf = (...ids: ReadonlyArray<string>): ReadonlyArray<BoardCommentPin> =>
  ids.map((id, index) => ({ id, number: index + 1, replies: index }));

interface HostProps {
  readonly board: Omit<BoardEditorProps, "canEdit" | "theme" | "people" | "onCursor" | "comments"> &
    Partial<BoardEditorProps>;
  readonly pins: ReadonlyArray<BoardCommentPin>;
  readonly mayComment?: boolean;
  readonly onOpen: (id: string) => void;
  readonly onPlaces: (places: BoardCommentPlaces) => void;
}

/** Holds what the app does of the comments: the open thread and the one being written. */
function Host({ board, pins, mayComment = true, onOpen, onPlaces }: HostProps) {
  const [place, setPlace] = useState<WhiteboardCommentPlace | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const box = (label: string) => (
    <form aria-label="New comment">
      <p>{label}</p>
      <textarea aria-label="Words" autoFocus />
      <button type="button" onClick={() => setPlace(null)}>
        Drop
      </button>
    </form>
  );
  const comments: BoardComments = {
    pins,
    openId,
    onOpen: (id) => {
      onOpen(id);
      setOpenId(id);
    },
    onPlaces,
    onStart: (comment) => setPlace(comment.place),
    draft: place === null ? null : { place, box },
  };
  return (
    <BoardEditor
      canEdit
      theme="light"
      people={noPeople}
      onCursor={() => undefined}
      {...board}
      {...(mayComment ? { comments } : {})}
    />
  );
}

const open = (ydoc: Y.Doc, pins: ReadonlyArray<BoardCommentPin>) => {
  const ref = createRef<BoardEditorHandle>();
  const onOpen = vi.fn<(id: string) => void>();
  const onPlaces = vi.fn<(places: BoardCommentPlaces) => void>();
  const host = (more: Partial<BoardEditorProps> = {}, mayComment = true) => (
    <Host
      board={{ ref, ydoc, ...more }}
      pins={pins}
      mayComment={mayComment}
      onOpen={onOpen}
      onPlaces={onPlaces}
    />
  );
  const view = render(host());
  act(() => ref.current?.showEverything());
  return {
    ref,
    onOpen,
    onPlaces,
    rerender: (more: Partial<BoardEditorProps>, mayComment = true) =>
      view.rerender(host(more, mayComment)),
    user: userEvent.setup(),
    canvas: screen.getByRole("application", { name: "Whiteboard" }),
  };
};
const pinNamed = (name: string | RegExp) => screen.getByRole("button", { name });
const placeOf = (pin: HTMLElement) =>
  (/translate\((-?\d+)px, (-?\d+)px\)/.exec(pin.style.transform) ?? []).slice(1).map(Number);
const frames = async () => {
  for (let count = 0; count < 3; count += 1) {
    await act(() => new Promise((done) => requestAnimationFrame(() => done(undefined))));
  }
};

const board = () => {
  const ydoc = boardWith([
    sticky("a", 0, 0, { text: "First" }),
    sticky("b", 300, 0, { text: "Second" }),
  ]);
  anchor(ydoc, "c1", { itemId: "a" });
  anchor(ydoc, "c2", { itemId: "b" });
  anchor(ydoc, "c3", { itemId: "b" });
  return ydoc;
};

describe("pins", () => {
  it("say what they are, and show which thread is open", async () => {
    const { user, onOpen } = open(board(), pinsOf("c1", "c2", "c3"));
    const names = within(screen.getByRole("group", { name: "Comments on this board" }))
      .getAllByRole("button")
      .map((pin) => pin.getAttribute("aria-label"));
    expect(names).toEqual([
      "Comment 1, on “First”",
      "Comment 2, on “Second”, 1 reply",
      "Comment 3, on “Second”, 2 replies",
    ]);
    await user.click(pinNamed(/^Comment 2/));
    expect(onOpen).toHaveBeenCalledWith("c2");
    expect(pinNamed(/^Comment 2/).getAttribute("aria-pressed")).toBe("true");
    expect(pinNamed(/^Comment 1/).getAttribute("aria-pressed")).toBe("false");
  });

  it("stand side by side on one item, follow it at once, and keep off what was deleted", async () => {
    const ydoc = board();
    const { other, sync } = copyOf(ydoc);
    open(ydoc, pinsOf("c1", "c2", "c3"));
    await frames();
    const [x2, y2] = placeOf(pinNamed(/^Comment 2/));
    const [x3, y3] = placeOf(pinNamed(/^Comment 3/));
    expect(y3).toBe(y2);
    expect(Math.abs(x2! - x3!)).toBeGreaterThanOrEqual(24);
    const before = placeOf(pinNamed(/^Comment 1/));
    moveWhiteboardItems(other, ["a"], 40, 60);
    act(sync);
    await frames();
    const after = placeOf(pinNamed(/^Comment 1/));
    expect(after[1]! - before[1]!).toBeGreaterThan(30);
    deleteWhiteboardItems(other, ["a"]);
    act(sync);
    expect(screen.queryByRole("button", { name: /^Comment 1/ })).toBeNull();
  });

  it("follow an item someone else is still dragging", async () => {
    const { rerender } = open(board(), pinsOf("c1", "c2", "c3"));
    await frames();
    const before = placeOf(pinNamed(/^Comment 1/));
    rerender({
      people: [
        {
          id: "p1",
          name: "Priya",
          color: "#2f7d4f",
          cursor: {
            pointer: { x: 10, y: 10 },
            itemIds: ["a"],
            drag: { dx: 0, dy: 80 },
            stroke: null,
          },
        },
      ],
    });
    await act(() => new Promise((done) => setTimeout(done, 400)));
    expect(placeOf(pinNamed(/^Comment 1/))[1]).not.toBe(before[1]);
  });

  it("are one stop for Tab, then the arrow keys go in their order, and Escape to the board", async () => {
    const { user, canvas, onOpen } = open(board(), pinsOf("c1", "c2", "c3"));
    act(() => screen.getByRole("listbox").focus());
    await user.tab();
    expect(document.activeElement).toBe(pinNamed(/^Comment 1/));
    await user.keyboard("{ArrowRight}{ArrowRight}{ArrowRight}{Enter}");
    expect(document.activeElement).toBe(pinNamed(/^Comment 3/));
    expect(onOpen).toHaveBeenCalledWith("c3");
    // The board's own keys mean nothing on a pin.
    await user.keyboard("{Delete}s");
    expect(pinNamed("Select").getAttribute("aria-pressed")).toBe("true");
    await user.keyboard("{Escape}");
    expect(document.activeElement).toBe(canvas);
  });

  it("come and go with the right to comment", () => {
    const { rerender, onPlaces } = open(board(), pinsOf("c1", "c2", "c3"));
    expect(told(onPlaces.mock.lastCall![0])["c1"]).toEqual([0, "On “First”"]);
    expect(pinNamed("Comment")).toBeTruthy();
    rerender({}, false);
    expect(screen.queryByRole("group", { name: "Comments on this board" })).toBeNull();
    expect(screen.queryByRole("button", { name: /omment/ })).toBeNull();
  });
});

const bar = () => screen.getByRole("toolbar", { name: "Selection" });

const said = () => [
  screen.getByRole("form", { name: "New comment" }).querySelector("p")?.textContent,
  pinNamed(/^Comment 1/).getAttribute("aria-label"),
];

describe("writing a comment", () => {
  it("opens a box that says what it is on, and gives the focus back", async () => {
    const { user, canvas, ref } = open(boardWith([sticky("a", 0, 0, { text: "First" })]), []);
    act(() => screen.getByRole("listbox").focus());
    act(() => ref.current?.startComment());
    expect(screen.getByRole("form", { name: "New comment" }).textContent).toContain("On “First”");
    // What is typed is never a tool's key, nor a delete of the item.
    await user.keyboard("spare{Backspace}");
    expect(screen.getByLabelText<HTMLTextAreaElement>("Words").value).toBe("spar");
    await user.click(screen.getByRole("button", { name: "Drop" }));
    expect(document.activeElement).toBe(screen.getByRole("listbox"));

    act(() => canvas.focus());
    await user.keyboard("{Escape}c");
    fireEvent.pointerDown(canvas, { clientX: 5, clientY: 5, button: 0, buttons: 1 });
    expect(screen.getByRole("form", { name: "New comment" }).textContent).toContain("On the board");
    await user.click(screen.getByRole("button", { name: "Drop" }));
    expect(document.activeElement).toBe(canvas);
  });

  it("says a card's kind in its box and on its pin only while the card shows", () => {
    const ydoc = boardWith([cardItem("card")]);
    anchor(ydoc, "c1", { itemId: "card" });
    const cards = fakeCards({ status: "locked" });
    const { ref, rerender } = open(ydoc, pinsOf("c1"));
    rerender({ cards: cards.host });
    act(() => screen.getByRole("listbox").focus());
    act(() => ref.current?.startComment());
    expect(said()).toEqual(["On a card", "Comment 1, on a card"]);
    act(() => cards.set(ready()));
    expect(said()).toEqual(["On a doc card", "Comment 1, on a doc card"]);
    act(() => cards.set({ status: "locked" }));
    expect(said()).toEqual(["On a card", "Comment 1, on a card"]);
  });

  it("goes on when its item is deleted under it", async () => {
    const ydoc = boardWith([sticky("a", 0, 0, { text: "First" })]);
    const { user, ref } = open(ydoc, []);
    act(() => screen.getByRole("listbox").focus());
    act(() => ref.current?.startComment());
    await user.keyboard("Keep this");
    act(() => {
      deleteWhiteboardItems(ydoc, ["a"]);
    });
    expect(screen.getByRole("form").textContent).toContain("On an item that was deleted");
    expect(screen.getByLabelText<HTMLTextAreaElement>("Words").value).toBe("Keep this");
  });

  it("is offered over a selection, to a commenter with nothing that edits", async () => {
    const { user, rerender } = open(boardWith([sticky("a", 0, 0, { text: "First" })]), []);
    act(() => screen.getByRole("listbox").focus());
    expect(within(bar()).getByRole("button", { name: "Delete" })).toBeTruthy();
    rerender({ canEdit: false });
    expect(
      within(bar())
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(["Comment"]);
    const tools = screen.getByRole("toolbar", { name: "Tools" });
    expect(
      within(tools)
        .getAllByRole("button")
        .map((button) => button.getAttribute("aria-label")),
    ).toEqual(["Select", "Comment"]);
    await user.click(within(bar()).getByRole("button", { name: "Comment" }));
    expect(screen.getByRole("form").textContent).toContain("On “First”");
  });
});
