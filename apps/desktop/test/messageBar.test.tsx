// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { MessageSquareIcon } from "lucide-react";
import { useEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MessageActionBar,
  MessageActionButton,
  MessageBarStandIn,
  MessageMoreMenu,
} from "../src/renderer/components/message-actions.tsx";
import { DropdownMenuItem } from "../src/renderer/components/ui/dropdown-menu.tsx";
import {
  createMessageBarStore,
  MessageBarContext,
  type MessageBarStore,
  useMessageBar,
  useMessageBarStore,
} from "../src/renderer/lib/messageBar.ts";
import { installDialogShims } from "./fakeZeke.tsx";

// The bar store with the real bar and stand-in, in a list of plain rows.
// The lists' own tests (`threadPanel.test.tsx`, `messageEdits.test.tsx`)
// cover the bar in a real list.

installDialogShims();

afterEach(() => {
  cleanup();
});

function Row({ id }: { id: string }) {
  const bar = useMessageBar(id);
  return (
    <li data-message-id={id}>
      <p>Message {id}</p>
      {bar === null ? (
        <MessageBarStandIn />
      ) : (
        <MessageActionBar messageId={id} hidden={bar === "hidden"}>
          <MessageActionButton label="Reply" icon={MessageSquareIcon} onClick={() => undefined} />
          <MessageMoreMenu messageId={id}>
            <DropdownMenuItem>Copy text</DropdownMenuItem>
          </MessageMoreMenu>
        </MessageActionBar>
      )}
    </li>
  );
}

function List({ store, ids }: { store: MessageBarStore; ids: ReadonlyArray<string> }) {
  return (
    <MessageBarContext value={store}>
      <ul aria-label="Messages" {...store.handlers}>
        {ids.map((id) => (
          <Row key={id} id={id} />
        ))}
      </ul>
      <button type="button">After the list</button>
    </MessageBarContext>
  );
}

const rowOf = (id: string) =>
  screen.getByText(`Message ${id}`).closest<HTMLElement>("[data-message-id]")!;
const barIn = (id: string) => rowOf(id).querySelector<HTMLElement>("[data-message-bar]");
/** The bars that show: mounted and not hidden. */
const shownBars = () =>
  [...document.querySelectorAll<HTMLElement>("[data-message-bar]")].filter(
    (bar) => bar.dataset["messageBar"] !== "hidden",
  );

describe("The row whose bar holds the focus", () => {
  it("keeps the bar mounted, out of sight, while the pointer shows another row's", async () => {
    const store = createMessageBarStore();
    render(<List store={store} ids={["a", "b", "c"]} />);
    const user = userEvent.setup();
    await user.hover(rowOf("a"));
    // A click leaves the focus on Reply.
    await user.click(within(barIn("a")!).getByRole("button", { name: "Reply" }));
    const reply = document.activeElement;
    expect(reply?.getAttribute("aria-label")).toBe("Reply");

    await user.hover(rowOf("b"));
    // The focus stays where it was, in a bar no longer shown.
    expect(document.activeElement).toBe(reply);
    expect(store.barOf("a")).toBe("hidden");
    expect(barIn("a")?.className).toContain("opacity-0");
    expect(barIn("a")?.className).toContain("pointer-events-none");
    expect(store.barOf("b")).toBe("shown");
    // One bar shows.
    expect(shownBars()).toEqual([barIn("b")]);
    // And one toolbar is announced, the one that shows; the focus is in
    // nothing hidden from a screen reader, and keeps its name.
    expect(screen.getAllByRole("toolbar", { name: "Message actions" })).toEqual([
      within(barIn("b")!).getByRole("toolbar"),
    ]);
    expect(within(barIn("a")!).queryByRole("toolbar")).toBeNull();
    expect(reply?.closest("[aria-hidden=true]")).toBeNull();
    expect(within(barIn("a")!).getByRole("button", { name: "Reply" })).toBe(reply);

    // The pointer coming back shows it again, and the other row's goes.
    await user.hover(rowOf("a"));
    expect(store.barOf("a")).toBe("shown");
    expect(barIn("b")).toBeNull();
  });

  it("shows the bar again when the pointer leaves the list, or a key is pressed in it", async () => {
    const store = createMessageBarStore();
    render(<List store={store} ids={["a", "b"]} />);
    const user = userEvent.setup();
    await user.hover(rowOf("a"));
    await user.click(within(barIn("a")!).getByRole("button", { name: "Reply" }));
    await user.hover(rowOf("b"));
    expect(store.barOf("a")).toBe("hidden");
    await user.unhover(rowOf("b"));
    await act(async () => {});
    expect(store.barOf("a")).toBe("shown");
    expect(store.barOf("b")).toBeNull();

    await user.hover(rowOf("b"));
    expect(store.barOf("a")).toBe("hidden");
    // The arrow key moves the focus to More, in the same bar: shown.
    await user.keyboard("{ArrowRight}");
    expect(document.activeElement?.getAttribute("aria-label")).toBe("More");
    expect(store.barOf("a")).toBe("shown");
    expect(store.barOf("b")).toBeNull();
    expect(shownBars()).toEqual([barIn("a")]);
    // A toolbar again, and the only one.
    expect(screen.getAllByRole("toolbar", { name: "Message actions" })).toEqual([
      within(barIn("a")!).getByRole("toolbar"),
    ]);

    // The browser sends the pointer's events again, with the pointer where
    // it was, when the row under it changes its layout: not a move, so the
    // key's bar stays.
    fireEvent.pointerOver(rowOf("b"));
    expect(store.barOf("a")).toBe("shown");
    expect(store.barOf("b")).toBeNull();
    // A real move over that row is the pointer's again.
    fireEvent.pointerOver(rowOf("b"), { clientX: 5, clientY: 5 });
    expect(store.barOf("a")).toBe("hidden");
    expect(store.barOf("b")).toBe("shown");
  });

  it("keeps the bar Tab gave the focus when Tab scrolls another row under a resting pointer", async () => {
    const store = createMessageBarStore();
    render(<List store={store} ids={["a", "b", "c"]} />);
    const user = userEvent.setup();
    fireEvent.pointerOver(rowOf("a"), { clientX: 5, clientY: 5 });
    expect(store.barOf("a")).toBe("shown");
    // Tab into row a's bar, then on to row b's.
    await user.tab();
    await user.tab();
    expect(barIn("b")?.contains(document.activeElement)).toBe(true);
    expect(store.barOf("b")).toBe("shown");
    // The list scrolls: row c comes under the pointer, which did not move.
    fireEvent.pointerOver(rowOf("c"), { clientX: 5, clientY: 5 });
    expect(store.barOf("b")).toBe("shown");
    expect(store.barOf("c")).toBeNull();
    expect(store.pointedRow()).toBe(rowOf("c"));
    // A real move is the pointer's again.
    fireEvent.pointerOver(rowOf("c"), { clientX: 5, clientY: 9 });
    expect(store.barOf("c")).toBe("shown");
    expect(store.barOf("b")).toBe("hidden");
  });

  it("goes on with Tab from the hidden bar, never from the top of the page", async () => {
    const store = createMessageBarStore();
    render(<List store={store} ids={["a", "b"]} />);
    const user = userEvent.setup();
    await user.hover(rowOf("a"));
    await user.click(within(barIn("a")!).getByRole("button", { name: "More" }));
    await screen.findByRole("menu");
    await user.keyboard("{Escape}");
    expect(document.activeElement?.getAttribute("aria-label")).toBe("More");
    await user.hover(rowOf("b"));
    expect(document.activeElement?.getAttribute("aria-label")).toBe("More");
    expect(store.barOf("a")).toBe("hidden");

    // The next tab stop after row a's bar is row b's, shown by the pointer.
    await user.tab();
    expect(document.activeElement).not.toBe(document.body);
    expect(rowOf("b").contains(document.activeElement)).toBe(true);
    // Its bar is unmounted once the focus left it.
    expect(store.barOf("a")).toBeNull();
    expect(barIn("a")).toBeNull();
    expect(shownBars()).toEqual([barIn("b")]);
  });

  it("lets the bar go once the focus leaves the list", async () => {
    const store = createMessageBarStore();
    render(<List store={store} ids={["a", "b"]} />);
    const user = userEvent.setup();
    await user.hover(rowOf("a"));
    await user.click(within(barIn("a")!).getByRole("button", { name: "Reply" }));
    await user.hover(rowOf("b"));
    act(() => screen.getByRole("button", { name: "After the list" }).focus());
    expect(store.barOf("a")).toBeNull();
    expect(store.barOf("b")).toBe("shown");
  });

  it("tells only the rows whose bar changes", async () => {
    const store = createMessageBarStore();
    render(<List store={store} ids={["a", "b", "c"]} />);
    const user = userEvent.setup();
    await user.hover(rowOf("a"));
    await user.click(within(barIn("a")!).getByRole("button", { name: "Reply" }));
    const told: Array<string> = [];
    for (const id of ["a", "b", "c"]) {
      store.subscribe(id, () => told.push(id));
    }
    await user.hover(rowOf("b"));
    expect(told.toSorted()).toEqual(["a", "b"]);
    told.length = 0;
    await user.hover(rowOf("c"));
    // Row a stays hidden: only b and c change.
    expect(told.toSorted()).toEqual(["b", "c"]);
  });
});

/** Waits for the menu's close to settle: the bar reads the page a task later. */
const menuSettled = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));

describe("The More menu", () => {
  it("gives the focus back to More after an item is chosen from the keyboard, and the bar stays", async () => {
    const store = createMessageBarStore();
    render(<List store={store} ids={["a", "b"]} />);
    const user = userEvent.setup();
    // Tab reaches row a's stand-in, which gives the row the bar.
    await user.tab();
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Reply");
    await user.keyboard("{ArrowRight}");
    await user.keyboard("{Enter}");
    await screen.findByRole("menu");
    await user.keyboard("{Enter}");
    await menuSettled();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement?.getAttribute("aria-label")).toBe("More");
    expect(store.barOf("a")).toBe("shown");

    // The next Tab goes on from the row, never from the top of the page.
    await user.tab();
    expect(rowOf("b").contains(document.activeElement)).toBe(true);
  });

  it("gives the focus back to More after an item is clicked, and the bar stays", async () => {
    const store = createMessageBarStore();
    render(<List store={store} ids={["a", "b"]} />);
    const user = userEvent.setup();
    await user.hover(rowOf("a"));
    await user.click(within(barIn("a")!).getByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "Copy text" }));
    await menuSettled();
    expect(document.activeElement?.getAttribute("aria-label")).toBe("More");
    expect(barIn("a")).not.toBeNull();
    expect(barIn("a")?.contains(document.activeElement)).toBe(true);
  });

  it("lets the bar go once the menu is done when an item moved the focus out of the list", async () => {
    const store = createMessageBarStore();
    function Moving() {
      return (
        <MessageBarContext value={store}>
          <ul {...store.handlers}>
            <li data-message-id="a">
              <MessageActionBar messageId="a" hidden={useMessageBar("a") === "hidden"}>
                <MessageMoreMenu messageId="a">
                  <DropdownMenuItem onClick={() => document.getElementById("elsewhere")?.focus()}>
                    Elsewhere
                  </DropdownMenuItem>
                </MessageMoreMenu>
              </MessageActionBar>
            </li>
          </ul>
          <input id="elsewhere" aria-label="Elsewhere" />
        </MessageBarContext>
      );
    }
    render(<Moving />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "Elsewhere" }));
    await menuSettled();
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Elsewhere" }));
    expect(store.barOf("a")).toBeNull();
  });

  it("lets the bar follow the pointer again once it goes with its row", async () => {
    const store = createMessageBarStore();
    const { rerender } = render(<List store={store} ids={["a", "b"]} />);
    const user = userEvent.setup();
    await user.hover(rowOf("a"));
    await user.click(within(barIn("a")!).getByRole("button", { name: "More" }));
    await screen.findByRole("menu");
    // The row goes with its menu open: no close is sent.
    rerender(<List store={store} ids={["b"]} />);
    await user.hover(rowOf("b"));
    expect(store.barOf("b")).toBe("shown");
  });
});

describe("A request for the focus", () => {
  it("is dropped when the row it was for does not get the bar, so a later hover never pulls the focus", async () => {
    const store = createMessageBarStore();
    render(<List store={store} ids={["a", "b"]} />);
    const user = userEvent.setup();
    // Row a's menu holds the bar while row b's stand-in is focused.
    act(() => store.menuOpenChanged("a", true));
    const standIn = within(rowOf("b")).getByRole("button", { name: "Message actions" });
    act(() => standIn.focus());
    expect(store.barOf("b")).toBeNull();
    act(() => screen.getByRole("button", { name: "After the list" }).focus());
    act(() => store.menuOpenChanged("a", false));
    await user.hover(rowOf("b"));
    expect(store.barOf("b")).toBe("shown");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "After the list" }));
  });
});

/** A list with its own store (`useMessageBarStore`), handed to the test. */
function ListWithItsStore({ onStore }: { onStore: (store: MessageBarStore) => void }) {
  const store = useMessageBarStore();
  useEffect(() => {
    onStore(store);
  }, [onStore, store]);
  return <List store={store} ids={["a"]} />;
}

describe("The list going away", () => {
  it("leaves no read of the focus waiting after a More menu closed", () => {
    vi.useFakeTimers();
    try {
      const stores: Array<MessageBarStore> = [];
      const { unmount } = render(<ListWithItsStore onStore={(store) => stores.push(store)} />);
      const store = stores[0]!;
      const told = vi.fn<() => void>();
      store.subscribe("a", told);
      // The menu closes with the focus outside the list: the store counts
      // it as back on More, and reads the page a task later.
      act(() => {
        store.menuOpenChanged("a", true);
        store.menuOpenChanged("a", false);
      });
      expect(store.barOf("a")).toBe("shown");
      told.mockClear();
      unmount();
      vi.runAllTimers();
      // Nothing read or told after the list went.
      expect(told).not.toHaveBeenCalled();
      expect(store.barOf("a")).toBe("shown");
    } finally {
      vi.useRealTimers();
    }
  });
});
