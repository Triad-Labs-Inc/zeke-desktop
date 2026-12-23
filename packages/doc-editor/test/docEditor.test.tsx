import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRef, Profiler, useRef, useState, type ProfilerOnRenderCallback } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { DocEditor, type CommentSelection, type DocEditorHandle } from "../src/index.ts";
import { usePlacement, type Anchor } from "../src/snapshot.ts";
import { docOf, firstBlock, paragraph, renderDocEditor, seededDoc, text } from "./helpers.tsx";

const taskDoc = () =>
  seededDoc([
    {
      type: "taskList",
      content: [
        {
          type: "taskItem",
          attrs: { checked: false },
          content: [paragraph(text("Book the Kestrel Freight van"))],
        },
      ],
    },
  ]);

const setupToolbar = () => {
  const ydoc = seededDoc([paragraph(text("Kestrel Freight ships Fernhill orders"))]);
  const view = renderDocEditor(ydoc, { mode: "edit" });
  view.select(1, 8);
  return { ydoc, ...view, user: userEvent.setup() };
};

const setupSlash = async () => {
  const ydoc = new Y.Doc();
  const view = renderDocEditor(ydoc, { mode: "edit" });
  const user = userEvent.setup();
  await user.click(view.body());
  return { ydoc, ...view, user };
};

const optionLabels = () =>
  screen
    .getAllByRole("option")
    .map((option) => option.querySelector(".zeke-doc-menu__label")?.textContent);

const linkedDoc = (href: string) => {
  const ydoc = new Y.Doc();
  const line = new Y.XmlElement("paragraph");
  const words = new Y.XmlText();
  words.insert(0, "Fernhill site", { link: { href } });
  line.insert(0, [words]);
  ydoc.getXmlFragment("default").push([line]);
  return ydoc;
};

const click = (element: Element, init: MouseEventInit = {}) => {
  const event = new MouseEvent("click", { bubbles: true, cancelable: true, ...init });
  element.dispatchEvent(event);
  return event;
};

describe("binding to the Y.Doc", () => {
  it("writes typing into the Y.Doc and shows what is applied to it", async () => {
    const ydoc = new Y.Doc();
    const { body } = renderDocEditor(ydoc, { mode: "edit" });
    const user = userEvent.setup();
    await user.click(body());
    await user.keyboard("Kestrel Freight");
    expect(firstBlock(ydoc)).toEqual(paragraph(text("Kestrel Freight")));

    const remote = new Y.Doc();
    Y.applyUpdate(remote, Y.encodeStateAsUpdate(ydoc));
    const line = new Y.XmlElement("paragraph");
    line.insert(0, [new Y.XmlText("Fernhill ships on Friday")]);
    remote.getXmlFragment("default").push([line]);
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(remote, Y.encodeStateVector(ydoc)));

    expect(body().textContent).toContain("Fernhill ships on Friday");
    expect(body().textContent).toContain("Kestrel Freight");
  });

  it("shows the plain placeholder only while editing", () => {
    const { body, rerender } = renderDocEditor(new Y.Doc(), { mode: "edit" });
    expect(body().querySelector("[data-placeholder]")?.getAttribute("data-placeholder")).toBe(
      "Start writing, or type / for blocks…",
    );
    act(() => rerender({ mode: "view" }));
    expect(body().querySelector("[data-placeholder]")).toBeNull();
  });
});

describe("modes", () => {
  it("edit mode is editable and ticks to-dos in the Y.Doc", async () => {
    const ydoc = taskDoc();
    const { body } = renderDocEditor(ydoc, { mode: "edit" });
    expect(body().getAttribute("contenteditable")).toBe("true");
    await userEvent.setup().click(within(body()).getByRole("checkbox"));
    expect(docOf(ydoc).content?.[0]?.content?.[0]?.attrs).toEqual({ checked: true });
  });

  it.each(["view", "comment"] as const)("%s mode cannot change the Y.Doc", async (mode) => {
    const ydoc = taskDoc();
    const before = docOf(ydoc);
    const { body, editor } = renderDocEditor(ydoc, { mode });
    expect(body().getAttribute("contenteditable")).toBe("false");

    const checkbox = within(body()).getByRole<HTMLInputElement>("checkbox");
    await userEvent.setup().click(checkbox);
    expect(checkbox.checked).toBe(false);

    // Keymaps still run in a read-only view; none of them may write.
    act(() => {
      editor().commands.selectAll();
    });
    fireEvent.keyDown(body(), { key: "Backspace" });
    fireEvent.keyDown(body(), { key: "Enter" });
    fireEvent.keyDown(body(), { key: "z", metaKey: true });
    act(() => {
      editor().commands.insertContent("Fernhill");
    });

    expect(docOf(ydoc)).toEqual(before);
    expect(screen.queryByRole("toolbar")).toBeNull();
  });

  it("switches modes on the same editor", async () => {
    const ydoc = seededDoc([paragraph(text("Fernhill weekly notes"))]);
    const { body, editor, rerender } = renderDocEditor(ydoc, { mode: "edit" });
    const element = body();
    const instance = editor();

    act(() => rerender({ mode: "view" }));
    expect(body()).toBe(element);
    expect(editor()).toBe(instance);
    expect(element.getAttribute("contenteditable")).toBe("false");

    act(() => rerender({ mode: "edit" }));
    expect(editor()).toBe(instance);
    expect(element.getAttribute("contenteditable")).toBe("true");
    const user = userEvent.setup();
    await user.click(element);
    act(() => {
      editor().commands.focus("end");
    });
    await user.keyboard(" and Kestrel");
    expect(firstBlock(ydoc)).toEqual(paragraph(text("Fernhill weekly notes and Kestrel")));

    act(() => rerender({ mode: "comment" }));
    expect(editor()).toBe(instance);
    expect(element.getAttribute("contenteditable")).toBe("false");
  });

  it.each(["view", "comment"] as const)(
    "cannot undo edit-mode changes after switching to %s",
    async (mode) => {
      const ydoc = seededDoc([paragraph(text("Fernhill weekly notes"))]);
      const { body, editor, rerender } = renderDocEditor(ydoc, { mode: "edit" });
      const user = userEvent.setup();
      await user.click(body());
      act(() => {
        editor().commands.focus("end");
      });
      await user.keyboard(" and Kestrel");
      const edited = docOf(ydoc);
      expect(firstBlock(ydoc)).toEqual(paragraph(text("Fernhill weekly notes and Kestrel")));

      act(() => rerender({ mode }));
      act(() => {
        editor().commands.undo();
      });
      expect(docOf(ydoc)).toEqual(edited);
    },
  );

  it("quotes the first 500 characters of a longer selection", async () => {
    const long = `${"a".repeat(550)}${"b".repeat(50)}`;
    const ydoc = seededDoc([paragraph(text(long))]);
    const onRequestComment = vi.fn<(selection: CommentSelection) => void>();
    const { select } = renderDocEditor(ydoc, { mode: "comment", onRequestComment });

    select(1, 601);
    await userEvent.setup().click(screen.getByRole("button", { name: "Comment" }));
    expect(onRequestComment).toHaveBeenCalledWith(
      expect.objectContaining({ from: 1, to: 601, text: "a".repeat(500) }),
    );
  });

  it("offers Comment while the body only reads, when showComments says the person may comment", async () => {
    const ydoc = seededDoc([paragraph(text("Kestrel Freight ships Fernhill orders"))]);
    const onRequestComment = vi.fn<(selection: CommentSelection) => void>();
    const { select } = renderDocEditor(ydoc, {
      mode: "view",
      showComments: true,
      onRequestComment,
    });

    select(1, 8);
    await userEvent.setup().click(screen.getByRole("button", { name: "Comment" }));
    expect(onRequestComment).toHaveBeenCalledWith(expect.objectContaining({ text: "Kestrel" }));
  });

  it("offers Comment over a selection when asked for, never to a viewer", async () => {
    const ydoc = seededDoc([paragraph(text("Kestrel Freight ships Fernhill orders"))]);
    const onRequestComment = vi.fn<(selection: CommentSelection) => void>();
    const { select, rerender } = renderDocEditor(ydoc, { mode: "comment", onRequestComment });

    select(1, 16);
    await userEvent.setup().click(screen.getByRole("button", { name: "Comment" }));
    expect(onRequestComment).toHaveBeenCalledWith(
      expect.objectContaining({ from: 1, to: 16, text: "Kestrel Freight" }),
    );

    act(() => rerender({ mode: "comment" }));
    expect(screen.queryByRole("button", { name: "Comment" })).toBeNull();

    act(() => rerender({ mode: "view", onRequestComment }));
    expect(screen.queryByRole("button", { name: "Comment" })).toBeNull();

    // An editor finds Comment leading the formatting bar.
    act(() => rerender({ mode: "edit", onRequestComment }));
    select(1, 16);
    const toolbar = screen.getByRole("toolbar", { name: "Formatting" });
    expect(screen.getAllByRole("button", { name: "Comment" })).toHaveLength(1);
    expect(within(toolbar).getByRole("button", { name: "Comment" })).toBeTruthy();

    act(() => rerender({ mode: "edit" }));
    select(1, 8);
    expect(screen.queryByRole("button", { name: "Comment" })).toBeNull();
  });
});

describe("selection toolbar", () => {
  it("toggles bold, italic, strikethrough and inline code", async () => {
    const { ydoc, user } = setupToolbar();
    const marks = [
      ["Bold", "bold"],
      ["Italic", "italic"],
      ["Strikethrough", "strike"],
      ["Inline code", "code"],
    ] as const;
    for (const [label, mark] of marks) {
      const button = screen.getByRole("button", { name: label });
      await user.click(button);
      expect(firstBlock(ydoc).content?.[0]).toEqual(text("Kestrel", [{ type: mark }]));
      expect(button.getAttribute("aria-pressed")).toBe("true");
      await user.click(screen.getByRole("button", { name: label }));
      expect(firstBlock(ydoc).content?.[0]).toEqual(text("Kestrel Freight ships Fernhill orders"));
    }
  });

  it("sets a safe link, refuses an unsafe one, and removes it", async () => {
    const { ydoc, user, select } = setupToolbar();
    await user.click(screen.getByRole("button", { name: "Link" }));
    await user.type(screen.getByRole("textbox", { name: "Link address" }), "javascript:alert(1)");
    await user.click(screen.getByRole("button", { name: "Apply" }));
    expect(screen.getByRole("alert").textContent).toBe(
      "That link can’t be used. Start it with https://, http:// or mailto:.",
    );
    expect(firstBlock(ydoc).content).toHaveLength(1);

    const input = screen.getByRole("textbox", { name: "Link address" });
    await user.clear(input);
    await user.type(input, "fernhill.example");
    await user.click(screen.getByRole("button", { name: "Apply" }));
    const linked = firstBlock(ydoc).content?.[0];
    expect(linked?.text).toBe("Kestrel");
    expect(linked?.marks?.[0]?.attrs?.["href"]).toBe("https://fernhill.example");

    select(2, 4);
    await user.click(screen.getByRole("button", { name: "Link" }));
    expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Link address" }).value).toBe(
      "https://fernhill.example",
    );
    await user.click(screen.getByRole("button", { name: "Remove" }));
    expect(firstBlock(ydoc).content).toEqual([text("Kestrel Freight ships Fernhill orders")]);
  });

  it("switches the block type", async () => {
    const { ydoc, user } = setupToolbar();
    await user.click(screen.getByRole("button", { name: /^Text/ }));
    await user.click(screen.getByRole("menuitemradio", { name: "Heading 2" }));
    expect(firstBlock(ydoc)).toMatchObject({ type: "heading", attrs: { level: 2 } });
    expect(screen.getByRole("button", { name: /^Heading 2/ })).toBeTruthy();

    await user.click(screen.getByRole("button", { name: /^Heading 2/ }));
    await user.click(screen.getByRole("menuitemradio", { name: "To-do list" }));
    expect(firstBlock(ydoc).type).toBe("taskList");
  });

  it("closes on Escape and when the selection collapses", () => {
    const { body, select, editor } = setupToolbar();
    fireEvent.keyDown(body(), { key: "Escape" });
    expect(screen.queryByRole("toolbar")).toBeNull();

    select(1, 16);
    expect(screen.getByRole("toolbar")).toBeTruthy();
    act(() => {
      editor().commands.setTextSelection(5);
    });
    expect(screen.queryByRole("toolbar")).toBeNull();
  });
});

describe("slash menu", () => {
  it("opens on / and lists every block", async () => {
    const { user } = await setupSlash();
    await user.keyboard("/");
    expect(optionLabels()).toEqual([
      "Text",
      "Heading 1",
      "Heading 2",
      "Heading 3",
      "Bulleted list",
      "Numbered list",
      "To-do list",
      "Quote",
      "Code block",
      "Table",
      "Divider",
    ]);
  });

  it("filters, moves with the arrows, and converts the block without the /query", async () => {
    const { ydoc, user } = await setupSlash();
    await user.keyboard("/head");
    expect(optionLabels()).toEqual(["Heading 1", "Heading 2", "Heading 3"]);
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("option", { selected: true }).textContent).toContain("Heading 2");
    await user.keyboard("{Enter}");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(docOf(ydoc).content).toEqual([{ type: "heading", attrs: { level: 2 } }]);

    await user.keyboard("Kestrel");
    expect(firstBlock(ydoc)).toEqual({
      type: "heading",
      attrs: { level: 2 },
      content: [text("Kestrel")],
    });
  });

  it("makes a to-do list and a divider", async () => {
    const { ydoc, user } = await setupSlash();
    await user.keyboard("/todo");
    expect(optionLabels()).toEqual(["To-do list"]);
    await user.keyboard("{Enter}Call Fernhill");
    expect(firstBlock(ydoc)).toMatchObject({
      type: "taskList",
      content: [{ type: "taskItem", content: [paragraph(text("Call Fernhill"))] }],
    });

    await user.keyboard("{Enter}{Enter}/div{Enter}");
    expect(docOf(ydoc).content?.map((node) => node.type)).toContain("horizontalRule");
  });

  it("opens after a space but not inside a word, and never in a code block", async () => {
    const { user, editor } = await setupSlash();
    await user.keyboard("Kestrel/");
    expect(screen.queryByRole("listbox")).toBeNull();
    await user.keyboard(" /");
    expect(screen.getByRole("listbox")).toBeTruthy();

    act(() => {
      editor().chain().selectAll().setCodeBlock().run();
      editor().commands.focus("end");
    });
    await user.keyboard(" /");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("closes on Escape and stays closed for that /", async () => {
    const { ydoc, user } = await setupSlash();
    await user.keyboard("/co");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).toBeNull();
    await user.keyboard("de");
    expect(screen.queryByRole("listbox")).toBeNull();
    await user.keyboard("{Enter}");
    expect(docOf(ydoc).content).toEqual([paragraph(text("/code")), { type: "paragraph" }]);

    await user.keyboard("/");
    expect(screen.getByRole("listbox")).toBeTruthy();
  });

  it("offers /template and /import when handlers are provided and invokes them without leaving /query", async () => {
    const onPickTemplate = vi.fn<() => void>();
    const onImportFiles = vi.fn<() => void>();
    const ydoc = new Y.Doc();
    const view = renderDocEditor(ydoc, {
      mode: "edit",
      onPickTemplate,
      onImportFiles,
    });
    const user = userEvent.setup();
    await user.click(view.body());

    await user.keyboard("/temp");
    expect(optionLabels()).toEqual(["Template"]);
    await user.keyboard("{Enter}");
    expect(onPickTemplate).toHaveBeenCalledTimes(1);
    expect(docOf(ydoc).content).toEqual([{ type: "paragraph" }]);

    await user.keyboard("/imp");
    expect(optionLabels()).toEqual(["Import file"]);
    await user.keyboard("{Enter}");
    expect(onImportFiles).toHaveBeenCalledTimes(1);
    expect(docOf(ydoc).content).toEqual([{ type: "paragraph" }]);
  });
});

describe("links", () => {
  it("hands safe links to onOpenLink and never navigates", () => {
    const onOpenLink = vi.fn<(href: string) => void>();
    const { body } = renderDocEditor(linkedDoc("https://fernhill.example/orders"), {
      mode: "view",
      onOpenLink,
    });
    const anchor = within(body()).getByText("Fernhill site").closest("a");
    if (anchor === null) throw new Error("No link rendered.");
    expect(click(anchor).defaultPrevented).toBe(true);
    expect(onOpenLink).toHaveBeenCalledWith("https://fernhill.example/orders");

    const middle = new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 });
    anchor.dispatchEvent(middle);
    expect(middle.defaultPrevented).toBe(true);
    expect(onOpenLink).toHaveBeenCalledTimes(1);
  });

  it("blocks unsafe links", () => {
    const onOpenLink = vi.fn<(href: string) => void>();
    const { body } = renderDocEditor(linkedDoc("javascript:alert(1)"), {
      mode: "view",
      onOpenLink,
    });
    const anchor = within(body()).getByText("Fernhill site").closest("a");
    if (anchor === null) throw new Error("No link rendered.");
    expect(click(anchor).defaultPrevented).toBe(true);
    expect(onOpenLink).not.toHaveBeenCalled();
  });

  it("opens a link while editing only with Cmd or Ctrl", () => {
    const onOpenLink = vi.fn<(href: string) => void>();
    const { body } = renderDocEditor(linkedDoc("https://kestrel.example"), {
      mode: "edit",
      onOpenLink,
    });
    const anchor = within(body()).getByText("Fernhill site").closest("a");
    if (anchor === null) throw new Error("No link rendered.");
    expect(click(anchor).defaultPrevented).toBe(true);
    expect(onOpenLink).not.toHaveBeenCalled();
    click(anchor, { metaKey: true });
    expect(onOpenLink).toHaveBeenCalledWith("https://kestrel.example");
  });
});

describe("rendering", () => {
  it("typing renders no React", async () => {
    const ydoc = seededDoc([paragraph(text("Fernhill"))]);
    const onRender = vi.fn<ProfilerOnRenderCallback>();
    const handle = createRef<DocEditorHandle>();
    render(
      <Profiler id="doc" onRender={onRender}>
        <DocEditor ydoc={ydoc} mode="edit" editorRef={handle} />
      </Profiler>,
    );
    const body = document.querySelector(".ProseMirror");
    if (!(body instanceof HTMLElement)) throw new Error("The editor body did not render.");
    const user = userEvent.setup();
    await user.click(body);
    act(() => handle.current?.focus("end"));
    onRender.mockClear();

    await user.keyboard(" orders ship with Kestrel Freight on Friday");
    expect(firstBlock(ydoc)).toEqual(
      paragraph(text("Fernhill orders ship with Kestrel Freight on Friday")),
    );
    expect(onRender).not.toHaveBeenCalled();
  });
});

const Floating = ({
  anchors,
  onContainerResize,
}: {
  readonly anchors: ReadonlyArray<Anchor>;
  readonly onContainerResize: () => void;
}) => {
  const container = useRef<HTMLDivElement>(null);
  const [index, setIndex] = useState(0);
  const floating = usePlacement<HTMLDivElement>(
    container,
    anchors[index] ?? null,
    "below-start",
    () => {
      onContainerResize();
      // Re-reading the anchor finds the text wrapped onto the next one.
      setIndex((current) => Math.min(current + 1, anchors.length - 1));
    },
  );
  return (
    <div ref={container} data-testid="container">
      <div ref={floating} data-testid="floating" />
    </div>
  );
};
const sizeOf = (element: HTMLElement, property: string, value: number) =>
  Object.defineProperty(element, property, { configurable: true, value });

type FakeObserver = {
  readonly callback: (entries: ReadonlyArray<{ readonly target: Element }>) => void;
  readonly targets: Set<Element>;
  disconnected: boolean;
};

const fakeResizeObservers = () => {
  const observers: Array<FakeObserver> = [];
  class FakeResizeObserver {
    readonly entry: FakeObserver;
    constructor(callback: FakeObserver["callback"]) {
      this.entry = { callback, targets: new Set(), disconnected: false };
      observers.push(this.entry);
    }
    observe(target: Element) {
      this.entry.targets.add(target);
    }
    unobserve(target: Element) {
      this.entry.targets.delete(target);
    }
    disconnect() {
      this.entry.disconnected = true;
      this.entry.targets.clear();
    }
  }
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  const live = () => observers.filter((observer) => !observer.disconnected);
  const resize = (target: Element) =>
    act(() => {
      for (const observer of live()) {
        if (observer.targets.has(target)) observer.callback([{ target }]);
      }
    });
  return { observers, live, resize };
};

describe("placing floating elements", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("places the element again when it resizes, without re-reading the anchor", () => {
    const { observers, live, resize } = fakeResizeObservers();
    const onContainerResize = vi.fn<() => void>();
    const view = render(
      <Floating
        anchors={[{ top: 40, bottom: 60, left: 300 }]}
        onContainerResize={onContainerResize}
      />,
    );
    const box = screen.getByTestId("container");
    const node = screen.getByTestId("floating");
    expect(node.style.left).toBe("0px");
    expect(live()).toHaveLength(1);
    expect(live()[0]?.targets).toEqual(new Set([node, box]));

    sizeOf(box, "clientWidth", 400);
    sizeOf(node, "offsetWidth", 80);
    resize(node);
    expect(node.style.left).toBe("300px");

    sizeOf(node, "offsetWidth", 240);
    resize(node);
    expect(node.style.left).toBe("160px");
    expect(onContainerResize).not.toHaveBeenCalled();

    view.unmount();
    expect(observers.every((observer) => observer.disconnected)).toBe(true);
  });

  it("re-clamps to a narrower container even when the anchor stays put", () => {
    const { resize } = fakeResizeObservers();
    const onContainerResize = vi.fn<() => void>();
    render(
      <Floating
        anchors={[{ top: 40, bottom: 60, left: 300 }]}
        onContainerResize={onContainerResize}
      />,
    );
    const box = screen.getByTestId("container");
    const node = screen.getByTestId("floating");
    sizeOf(box, "clientWidth", 400);
    sizeOf(node, "offsetWidth", 80);
    resize(node);
    expect(node.style.left).toBe("300px");

    sizeOf(box, "clientWidth", 200);
    resize(box);
    expect(onContainerResize).toHaveBeenCalledTimes(1);
    expect(node.style.left).toBe("120px");
  });

  it("re-reads the anchor when the container resizes and wraps the text", () => {
    const { observers, resize } = fakeResizeObservers();
    const onContainerResize = vi.fn<() => void>();
    const view = render(
      <Floating
        anchors={[
          { top: 40, bottom: 60, left: 100 },
          { top: 80, bottom: 100, left: 20 },
        ]}
        onContainerResize={onContainerResize}
      />,
    );
    const box = screen.getByTestId("container");
    const node = screen.getByTestId("floating");
    sizeOf(box, "clientWidth", 400);
    sizeOf(node, "offsetWidth", 80);
    resize(node);
    expect(node.style.left).toBe("100px");
    expect(node.style.top).toBe("68px");

    sizeOf(box, "clientWidth", 300);
    resize(box);
    expect(onContainerResize).toHaveBeenCalledTimes(1);
    expect(node.style.left).toBe("20px");
    expect(node.style.top).toBe("108px");

    view.unmount();
    expect(observers.every((observer) => observer.disconnected)).toBe(true);
  });

  it("disconnects when the element closes", () => {
    const { observers, live } = fakeResizeObservers();
    const view = render(
      <Floating anchors={[{ top: 40, bottom: 60, left: 300 }]} onContainerResize={() => {}} />,
    );
    expect(live()).toHaveLength(1);
    view.rerender(<Floating anchors={[]} onContainerResize={() => {}} />);
    expect(live()).toHaveLength(0);
    expect(observers.every((observer) => observer.disconnected)).toBe(true);
  });
});
