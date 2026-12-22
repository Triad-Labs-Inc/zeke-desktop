import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type NewWhiteboardItem, readWhiteboardFromYDoc } from "@zeke/doc-format/whiteboardEditing";
import { describe, expect, it, vi } from "vitest";
import { BoardEditor } from "../src/BoardEditor.tsx";
import type { BoardCardHost, BoardCardResults, BoardCardSource } from "../src/cards.ts";
import { boardWith, cardItem, fakeCards, ready, sticky } from "./helpers.ts";

const docId = "11111111-1111-4111-8111-111111111111";
const sheet = { kind: "sheets", docId } as const;
const message = { kind: "message", channelId: docId, messageId: docId } as const;

const open = (
  items: ReadonlyArray<NewWhiteboardItem>,
  cards: BoardCardSource | BoardCardHost,
  props: Partial<Parameters<typeof BoardEditor>[0]> = {},
) => {
  const ydoc = boardWith(items);
  render(
    <BoardEditor
      ydoc={ydoc}
      boardId="board"
      canEdit
      theme="light"
      people={[]}
      onCursor={() => undefined}
      cards={cards}
      {...props}
    />,
  );
  return {
    items: () => readWhiteboardFromYDoc(ydoc).items,
    canvas: screen.getByRole("application", { name: "Whiteboard" }),
    user: userEvent.setup(),
  };
};

const results: BoardCardResults = {
  results: [
    { key: "s", title: "Week-one retention", detail: "Sheet", target: sheet },
    { key: "m", title: "Dev: Third customer", detail: "Message in # support", target: message },
  ],
  isSearching: false,
  problem: null,
};

describe('"+"', () => {
  it("searches Zeke, and puts what is picked on the board from the keyboard alone", async () => {
    const asked: Array<string> = [];
    const stopped = vi.fn<() => void>();
    const { host } = fakeCards(ready());
    const { items, user, canvas } = open([], {
      ...host,
      search: (query, onFound) => {
        asked.push(query);
        onFound(results);
        return stopped;
      },
    });
    screen.getByRole("button", { name: "Add" }).focus();
    await user.keyboard("{Enter}");
    const box = screen.getByRole("combobox", { name: "Search Zeke" });
    expect(document.activeElement).toBe(box);
    const active = () => document.getElementById(box.getAttribute("aria-activedescendant")!)!;
    expect(active().textContent).toBe("Week-one retentionSheet");
    // Letters that are tools' keys elsewhere are only typed here.
    await user.keyboard("sip");
    expect(asked).toEqual(["", "s", "si", "sip"]);
    expect(stopped).toHaveBeenCalledTimes(3);
    await user.keyboard("{ArrowDown}");
    expect(active().textContent).toBe("Dev: Third customerMessage in # support");
    await user.keyboard("{Enter}");
    expect(items()).toMatchObject([{ type: "card", target: message }]);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(canvas);
  });

  it("closes on Escape and on a press elsewhere, adding nothing", async () => {
    const { host } = fakeCards();
    const { items, user, canvas } = open([], host);
    const add = screen.getByRole("button", { name: "Add" });
    await user.click(add);
    expect(screen.getByText("Nothing here yet")).toBeTruthy();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(add);
    await user.click(add);
    fireEvent.pointerDown(canvas);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(items()).toEqual([]);
  });

  it("still takes a picture", async () => {
    const { host } = fakeCards();
    const pictures = { resolve: () => Promise.resolve(""), upload: () => Promise.resolve(null) };
    const { user } = open([], host, { pictures });
    await user.click(screen.getByRole("button", { name: "Add" }));
    const picker = screen.getByLabelText("Picture", { selector: "input" });
    const click = vi.spyOn(picker, "click");
    await user.click(screen.getByRole("button", { name: /Picture/ }));
    expect(click).toHaveBeenCalledTimes(1);
  });
});

describe("cards that are only shown", () => {
  const shownOnly = () => {
    const asked: Array<string> = [];
    const source: BoardCardSource = {
      get: (_target, itemId) => {
        asked.push(itemId);
        return itemId === "a" ? ready() : { status: "blank" };
      },
      show: () => undefined,
      subscribe: () => () => undefined,
    };
    return { source, asked };
  };

  it("draws each by its own id, and opens, finds and changes none", async () => {
    const { source, asked } = shownOnly();
    const { user, canvas, items } = open([cardItem("a"), cardItem("b")], source);
    act(() => screen.getByRole("listbox", { name: /Items/ }).focus());
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "Doc, Exit interviews",
      "Card, nothing to show",
    ]);
    expect(new Set(asked)).toEqual(new Set(["a", "b"]));
    await user.keyboard("{Enter}");
    expect(screen.getByRole("toolbar", { name: "Selection" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Open" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Add" })).toBeNull();
    paste(canvas, `https://example.com/d/${docId}`);
    expect(items().map((item) => item.type)).toEqual(["card", "card", "sticky"]);
  });

  it("offers a picture alone where one can be added", async () => {
    const pictures = { resolve: () => Promise.resolve(""), upload: () => Promise.resolve(null) };
    const { user } = open([], shownOnly().source, { pictures });
    await user.click(screen.getByRole("button", { name: "Add" }));
    expect(screen.queryByRole("combobox", { name: "Search Zeke" })).toBeNull();
    expect(screen.getByRole("button", { name: /Picture/ })).toBeTruthy();
  });
});

const paste = (canvas: HTMLElement, text: string) =>
  fireEvent.paste(canvas, {
    clipboardData: { files: [], getData: (type: string) => (type === "text/plain" ? text : "") },
  });

describe("a pasted or dropped link", () => {
  it("becomes a card when it names one, and stays text otherwise", async () => {
    const { host } = fakeCards();
    const readLink = vi.fn<BoardCardHost["readLink"]>((link) =>
      Promise.resolve(link.endsWith("/yes") ? sheet : null),
    );
    const { items, canvas } = open([], { ...host, readLink });
    paste(canvas, " https://zeke.example/yes\n");
    await waitFor(() => expect(items()).toMatchObject([{ type: "card", target: sheet }]));
    paste(canvas, "https://evil.example/no");
    await waitFor(() => expect(items()).toHaveLength(2));
    expect(items()[1]).toMatchObject({ type: "sticky", text: "https://evil.example/no" });
    for (const text of ["see https://zeke.example/yes", "javascript:alert(1)//yes"]) {
      paste(canvas, text);
    }
    expect(readLink).toHaveBeenCalledTimes(2);
    expect(items().slice(2)).toMatchObject([{ type: "sticky" }, { type: "sticky" }]);
  });

  it("is told why it is no card when dropped", async () => {
    const { host } = fakeCards();
    const { items, canvas } = open([], { ...host, readLink: () => Promise.reject(new Error("x")) });
    fireEvent.drop(canvas, {
      dataTransfer: {
        files: [],
        types: ["text/uri-list"],
        getData: () => "# a comment\r\nhttps://evil.example/",
      },
    });
    expect(await screen.findByText(/Only docs, decks, sheets and messages/)).toBeTruthy();
    expect(items()).toEqual([]);
  });
});

const choosing = (cards: ReturnType<typeof fakeCards>): BoardCardHost => ({
  ...cards.host,
  choices: (target) => ({
    name: "Show",
    chosen: "chartId" in target ? 1 : 0,
    choices: [
      { label: "Retention", target: { ...sheet, sheetId: "s1" } },
      { label: "Chart: Week one", target: { ...sheet, chartId: "c1" } },
    ],
    withRange: (range) => (/^[A-Z]\d/.test(range) ? { ...sheet, sheetId: "s1", range } : null),
  }),
});

describe("the bar over a card", () => {
  it("opens it, and chooses what an editor's card shows", async () => {
    const cards = fakeCards(ready());
    const { items, user } = open([cardItem("a", sheet)], choosing(cards));
    act(() => screen.getByRole("listbox", { name: /Items/ }).focus());
    const bar = screen.getByRole("toolbar", { name: "Selection" });
    await user.click(within(bar).getByRole("button", { name: "Open" }));
    expect(cards.opened).toEqual([sheet]);
    await user.click(within(bar).getByRole("button", { name: "Show" }));
    await user.click(screen.getByRole("radio", { name: "Chart: Week one" }));
    expect(items()).toMatchObject([{ target: { ...sheet, chartId: "c1" } }]);
    await user.click(within(bar).getByRole("button", { name: "Show" }));
    expect(screen.getByRole("radio", { name: "Chart: Week one" }).ariaChecked).toBe("true");
    const range = screen.getByRole("textbox", { name: "Range" });
    await user.type(range, "all{Enter}");
    expect(screen.getByRole("alert").textContent).toMatch(/A1:C8/);
    await user.clear(range);
    await user.type(range, "B2:C4{Enter}");
    expect(items()).toMatchObject([{ target: { ...sheet, sheetId: "s1", range: "B2:C4" } }]);
  });

  it("keeps the arrow keys to its list: they move no card", async () => {
    const { items, user } = open([cardItem("a", sheet)], choosing(fakeCards(ready())));
    act(() => screen.getByRole("listbox", { name: /Items/ }).focus());
    await user.click(screen.getByRole("button", { name: "Show" }));
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement?.textContent).toBe("Chart: Week one");
    await user.keyboard("{Escape}");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Show" }));
    expect(items()).toMatchObject([{ box: [0, 0, 320, 220] }]);
  });

  it("offers nothing of a locked card, and says nothing of what it is", () => {
    const cards = fakeCards({ status: "locked" });
    open([cardItem("a", sheet), sticky("b", 600, 0)], choosing(cards));
    act(() => screen.getByRole("listbox", { name: /Items/ }).focus());
    const bar = screen.getByRole("toolbar", { name: "Selection" });
    expect(within(bar).queryByRole("button", { name: "Open" })).toBeNull();
    expect(within(bar).queryByRole("button", { name: "Show" })).toBeNull();
    expect(screen.getByRole("option", { selected: true }).textContent).toBe("You can't open this");
    const said = document.body.textContent;
    for (const word of ["Sheet", "Doc", "deleted", "private"]) expect(said).not.toContain(word);
  });

  it("lets someone who may only look open it, and nothing more", async () => {
    const cards = fakeCards(ready());
    const { user } = open([cardItem("a", sheet)], choosing(cards), { canEdit: false });
    act(() => screen.getByRole("listbox", { name: /Items/ }).focus());
    const bar = screen.getByRole("toolbar", { name: "Selection" });
    expect(within(bar).getAllByRole("button")).toHaveLength(1);
    await user.keyboard("{Enter}");
    expect(cards.opened).toEqual([sheet]);
    act(() => cards.set({ status: "locked" }));
    expect(screen.queryByRole("toolbar", { name: "Selection" })).toBeNull();
  });
});

const docTarget = (n: number) =>
  ({ kind: "doc", docId: `11111111-1111-4111-8111-${String(n).padStart(12, "0")}` }) as const;

describe("the cards asked for", () => {
  it("are those on the screen or close to it, nearest the middle first", async () => {
    const cards = fakeCards();
    const { canvas } = open(
      [
        cardItem("left", docTarget(1), [0, 0, 320, 220]),
        cardItem("right", docTarget(2), [1_400, 0, 320, 220]),
        cardItem("middle", docTarget(3), [650, 0, 320, 220]),
        cardItem("speck", docTarget(4), [700, 300, 20, 20]),
      ],
      cards.host,
    );
    const asked = () =>
      cards.shown.at(-1)?.map((each) => ("docId" in each ? each.docId.at(-1) : ""));
    await waitFor(() => expect(asked()).toHaveLength(3));
    expect(asked()![0]).toBe("3");
    fireEvent.wheel(canvas, { deltaX: 900 });
    await waitFor(() => expect(asked()).toEqual(["2"]));
    fireEvent.wheel(canvas, { deltaX: 3_000 });
    await waitFor(() => expect(asked()).toEqual([]));
  });
});
