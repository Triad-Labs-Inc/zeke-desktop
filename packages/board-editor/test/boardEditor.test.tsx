import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { NewWhiteboardItem } from "@zeke/doc-format/whiteboardEditing";
import {
  deleteWhiteboardItems,
  moveWhiteboardItems,
  readWhiteboardFromYDoc,
} from "@zeke/doc-format/whiteboardEditing";
import { createRef } from "react";
import { describe, expect, it, vi } from "vitest";
import type { BoardAsk } from "../src/ask.ts";
import { BoardEditor, type BoardEditorHandle, type BoardStatus } from "../src/BoardEditor.tsx";
import { BoardController } from "../src/boardController.ts";
import type { BoardCardHost } from "../src/cards.ts";
import { boardClipboardType } from "../src/clipboard.ts";
import type { BoardComments } from "../src/comments.ts";
import type { BoardPictureHost } from "../src/pictures.ts";
import { boardTools, toolNames } from "../src/tools.ts";
import { boardWith, sticky } from "./helpers.ts";

const open = (
  items: ReadonlyArray<NewWhiteboardItem>,
  props: Partial<Parameters<typeof BoardEditor>[0]> = {},
) => {
  const ydoc = boardWith(items);
  const ref = createRef<BoardEditorHandle>();
  const statuses: Array<BoardStatus> = [];
  const onStatus = (status: BoardStatus) => statuses.push(status);
  const onCursor = vi.fn<Parameters<typeof BoardEditor>[0]["onCursor"]>();
  const board = (more: Partial<Parameters<typeof BoardEditor>[0]> = {}) => (
    <BoardEditor
      ref={ref}
      ydoc={ydoc}
      boardId="board"
      canEdit
      theme="light"
      people={nobody}
      onCursor={onCursor}
      onStatus={onStatus}
      {...props}
      {...more}
    />
  );
  const view = render(board());
  return {
    ydoc,
    ref,
    statuses,
    onCursor,
    rerender: (more: Partial<Parameters<typeof BoardEditor>[0]>) => view.rerender(board(more)),
    unmount: view.unmount,
    items: () => readWhiteboardFromYDoc(ydoc).items,
    canvas: screen.getByRole("application", { name: "Whiteboard" }),
    user: userEvent.setup(),
  };
};
const nobody: ReadonlyArray<never> = [];

const three = [
  sticky("a", 0, 0, { text: "First" }),
  sticky("b", 200, 0, { text: "Second" }),
  sticky("c", 0, 300, { text: "Third" }),
];
const field = () => screen.getByLabelText<HTMLTextAreaElement>("Text", { selector: "textarea" });
const list = () => screen.getByRole("listbox", { name: /Items on this board/ });

describe("the tools", () => {
  it("each have a name and a key", async () => {
    const { canvas, user } = open([]);
    act(() => canvas.focus());
    for (const tool of boardTools) {
      const name = toolNames[tool];
      const button = screen.getByRole("button", { name });
      const key = button.getAttribute("aria-keyshortcuts")!;
      await user.keyboard(key.toLowerCase());
      expect(button.getAttribute("aria-pressed")).toBe("true");
    }
    await user.keyboard("{Escape}");
    expect(screen.getByRole("button", { name: "Select" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
  });

  it("make and fill a sticky from the keyboard alone, and take it back", async () => {
    const { canvas, user, items } = open([]);
    act(() => canvas.focus());
    await user.keyboard("s{Enter}");
    expect(document.activeElement).toBe(field());
    await user.keyboard("Buy milk{Tab}and eggs{Escape}");
    expect(items()).toMatchObject([{ text: "Buy milk" }, { text: "and eggs" }]);
    expect(document.activeElement).toBe(canvas);
    await user.keyboard("{Control>}z{/Control}");
    expect(items()).toMatchObject([{ text: "Buy milk" }, { text: "" }]);
    await user.keyboard("{Delete}");
    expect(items()).toHaveLength(1);
  });

  it("offer a picture only where the host takes them, and place what it stores", async () => {
    const plain = open([]);
    expect(screen.queryByRole("button", { name: "Add" })).toBeNull();
    plain.unmount();
    const upload = vi.fn<NonNullable<BoardPictureHost["upload"]>>(() =>
      Promise.resolve({ assetId: "asset-1", width: 800, height: 400 }),
    );
    const pictures = { resolve: () => Promise.reject(new Error("gone")), upload };
    const { items, user } = open([], { pictures });
    await user.click(screen.getByRole("button", { name: "Add" }));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /Picture/ }));
    const file = new File(["x"], "a.png", { type: "image/png" });
    await user.upload(screen.getByLabelText("Picture", { selector: "input" }), file);
    await waitFor(() => expect(items()).toHaveLength(1));
    expect(items()[0]).toMatchObject({
      type: "picture",
      assetId: "asset-1",
      box: [-240, -120, 480, 240],
    });
  });

  it("show the selection's bar, and colour and delete from it", async () => {
    const { canvas, user, items } = open(three);
    act(() => canvas.focus());
    await user.keyboard("{Control>}a{/Control}");
    const bar = screen.getByRole("toolbar", { name: "Selection" });
    await user.click(within(bar).getByRole("button", { name: "Pink" }));
    expect(items().map((item) => "color" in item && item.color)).toEqual(["pink", "pink", "pink"]);
    await user.click(within(bar).getByRole("button", { name: "Delete" }));
    expect(items()).toEqual([]);
    expect(screen.queryByRole("toolbar", { name: "Selection" })).toBeNull();
  });
});

describe("the list of items", () => {
  it("goes through the board in reading order, says each, and opens its text", async () => {
    const { user, items } = open(three);
    act(() => list().focus());
    const current = () => document.getElementById(list().getAttribute("aria-activedescendant")!)!;
    expect(current().textContent).toBe("Sticky, First");
    expect(current().getAttribute("aria-setsize")).toBe("3");
    await user.keyboard("{ArrowDown}");
    expect(current().textContent).toBe("Sticky, Second");
    expect(current().getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("Sticky, Second, selected")).toBeTruthy();
    await user.keyboard("{End}");
    expect(current().textContent).toBe("Sticky, Third");
    await user.keyboard("{Enter}");
    expect(document.activeElement).toBe(field());
    await user.keyboard("!{Escape}");
    expect(items()[2]).toMatchObject({ text: "Third!" });
    expect(document.activeElement).toBe(list());
  });

  it("frames the board only while no one item is marked", async () => {
    const { user } = open(three);
    act(() => list().focus());
    expect(list().hasAttribute("data-item-marked")).toBe(true);
    // Space lets go of the item: only the frame says where the keyboard is now.
    await user.keyboard(" ");
    expect(screen.queryByRole("option", { selected: true })).toBeNull();
    expect(list().hasAttribute("data-item-marked")).toBe(false);
    await user.keyboard("{ArrowDown}");
    expect(list().hasAttribute("data-item-marked")).toBe(true);
  });

  it("starts from the first item when the one last visited is gone", async () => {
    const { canvas, user, ydoc } = open(three);
    act(() => list().focus());
    await user.keyboard("{End}");
    act(() => canvas.focus());
    act(() => ydoc.getMap("items").delete("c"));
    act(() => list().focus());
    expect(screen.getByRole("option", { selected: true }).textContent).toBe("Sticky, First");
  });

  it("keeps few items in the page, however many there are", () => {
    open(Array.from({ length: 2_000 }, (_, index) => sticky(`s${index}`, index * 200, 0)));
    act(() => list().focus());
    fireEvent.keyDown(list(), { key: "End" });
    expect(screen.getAllByRole("option").length).toBeLessThan(15);
    expect(screen.getAllByRole("option").at(-1)!.getAttribute("aria-posinset")).toBe("2000");
  });
});

describe("the host's side", () => {
  it("outlines what it is told an agent changed, and brings it into view", () => {
    const outline = vi.spyOn(BoardController.prototype, "setChangedItems");
    const cover = vi.spyOn(BoardController.prototype, "setCoveredTop");
    const changed = [{ id: "a", kind: "added" }] as const;
    const { ref, rerender, items } = open(three);
    expect(outline).toHaveBeenLastCalledWith([]);
    rerender({ changedItems: changed, coveredTop: 52 });
    expect(outline).toHaveBeenLastCalledWith(changed);
    expect(cover).toHaveBeenLastCalledWith(52);
    expect(document.querySelector<HTMLElement>(".zeke-board-notice-place")?.style.top).toBe("68px");
    expect(ref.current!.showItems(["a"])).toBe(true);
    expect(ref.current!.showItems(["gone"])).toBe(false);
    expect(items()).toHaveLength(3);
    rerender({});
    expect(outline).toHaveBeenLastCalledWith([]);
    vi.restoreAllMocks();
  });

  it("hears the look, the zoom and how full the board is, and sets the look", () => {
    const { statuses, ref, unmount, onCursor } = open(three);
    expect(statuses.at(-1)).toMatchObject({
      look: "clean",
      itemCount: 3,
      canEdit: true,
      fullness: { level: "roomy" },
    });
    act(() => ref.current!.setLook("sketchy"));
    expect(statuses.at(-1)).toMatchObject({ look: "sketchy" });
    expect(ref.current!.showPerson("nobody")).toBe(false);
    act(() => {
      fireEvent.pointerMove(screen.getByRole("application"), { clientX: 5, clientY: 5 });
    });
    unmount();
    expect(onCursor).toHaveBeenLastCalledWith(null);
  });

  it("can select, delete, undo and redo as the app's menu does", () => {
    const { ref, items } = open(three);
    act(() => ref.current!.selectAll());
    act(() => ref.current!.deleteSelected());
    expect(items()).toEqual([]);
    act(() => ref.current!.undo());
    expect(items()).toHaveLength(3);
    act(() => ref.current!.redo());
    expect(items()).toEqual([]);
  });

  it("leaves the app's Back and Forward keys alone, and orders items with the bare ones", () => {
    const { canvas, ref, items } = open(three);
    act(() => canvas.focus());
    act(() => ref.current!.selectAll());
    for (const key of ["[", "]", "t", "k", ","]) {
      expect(fireEvent.keyDown(canvas, { key, metaKey: true })).toBe(true);
    }
    act(() => list().focus());
    fireEvent.keyDown(list(), { key: "Home" });
    expect(fireEvent.keyDown(list(), { key: "]" })).toBe(false);
    expect(items().map(({ id }) => id)).toEqual(["b", "c", "a"]);
    expect(fireEvent.keyDown(list(), { key: "[" })).toBe(false);
    expect(items().map(({ id }) => id)).toEqual(["a", "b", "c"]);
  });

  it("writes a step of the arrow keys still waiting when the window closes", () => {
    const { canvas, ref, items } = open([sticky("a", 0, 0)]);
    act(() => canvas.focus());
    act(() => ref.current!.selectAll());
    fireEvent.keyDown(canvas, { key: "ArrowRight" });
    expect(items()).toMatchObject([{ box: [0, 0, 100, 100] }]);
    fireEvent(window, new Event("pagehide"));
    expect(items()).toMatchObject([{ box: [4, 0, 100, 100] }]);
  });

  it("closes the text and hides the tools when the person may no longer edit", async () => {
    const { canvas, user, rerender, items } = open(three);
    act(() => canvas.focus());
    await user.keyboard("{Control>}a{/Control}{Escape}s{Enter}Half");
    rerender({ canEdit: false });
    expect(field().hidden).toBe(true);
    expect(screen.queryByRole("toolbar", { name: "Tools" })).toBeNull();
    expect(items()).toHaveLength(4);
    act(() => canvas.focus());
    await user.keyboard("{Control>}a{/Control}{Delete}s{Enter}");
    expect(items()).toHaveLength(4);
  });
});

const clipboard = (data: Readonly<Record<string, string>>, files: ReadonlyArray<File> = []) => {
  const kept = new Map(Object.entries(data));
  return {
    files,
    getData: (type: string) => kept.get(type) ?? "",
    setData: (type: string, value: string) => void kept.set(type, value),
  };
};

describe("the clipboard", () => {
  it("carries items between boards, and plain words from anywhere", () => {
    const { canvas, items } = open(three);
    act(() => canvas.focus());
    fireEvent.keyDown(canvas, { key: "a", ctrlKey: true });
    const data = clipboard({});
    fireEvent.cut(canvas, { clipboardData: data });
    expect(items()).toEqual([]);
    expect(data.getData("text/plain")).toBe("First\n\nSecond\n\nThird");
    expect(data.getData(boardClipboardType)).not.toBe("");
    fireEvent.paste(canvas, { clipboardData: data });
    expect(items().map((item) => "text" in item && item.text)).toEqual([
      "First",
      "Second",
      "Third",
    ]);
    fireEvent.paste(canvas, { clipboardData: clipboard({ "text/plain": "Hello" }) });
    expect(items().at(-1)).toMatchObject({ type: "sticky", text: "Hello" });
  });

  it("is the text field's own while someone types", async () => {
    const { canvas, user, items } = open([]);
    act(() => canvas.focus());
    await user.keyboard("s{Enter}");
    fireEvent.paste(field(), { clipboardData: clipboard({ "text/plain": "Hello" }) });
    expect(items()).toHaveLength(1);
  });
});

const asking = (isOpen = false) => ({
  isOpen,
  onToggle: vi.fn<BoardAsk["onToggle"]>(),
  onSelect: vi.fn<BoardAsk["onSelect"]>(),
});

describe("asking an agent", () => {
  it("is on no board whose host does not offer it", async () => {
    const { user, canvas } = open(three);
    canvas.focus();
    await user.keyboard("{Meta>}a{/Meta}q");
    expect(screen.queryByRole("button", { name: /Ask an agent/ })).toBeNull();
  });

  it("opens from the tools, from the bar over the selection, and with its key", async () => {
    const ask = asking();
    const { user, canvas, rerender } = open(three, { ask });
    await user.click(screen.getByRole("button", { name: "Ask an agent" }));
    canvas.focus();
    await user.keyboard("{Meta>}a{/Meta}");
    await user.click(screen.getByRole("button", { name: "Ask an agent about this" }));
    expect(ask.onToggle).toHaveBeenCalledTimes(2);
    canvas.focus();
    await user.keyboard("q");
    expect(ask.onToggle).toHaveBeenCalledTimes(3);
    // The host's box takes the place of the bar.
    rerender({ ask: { ...ask, isOpen: true } });
    expect(screen.queryByRole("toolbar", { name: "Selection" })).toBeNull();
  });

  it("leaves its key to the words being typed, and to those who may not edit", async () => {
    const ask = asking();
    const { user, canvas, rerender } = open(three, { ask });
    canvas.focus();
    await user.keyboard("s{Enter}");
    await user.type(field(), "quick question");
    expect(ask.onToggle).not.toHaveBeenCalled();
    rerender({ ask, canEdit: false });
    canvas.focus();
    await user.keyboard("q");
    expect(ask.onToggle).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /Ask an agent/ })).toBeNull();
  });

  it("tells what is selected once each time that changes", async () => {
    const ask = asking();
    const { user, canvas, ydoc } = open(three, { ask });
    canvas.focus();
    await user.keyboard("{Meta>}a{/Meta}");
    act(() => moveWhiteboardItems(ydoc, ["a"], 10, 10));
    act(() => deleteWhiteboardItems(ydoc, ["b"]));
    expect(ask.onSelect.mock.calls.map(([{ ids, counts }]) => [ids.length, counts])).toEqual([
      [0, {}],
      [3, { sticky: 3 }],
      [2, { sticky: 2 }],
    ]);
  });
});

const cardHost = (status: "ready" | "locked") => {
  const content = {
    title: "Salaries",
    place: "Sheet",
    body: { kind: "note", text: "" },
    footer: null,
    label: "Sheet, Salaries",
  } as const;
  return {
    get: () => (status === "ready" ? { status, content } : { status }),
    show: () => undefined,
    subscribe: () => () => undefined,
    open: vi.fn<(target: unknown) => void>(),
    readLink: () => Promise.resolve(null),
    search: () => () => undefined,
    choices: () => null,
  } satisfies BoardCardHost;
};

describe("on a phone", () => {
  const phone = { insets: { bottom: 34, left: 0, right: 0 } };
  const openPhone = (canEdit = true) => {
    const ydoc = boardWith([sticky("a", 0, 0, { text: "One" })]);
    render(
      <BoardEditor
        ydoc={ydoc}
        canEdit={canEdit}
        theme="light"
        people={[]}
        onCursor={() => undefined}
        phone={phone}
      />,
    );
    return ydoc;
  };

  it("has its tools at the bottom, with what goes with the one in use over them", async () => {
    const user = userEvent.setup();
    openPhone();
    const tools = within(screen.getByRole("toolbar", { name: "Tools" }));
    expect(tools.getAllByRole("button").map((each) => each.getAttribute("aria-label"))).toEqual([
      "Select",
      "Sticky",
      "Pen",
      "Text",
      "Add",
    ]);
    await user.click(tools.getByRole("button", { name: "Pen" }));
    expect(screen.getByRole("group", { name: "Pen" })).toBeDefined();
    await user.click(tools.getByRole("button", { name: "Add" }));
    await user.click(screen.getByRole("button", { name: "Diamond" }));
    expect(screen.queryByRole("button", { name: "Diamond" })).toBeNull();
    expect(tools.getByRole("button", { name: "Add" }).getAttribute("aria-pressed")).toBe("true");
    await user.click(tools.getByRole("button", { name: "Add" }));
    fireEvent.pointerDown(screen.getByRole("application"), { pointerType: "touch", pointerId: 1 });
    expect(screen.queryByRole("button", { name: "Diamond" })).toBeNull();
  });

  it("duplicates, colours and deletes what is picked from the list, and undoes it", async () => {
    const user = userEvent.setup();
    const ydoc = openPhone();
    const colors = () =>
      readWhiteboardFromYDoc(ydoc).items.map((item) => ("color" in item ? item.color : null));
    await user.click(screen.getByRole("listbox"));
    await user.click(screen.getByRole("button", { name: "Color, Yellow" }));
    await user.click(screen.getByRole("button", { name: "Pink" }));
    await user.click(screen.getByRole("button", { name: "Duplicate" }));
    expect(colors()).toEqual(["pink", "pink"]);
    await user.click(screen.getByRole("button", { name: "Delete" }));
    expect(colors()).toEqual(["pink"]);
    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(colors()).toEqual(["pink", "pink"]);
  });

  it("shows no tools to someone who may only look", () => {
    openPhone(false);
    expect(screen.queryByRole("toolbar")).toBeNull();
  });

  const docId = "10000000-0000-4000-8000-000000000001";
  const openWithCard = (status: "ready" | "locked", canComment: boolean) => {
    const target = { kind: "sheets", docId } as const;
    const ydoc = boardWith([{ type: "card", box: [0, 0, 300, 200], target }]);
    const cards = cardHost(status);
    const onStart = vi.fn<BoardComments["onStart"]>();
    const comments: BoardComments = {
      pins: [],
      openId: null,
      onOpen: () => undefined,
      onPlaces: () => undefined,
      onStart,
      draft: null,
    };
    render(
      <BoardEditor
        ydoc={ydoc}
        canEdit={false}
        theme="light"
        people={[]}
        onCursor={() => undefined}
        phone={phone}
        cards={cards}
        {...(canComment ? { comments } : {})}
      />,
    );
    return { cards, onStart, target };
  };

  it("opens the card that is picked, also for someone who may only look", async () => {
    const user = userEvent.setup();
    const { cards, target } = openWithCard("ready", false);
    expect(screen.queryByRole("toolbar")).toBeNull();
    await user.click(screen.getByRole("listbox"));
    await user.click(screen.getByRole("button", { name: "Open" }));
    expect(cards.open).toHaveBeenCalledExactlyOnceWith(target);
  });

  it("offers nothing on a card that cannot be opened", async () => {
    const user = userEvent.setup();
    const { cards } = openWithCard("locked", false);
    await user.click(screen.getByRole("listbox"));
    await user.click(screen.getByRole("option"));
    expect(screen.queryByRole("button", { name: "Open" })).toBeNull();
    expect(cards.open).not.toHaveBeenCalled();
  });

  it("gives someone who may comment the pointer and the comment tool, and nothing else", async () => {
    const user = userEvent.setup();
    const { onStart } = openWithCard("locked", true);
    const tools = within(screen.getByRole("toolbar", { name: "Tools" }));
    expect(tools.getAllByRole("button").map((each) => each.getAttribute("aria-label"))).toEqual([
      "Select",
      "Comment",
    ]);
    await user.click(tools.getByRole("button", { name: "Comment" }));
    const board = screen.getByRole("application");
    fireEvent.pointerDown(board, { pointerType: "touch", pointerId: 1, clientX: 5, clientY: 5 });
    fireEvent.pointerUp(board, { pointerType: "touch", pointerId: 1, clientX: 5, clientY: 5 });
    expect(onStart).toHaveBeenCalledOnce();
    expect(JSON.stringify(onStart.mock.calls)).not.toContain("Salaries");
  });

  it("asks the host for a picture or something in Zeke from the plus", async () => {
    const user = userEvent.setup();
    const [onAddPicture, onAddCard] = [vi.fn<() => void>(), vi.fn<() => void>()];
    render(
      <BoardEditor
        ydoc={boardWith([])}
        canEdit
        theme="light"
        people={[]}
        onCursor={() => undefined}
        phone={{ ...phone, onAddPicture, onAddCard }}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Add" }));
    await user.click(screen.getByRole("button", { name: "Picture" }));
    await user.click(screen.getByRole("button", { name: "Add" }));
    await user.click(screen.getByRole("button", { name: /^From Zeke/ }));
    expect([onAddPicture, onAddCard].map((each) => each.mock.calls.length)).toEqual([1, 1]);
  });

  it("closes what the plus opened when the person may only comment from now on", async () => {
    const user = userEvent.setup();
    const ydoc = boardWith([]);
    const comments: BoardComments = {
      pins: [],
      openId: null,
      onOpen: () => undefined,
      onPlaces: () => undefined,
      onStart: () => undefined,
      draft: null,
    };
    const board = (canEdit: boolean) => (
      <BoardEditor
        ydoc={ydoc}
        canEdit={canEdit}
        theme="light"
        people={[]}
        onCursor={() => undefined}
        phone={{ ...phone, onAddPicture: () => undefined }}
        comments={comments}
      />
    );
    const { rerender } = render(board(true));
    await user.click(screen.getByRole("button", { name: "Add" }));
    expect(screen.getByRole("button", { name: "Diamond" })).toBeDefined();
    rerender(board(false));
    expect(screen.getByRole("button", { name: "Comment" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "Diamond" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Picture" })).toBeNull();
    expect(screen.getByRole("button", { name: "Select" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    rerender(board(true));
    expect(screen.queryByRole("button", { name: "Diamond" })).toBeNull();
  });
});
