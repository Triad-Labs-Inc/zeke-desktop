import { act, render } from "@testing-library/react";
import { Profiler, type ProfilerOnRenderCallback } from "react";
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { createRemoteCursorStore, DocEditor, type LocalCursor } from "../src/index.ts";
import { fitCursorFlags, localCursorThrottleMs } from "../src/remoteCursors.ts";
import { paragraph, renderDocEditor, seededDoc, text } from "./helpers.tsx";

/**
 * Other people's cursors in the body (`remoteCursors.ts`): this window's
 * caret sent as relative positions, and the others' drawn from them, with
 * no React render either way.
 */

const fromPeer = "peer";

/** Two windows' copies of one doc, each edit of one applied to the other. */
const linkedDocs = (words: string) => {
  const mine = seededDoc([paragraph(text(words))]);
  const theirs = new Y.Doc();
  Y.applyUpdate(theirs, Y.encodeStateAsUpdate(mine));
  mine.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== fromPeer) Y.applyUpdate(theirs, update, fromPeer);
  });
  theirs.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== fromPeer) Y.applyUpdate(mine, update, fromPeer);
  });
  return { mine, theirs };
};

/** Renders `ydoc` as Priya's window would and answers her cursor once she selects `from`–`to`. */
const priyasCursor = async (ydoc: Y.Doc, from: number, to: number) => {
  const sent: Array<LocalCursor | null> = [];
  const view = renderDocEditor(ydoc, { mode: "edit", onLocalCursorChange: (c) => sent.push(c) });
  view.select(from, to);
  await vi.waitFor(() => expect(sent.at(-1)).toBeTruthy());
  const cursor = sent.at(-1);
  view.unmount();
  if (cursor === null || cursor === undefined) throw new Error("No cursor was sent.");
  return cursor;
};

const remote = (cursor: LocalCursor, name = "Priya") => ({
  connectionId: "c-priya",
  userId: "u-priya",
  name,
  ...cursor,
});

describe("the remote cursor store", () => {
  it("prunes every cursor whose connection is not listed, telling listeners once", () => {
    const store = createRemoteCursorStore();
    const at = { anchor: "AQID", head: "AQID" };
    store.set({ connectionId: "c-1", userId: "u-1", name: "Priya", ...at });
    store.set({ connectionId: "c-2", userId: "u-2", name: "Jonah", ...at });
    const listener = vi.fn<() => void>();
    store.subscribe(listener);
    store.prune(["c-2", "c-3"]);
    expect([...store.get().keys()]).toEqual(["c-2"]);
    expect(listener).toHaveBeenCalledTimes(1);
    // Nothing to drop: no news.
    store.prune(["c-2"]);
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe("replacing the remote cursors", () => {
  const at = { anchor: "AQID", head: "AQID" };
  const priya = { connectionId: "c-1", userId: "u-1", name: "Priya", ...at };
  const jonah = { connectionId: "c-2", userId: "u-2", name: "Jonah", ...at };

  it("keeps exactly the list given, leaving out any without positions", () => {
    const store = createRemoteCursorStore();
    store.set(priya);
    const listener = vi.fn<() => void>();
    store.subscribe(listener);
    store.replace([jonah, { ...priya, connectionId: "c-3", anchor: null, head: null }]);
    expect([...store.get().values()]).toEqual([jonah]);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("tells nobody when an empty list replaces an empty one", () => {
    const store = createRemoteCursorStore();
    const listener = vi.fn<() => void>();
    store.subscribe(listener);
    store.replace([]);
    expect(listener).not.toHaveBeenCalled();
    store.replace([priya]);
    store.replace([]);
    expect(store.get().size).toBe(0);
    expect(listener).toHaveBeenCalledTimes(2);
  });
});

/** A 335px body (a 375pt phone less its margins) with one caret at `x`, its flag `width` wide. */
const bodyWithCaret = (x: number, width: number, end: boolean) => {
  const body = document.createElement("div");
  const caret = document.createElement("span");
  const flag = document.createElement("span");
  flag.className = "zeke-remote-caret__flag";
  flag.dataset["end"] = end ? "true" : "false";
  caret.append(flag);
  body.append(caret);
  body.getBoundingClientRect = () => new DOMRect(20, 0, 335, 600);
  caret.getBoundingClientRect = () => new DOMRect(x - 1, 100, 2, 24);
  flag.getBoundingClientRect = () => new DOMRect(0, 0, width, 18);
  return { body, flag };
};

describe("keeping name flags inside the body", () => {
  it("hangs a flag on its own side while it fits there", () => {
    const right = bodyWithCaret(60, 120, false);
    fitCursorFlags(right.body);
    expect(right.flag.dataset["side"]).toBe("right");
    const left = bodyWithCaret(300, 120, true);
    fitCursorFlags(left.body);
    expect(left.flag.dataset["side"]).toBe("left");
  });

  it("flips a flag at the end of a line to the left of its caret, and one at the start to the right", () => {
    const end = bodyWithCaret(340, 120, false);
    fitCursorFlags(end.body);
    expect(end.flag.dataset["side"]).toBe("left");
    const start = bodyWithCaret(30, 120, true);
    fitCursorFlags(start.body);
    expect(start.flag.dataset["side"]).toBe("right");
  });

  it("is off by default, as on the desktop, and on when asked", async () => {
    const { mine, theirs } = linkedDocs("Kestrel Freight");
    const cursor = await priyasCursor(theirs, 8, 8);
    const store = createRemoteCursorStore();
    const desktop = renderDocEditor(mine, { mode: "view", remoteCursors: store });
    act(() => store.set(remote(cursor)));
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const flag = desktop.body().querySelector<HTMLElement>(".zeke-remote-caret__flag");
    expect(flag?.dataset["side"]).toBeUndefined();
    desktop.unmount();

    const phone = renderDocEditor(mine, {
      mode: "view",
      remoteCursors: store,
      fitCursorFlags: true,
    });
    await vi.waitFor(() =>
      expect(
        phone.body().querySelector<HTMLElement>(".zeke-remote-caret__flag")?.dataset["side"],
      ).toBe("right"),
    );
  });
});

describe("other people's cursors", () => {
  it("draws a caret with the person's name where they are", async () => {
    const { mine, theirs } = linkedDocs("Kestrel Freight");
    const cursor = await priyasCursor(theirs, 8, 8);
    const store = createRemoteCursorStore();
    const view = renderDocEditor(mine, { mode: "view", remoteCursors: store });
    act(() => store.set(remote(cursor)));
    const caret = view.body().querySelector(".zeke-remote-caret");
    expect(caret?.textContent).toBe("Priya");
    expect(caret?.getAttribute("style")).toContain("--zeke-presence-strong");
    // Right after "Kestrel".
    expect(caret?.previousSibling?.textContent).toBe("Kestrel");
    act(() => store.set({ ...remote(cursor), anchor: null, head: null }));
    expect(view.body().querySelector(".zeke-remote-caret")).toBeNull();
    // A cursor the room forgot leaves when `Presence` no longer lists its connection.
    act(() => store.set(remote(cursor)));
    act(() => store.prune([]));
    expect(view.body().querySelector(".zeke-remote-caret")).toBeNull();
  });

  it("tints a selection and keeps it on its words while someone types before it", async () => {
    const { mine, theirs } = linkedDocs("Kestrel Freight");
    const cursor = await priyasCursor(theirs, 9, 16);
    const store = createRemoteCursorStore();
    const view = renderDocEditor(mine, { mode: "edit", remoteCursors: store });
    act(() => store.set(remote(cursor)));
    expect(view.body().querySelector(".zeke-remote-selection")?.textContent).toBe("Freight");
    expect(view.body().querySelector(".zeke-remote-selection")?.getAttribute("style")).toContain(
      "--zeke-presence-dark-tint: color-mix(in srgb, ",
    );
    act(() => {
      view.editor().chain().insertContentAt(1, "The ").run();
    });
    expect(view.body().querySelector(".zeke-remote-selection")?.textContent).toBe("Freight");
    expect(view.body().querySelector(".zeke-remote-caret__flag")?.getAttribute("data-end")).toBe(
      "true",
    );
  });

  it("skips a cursor it cannot read", () => {
    const { mine } = linkedDocs("Kestrel");
    const store = createRemoteCursorStore();
    const view = renderDocEditor(mine, { mode: "view", remoteCursors: store });
    act(() => store.set(remote({ anchor: "AAAA", head: "not base64" })));
    expect(view.body().querySelector(".zeke-remote-caret")).toBeNull();
  });

  it("renders no React when cursors move", async () => {
    const { mine, theirs } = linkedDocs("Kestrel Freight");
    const first = await priyasCursor(theirs, 2, 2);
    const second = await priyasCursor(theirs, 5, 5);
    const store = createRemoteCursorStore();
    const onRender = vi.fn<ProfilerOnRenderCallback>();
    render(
      <Profiler id="doc" onRender={onRender}>
        <DocEditor ydoc={mine} mode="edit" remoteCursors={store} />
      </Profiler>,
    );
    const renders = onRender.mock.calls.length;
    act(() => store.set(remote(first)));
    act(() => store.set(remote(second)));
    expect(onRender.mock.calls.length).toBe(renders);
  });
});

describe("this window's cursor", () => {
  it("sends it at most once per throttle, and null on blur", () => {
    vi.useFakeTimers();
    try {
      const { mine } = linkedDocs("Kestrel Freight");
      const sent: Array<LocalCursor | null> = [];
      const view = renderDocEditor(mine, {
        mode: "edit",
        onLocalCursorChange: (c) => sent.push(c),
      });
      view.select(2, 2);
      view.select(3, 3);
      view.select(4, 4);
      act(() => {
        vi.advanceTimersByTime(localCursorThrottleMs * 2);
      });
      // A burst of moves leaves as few frames, the last position last.
      expect(sent.length).toBeGreaterThan(0);
      expect(sent.length).toBeLessThanOrEqual(2);
      act(() => {
        view.editor().view.dom.dispatchEvent(new FocusEvent("blur"));
      });
      expect(sent.at(-1)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shares none while viewing", async () => {
    const { mine } = linkedDocs("Kestrel Freight");
    const sent: Array<LocalCursor | null> = [];
    const view = renderDocEditor(mine, { mode: "edit", onLocalCursorChange: (c) => sent.push(c) });
    view.select(2, 2);
    await vi.waitFor(() => expect(sent.at(-1)).toBeTruthy());
    view.rerender({ mode: "view", onLocalCursorChange: (c) => sent.push(c) });
    await vi.waitFor(() => expect(sent.at(-1)).toBeNull());
  });
});

/**
 * The known caret quirk, kept as it is: when someone else inserts text
 * exactly at this window's caret, the caret stays left of their text.
 * y-tiptap saves the local selection before each Yjs change
 * (`ProsemirrorBinding.beforeAllTransactions` → `getRelativeSelection`)
 * with `absolutePositionToRelativePosition`, which ties a text position to
 * the character on its left (`Y.createRelativePositionFromTypeIndex(…,
 * -1)`), and restores it after (`restoreRelativeSelection`). That same
 * choice keeps two people typing at one spot from interleaving letters,
 * so it is not overridden here.
 */
describe("the caret when someone types at the same spot", () => {
  it("stays left of the other person's new text", () => {
    const { mine, theirs } = linkedDocs("Kestrel Freight");
    const view = renderDocEditor(mine, { mode: "edit" });
    view.select(8, 8);
    act(() => {
      // Priya types at the same offset (index 7 of the text, after "Kestrel").
      const words = theirs.getXmlFragment("default").get(0);
      const run = words instanceof Y.XmlElement ? words.get(0) : null;
      if (!(run instanceof Y.XmlText)) throw new Error("No text run.");
      run.insert(7, " Air");
    });
    expect(view.editor().state.doc.textContent).toBe("Kestrel Air Freight");
    expect(view.editor().state.selection.from).toBe(8);
  });
});
