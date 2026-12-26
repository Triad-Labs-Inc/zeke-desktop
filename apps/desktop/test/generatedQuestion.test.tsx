// @vitest-environment jsdom
import {
  act,
  cleanup,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import {
  checkGeneratedUi,
  type GeneratedUiAnswers,
  type GeneratedUiComponentName,
  generatedUiComponents,
  saveGeneratedUi,
} from "@zeke/shared/generatedUi";
import { useState } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { GeneratedQuestion } from "../src/renderer/lib/generatedUi/generated-question.tsx";
import { installDialogShims } from "./fakeZeke.tsx";

installDialogShims();

// The first question loads json-render and the components, which on a busy
// machine takes longer than the one second a wait is given.
configure({ asyncUtilTimeout: 10_000 });

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const savedOf = (input: unknown) => {
  const check = checkGeneratedUi(input);
  if (!check.ok) {
    throw new Error(check.errors.join("\n"));
  }
  return saveGeneratedUi(check.spec);
};

const one = (type: GeneratedUiComponentName, props: object) => ({
  root: "q",
  elements: { q: { type, props: { id: "q", label: "The question", ...props } } },
});

const show = async (input: unknown, more: { saved?: unknown; disabled?: boolean } = {}) => {
  const onSend = vi.fn<(answers: GeneratedUiAnswers) => void>();
  const onSkip = vi.fn<() => void>();
  const user = userEvent.setup();
  const view = (disabled: boolean) => (
    <GeneratedQuestion
      questionKey="one"
      saved={saved}
      disabled={disabled}
      onSend={onSend}
      onSkip={onSkip}
    />
  );
  const saved = "saved" in more ? more.saved : savedOf(input);
  const { rerender } = render(view(more.disabled ?? false));
  await screen.findByRole("button", { name: "Skip" });
  const send = () =>
    user.click(screen.getByRole("button", { name: /^(Send|Continue|Use this one)$/ }));
  const draw = (disabled: boolean) => rerender(view(disabled));
  /** What a parent does when an answer could not be saved. */
  const letTryAgain = () => {
    draw(true);
    draw(false);
  };
  return { user, onSend, onSkip, send, letTryAgain };
};

beforeAll(async () => {
  // The first question loads json-render, which on a slow machine takes longer than a query waits.
  const saved = savedOf({ question: "Ready?", options: ["Yes", "No"] });
  render(
    <GeneratedQuestion
      questionKey="first"
      saved={saved}
      disabled={false}
      onSend={() => undefined}
      onSkip={() => undefined}
    />,
  );
  await screen.findByRole("button", { name: "Skip" }, { timeout: 25_000 });
  cleanup();
}, 30_000);

const order = () => screen.getAllByRole("listitem").map((row) => row.textContent);

const focusedName = () => document.activeElement?.getAttribute("aria-label");

describe("pick one", () => {
  const input = {
    question: "Who should the page speak to first?",
    options: [{ label: "Small teams", note: "They feel it every day" }, "Teams leaving Slack"],
  };

  it("is a named radio group whose notes describe, not name, their options", async () => {
    const { send, onSend, user } = await show(input);
    const group = screen.getByRole("radiogroup", { name: input.question });
    const [first] = within(group).getAllByRole("radio");
    expect(first).toBe(within(group).getByRole("radio", { name: "Small teams" }));
    expect(
      document.getElementById(first?.getAttribute("aria-describedby") ?? "")?.textContent,
    ).toBe("They feel it every day");
    await user.click(screen.getByText("Teams leaving Slack"));
    await send();
    expect(onSend).toHaveBeenCalledExactlyOnceWith({ answer: "Teams leaving Slack" });
  });

  it("is one tab stop, and the arrow keys choose", async () => {
    const { user, send, onSend } = await show(input);
    await user.tab();
    await user.keyboard("[ArrowDown]");
    expect(screen.getByRole("radio", { name: "Teams leaving Slack" }).ariaChecked).toBe("true");
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Continue" }));
    await send();
    expect(onSend).toHaveBeenCalledWith({ answer: "Teams leaving Slack" });
  });

  it("takes the person's own words, and asks for them when the box is empty", async () => {
    const { user, send, onSend } = await show(input);
    await user.click(screen.getByText("Something else…"));
    const box = screen.getByRole("textbox", { name: "Your own answer" });
    expect(document.activeElement).toBe(box);
    await user.click(screen.getByRole("radio", { name: "Something else…" }));
    await send();
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByText("Type your own answer.")).toBeTruthy();
    expect(document.activeElement).toBe(box);
    await user.type(box, "  Agencies ");
    expect(screen.queryByText("Type your own answer.")).toBeNull();
    await send();
    expect(onSend).toHaveBeenCalledWith({ answer: "Agencies" });
  });

  it("says what is missing and moves the focus to it", async () => {
    const { send, onSend } = await show(input);
    await send();
    expect(onSend).not.toHaveBeenCalled();
    const group = screen.getByRole("radiogroup");
    expect(document.getElementById(group.getAttribute("aria-describedby") ?? "")?.textContent).toBe(
      "Pick one.",
    );
    expect(group.contains(document.activeElement)).toBe(true);
  });

  it("can leave out Something else…", async () => {
    await show({ ...input, other: false });
    expect(screen.queryByText("Something else…")).toBeNull();
  });
});

describe("pick several", () => {
  const input = {
    question: "What goes in?",
    options: ["Signup", "Pricing", "GitHub"],
    multiple: true,
  };

  it("answers in the options' order, own words last, with Space and Tab alone", async () => {
    const { user, send, onSend } = await show(input);
    expect(screen.getByRole("group", { name: "What goes in?" })).toBeTruthy();
    screen.getByRole("checkbox", { name: "GitHub" }).focus();
    await user.keyboard("[Space]");
    await user.tab({ shift: true });
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(screen.getByRole("checkbox", { name: "Signup" }));
    await user.keyboard("[Space]");
    screen.getByRole("checkbox", { name: "Something else…" }).focus();
    await user.keyboard("[Space]");
    await user.tab();
    await user.keyboard("A demo");
    await send();
    expect(onSend).toHaveBeenCalledWith({ answer: ["Signup", "GitHub", "A demo"] });
  });

  it("unpicks, and wants at least one", async () => {
    const { user, send, onSend } = await show(input);
    await user.click(screen.getByText("Pricing"));
    await user.click(screen.getByText("Pricing"));
    await send();
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByText("Pick at least one.")).toBeTruthy();
  });
});

describe("compare", () => {
  const input = one("Compare", {
    options: [
      { label: "Left", note: "As now", preview: { kind: "text", text: "Hello" } },
      { label: "Code", preview: { kind: "code", code: "<b>x</b>" } },
      {
        label: "Picture",
        preview: { kind: "image", fileId: "file_1", versionNumber: 3, alt: "A page" },
      },
    ],
    other: true,
  });

  it("draws each preview in a radio named by its label alone", async () => {
    const { user, onSend } = await show(input);
    expect(screen.getAllByRole("radio")).toHaveLength(4);
    expect(screen.getByRole("radio", { name: "Left" }).textContent).toBe("Hello");
    // Markup is shown, never built.
    expect(screen.getByRole("radio", { name: "Code" }).textContent).toBe("<b>x</b>");
    expect(document.querySelector("b")).toBeNull();
    await user.click(screen.getByRole("radio", { name: "Left" }));
    await user.keyboard("[ArrowRight]");
    await user.click(screen.getByRole("button", { name: "Use this one" }));
    expect(onSend).toHaveBeenCalledWith({ q: "Code" });
  });
});

describe("select", () => {
  const input = one("Select", { options: [{ label: "Red", note: "Warm" }, "Blue"] });

  it("picks from the menu with the keyboard", async () => {
    const { user, send, onSend } = await show(input);
    const trigger = screen.getByRole("combobox", { name: /^The question/ });
    trigger.focus();
    await user.keyboard("[ArrowDown]");
    await screen.findByRole("listbox");
    await user.keyboard("[Home][Enter]");
    await waitFor(() => expect(trigger.textContent).toContain("Red"));
    expect(screen.getByText("Warm")).toBeTruthy();
    await send();
    expect(onSend).toHaveBeenCalledWith({ q: "Red" });
  });

  it("opens a box for Something else…", async () => {
    const { user, send, onSend } = await show(input);
    await user.click(screen.getByRole("combobox"));
    await user.click(await screen.findByRole("option", { name: "Something else…" }));
    await user.type(screen.getByRole("textbox", { name: "Your own answer" }), "Green");
    await send();
    expect(onSend).toHaveBeenCalledWith({ q: "Green" });
  });
});

describe("yes or no", () => {
  it("answers true or false", async () => {
    const { user, send, onSend, letTryAgain } = await show(one("YesNo", {}));
    await user.click(screen.getByText("Yes"));
    await user.keyboard("[ArrowDown]");
    expect(screen.getByRole("radio", { name: "No" }).ariaChecked).toBe("true");
    await send();
    expect(onSend).toHaveBeenLastCalledWith({ q: false });
    letTryAgain();
    await user.click(screen.getByText("Yes"));
    await send();
    expect(onSend).toHaveBeenLastCalledWith({ q: true });
  });

  it("can take the person's own words", async () => {
    const { user, send, onSend } = await show(one("YesNo", { other: true }));
    await user.click(screen.getByText("Something else…"));
    await user.keyboard("Only on Monday");
    await send();
    expect(onSend).toHaveBeenCalledWith({ q: "Only on Monday" });
  });
});

describe("put in order", () => {
  const input = one("OrderedList", { options: ["Signups", "Stars", "Press"] });
  it("moves a row with the keyboard, keeps the focus on it and says where it went", async () => {
    const { user, send, onSend } = await show(input);
    expect(screen.getByRole("list", { name: "The question" })).toBeTruthy();
    screen.getByRole("button", { name: "Move Press, 3 of 3" }).focus();
    await user.keyboard("[ArrowUp]");
    expect(order()).toEqual(["1Signups", "2Press", "3Stars"]);
    expect(focusedName()).toBe("Move Press, 2 of 3");
    expect(screen.getByText("Press is now 2 of 3")).toBeTruthy();
    await user.keyboard("[Home]");
    expect(focusedName()).toBe("Move Press, 1 of 3");
    await user.keyboard("[ArrowUp]");
    expect(order()[0]).toBe("1Press");
    screen.getByRole("button", { name: "Move Signups, 2 of 3" }).focus();
    await user.keyboard("[End]");
    await send();
    expect(onSend).toHaveBeenCalledWith({ q: ["Press", "Stars", "Signups"] });
  });

  it("moves a row by dragging it past its neighbours' middles", async () => {
    const { send, onSend } = await show(input);
    const list = screen.getByRole("list");
    Object.assign(list, { setPointerCapture: () => undefined });
    // Rows of 40 pixels, wherever each one now stands.
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function rect(
      this: Element,
    ) {
      const place = this.parentElement === list ? [...list.children].indexOf(this) : 0;
      return new DOMRect(0, place * 40, 200, 40);
    });
    fireEvent.pointerDown(screen.getByText("Signups"), { button: 0, clientY: 20 });
    fireEvent.pointerMove(list, { clientY: 59 });
    expect(order()[0]).toBe("1Signups");
    fireEvent.pointerMove(list, { clientY: 61 });
    expect(order()).toEqual(["1Stars", "2Signups", "3Press"]);
    fireEvent.pointerMove(list, { clientY: 400 });
    fireEvent.pointerUp(list);
    fireEvent.pointerMove(list, { clientY: 0 });
    await send();
    expect(onSend).toHaveBeenCalledWith({ q: ["Stars", "Press", "Signups"] });
  });
});

describe("typed answers", () => {
  it("sends one line with Enter, trimmed", async () => {
    const { user, onSend } = await show(one("TextField", { placeholder: "A name" }));
    const box = screen.getByRole("textbox", { name: "The question" });
    expect(box.getAttribute("placeholder")).toBe("A name");
    await user.type(box, " Zeke {Enter}");
    expect(onSend).toHaveBeenCalledWith({ q: "Zeke" });
  });

  it("keeps the lines of a long text", async () => {
    const { user, send, onSend } = await show({ question: "Why?" });
    await user.type(screen.getByRole("textbox", { name: "Why?" }), "One{Enter}Two");
    expect(onSend).not.toHaveBeenCalled();
    await send();
    expect(onSend).toHaveBeenCalledWith({ answer: "One\nTwo" });
  });

  it("answers a number as a number, stepped by the arrow keys within its limits", async () => {
    const { user, send, onSend } = await show(one("Number", { min: 1, max: 3 }));
    const field = screen.getByRole("spinbutton", { name: "The question" });
    await user.type(field, "2.5[ArrowUp]");
    expect(field.getAttribute("aria-valuenow")).toBe("3");
    await user.keyboard("[ArrowDown]");
    await send();
    expect(onSend).toHaveBeenCalledWith({ q: 2 });
  });

  it.each([
    ["12a", "Type a number, such as 500."],
    ["9", "Use a number from 1 to 3."],
  ])("refuses %s as a number, even when it is optional", async (typed, problem) => {
    const { user, send, onSend } = await show(one("Number", { min: 1, max: 3, optional: true }));
    await user.type(screen.getByRole("spinbutton"), typed);
    await send();
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByText(problem)).toBeTruthy();
  });

  it.each([
    ["90071992547409931", "[ArrowUp]", "90071992547409932"],
    ["12345678901234.25", "[ArrowUp]", "12345678901235.25"],
    ["0.1", "[ArrowUp]", "1.1"],
    ["-0.50", "[ArrowUp]", "0.50"],
    ["1000", "[ArrowDown]", "999"],
    ["12a", "[ArrowUp]", "12a"],
    [" ", "[ArrowDown]", "-1"],
  ])("steps %s with %s to %s, changing no other digit", async (typed, key, stepped) => {
    const { user } = await show(one("Number", {}));
    const field = screen.getByRole<HTMLInputElement>("spinbutton");
    await user.type(field, `${typed}${key}`);
    expect(field.value).toBe(stepped);
  });

  it("refuses a number too long to reach the agent as it was typed", async () => {
    const { user, send, onSend, letTryAgain } = await show(one("Number", {}));
    const field = screen.getByRole("spinbutton");
    await user.type(field, "90071992547409931");
    await send();
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByText("Use a number of up to 15 digits.")).toBeTruthy();
    for (const [typed, answer] of [
      ["123456789012345", 123_456_789_012_345],
      ["-0012.500", -12.5],
      ["0.000000000001", 1e-12],
      ["10000000000000000000", 1e19],
    ] as const) {
      await user.clear(field);
      await user.type(field, typed);
      await send();
      expect(onSend).toHaveBeenLastCalledWith({ q: answer });
      letTryAgain();
    }
  });

  it("answers a day as YYYY-MM-DD", async () => {
    const { user, send, onSend } = await show(one("Date", {}));
    await user.type(screen.getByLabelText("The question"), "2026-03-12");
    await send();
    expect(onSend).toHaveBeenCalledWith({ q: "2026-03-12" });
  });

  it("does not drop a half-typed date in silence", async () => {
    const { send, onSend } = await show(one("Date", { optional: true }));
    const field = screen.getByLabelText("The question");
    let badInput = true;
    Object.defineProperty(field, "validity", { get: () => ({ badInput }) });
    await send();
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByText("Finish the date, or clear it.")).toBeTruthy();
    expect(document.activeElement).toBe(field);
    // Cleared again, which the browser sends no change for.
    badInput = false;
    await send();
    expect(onSend).toHaveBeenCalledWith({ q: null });
  });
});

describe("several questions", () => {
  const input = {
    root: "card",
    elements: {
      card: { type: "Stack", children: ["title", "about", "line", "row", "who"] },
      title: { type: "Heading", props: { text: "Launch details" } },
      about: { type: "Text", props: { text: "Just <i>two</i> things" } },
      line: { type: "Divider" },
      row: { type: "Row", children: ["goal", "tags"] },
      goal: { type: "Number", props: { id: "goal", label: "Signup goal", optional: true } },
      tags: {
        type: "MultiChoice",
        props: { id: "tags", label: "Tags", options: ["a", "b"], optional: true },
      },
      who: { type: "TextField", props: { id: "who", label: "Who signs it off?" } },
    },
  };

  it("sends every answer by id, empty ones as null or an empty list", async () => {
    const { user, send, onSend } = await show(input);
    expect(screen.getByRole("heading", { name: "Launch details" })).toBeTruthy();
    expect(screen.getByText("Just <i>two</i> things")).toBeTruthy();
    await user.type(screen.getByLabelText("Who signs it off?"), "Ada");
    await send();
    expect(onSend).toHaveBeenCalledExactlyOnceWith({ goal: null, tags: [], who: "Ada" });
  });

  it("sends nothing while one is missing, and keeps the rest", async () => {
    const { user, send, onSend } = await show(input);
    await user.type(screen.getByLabelText("Signup goal"), "500");
    await send();
    expect(onSend).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByLabelText("Who signs it off?"));
    await user.keyboard("Ada{Enter}");
    expect(onSend).toHaveBeenCalledWith({ goal: 500, tags: [], who: "Ada" });
  });
});

describe("the form", () => {
  it("skips without an answer", async () => {
    const { user, onSend, onSkip } = await show({ question: "Why?" });
    await user.click(screen.getByRole("button", { name: "Skip" }));
    expect(onSkip).toHaveBeenCalledOnce();
    expect(onSend).not.toHaveBeenCalled();
  });

  it("does nothing while an answer is on its way", async () => {
    const { user, send, onSend, onSkip } = await show(one("TextField", { optional: true }), {
      disabled: true,
    });
    await send();
    await user.click(screen.getByRole("button", { name: "Skip" }));
    fireEvent.submit(screen.getByRole("textbox").closest("form") ?? document.body);
    expect(onSend).not.toHaveBeenCalled();
    expect(onSkip).not.toHaveBeenCalled();
  });
});

describe("a choice that may be left empty", () => {
  it.each([
    ["Choice", { options: ["x", "y"] }],
    ["YesNo", {}],
    [
      "Compare",
      {
        options: [
          { label: "x", preview: { kind: "text", text: "1" } },
          { label: "y", preview: { kind: "text", text: "2" } },
        ],
      },
    ],
  ] as const)("can be cleared again: %s", async (type, props) => {
    const { user, send, onSend } = await show(one(type, { ...props, optional: true }));
    expect(screen.queryByRole("button", { name: "Clear choice" })).toBeNull();
    await user.click(screen.getAllByRole("radio")[1] ?? document.body);
    await user.click(screen.getByRole("button", { name: "Clear choice" }));
    expect(screen.getAllByRole("radio").map((radio) => radio.ariaChecked)).not.toContain("true");
    expect(document.activeElement).toBe(screen.getAllByRole("radio")[0]);
    expect(screen.queryByRole("button", { name: "Clear choice" })).toBeNull();
    await send();
    expect(onSend).toHaveBeenCalledWith({ q: null });
  });

  it("can be cleared again in a menu", async () => {
    const { user, send, onSend } = await show(
      one("Select", { options: ["Red", "Blue"], optional: true }),
    );
    await user.click(screen.getByRole("combobox"));
    await user.click(await screen.findByRole("option", { name: "Red" }));
    await user.click(screen.getByRole("button", { name: "Clear choice" }));
    expect(screen.getByRole("combobox").textContent).toContain("Pick one");
    await send();
    expect(onSend).toHaveBeenCalledWith({ q: null });
  });

  it("offers no such thing when an answer is needed", async () => {
    const { user } = await show(one("YesNo", {}));
    await user.click(screen.getByText("Yes"));
    expect(screen.queryByRole("button", { name: "Clear choice" })).toBeNull();
  });
});

/** A parent that handles Send in its own way, `disabled` included. Answers a way to press Send. */
const drawParent = async (
  onSend: (
    answers: GeneratedUiAnswers,
    setDisabled: (disabled: boolean) => void,
  ) => void | Promise<void>,
) => {
  const saved = savedOf(one("TextField", { optional: true }));
  function Parent() {
    const [disabled, setDisabled] = useState(false);
    return (
      <GeneratedQuestion
        questionKey="one"
        saved={saved}
        disabled={disabled}
        onSend={(answers) => onSend(answers, setDisabled)}
        onSkip={() => undefined}
      />
    );
  }
  render(<Parent />);
  const button = await screen.findByRole("button", { name: "Send" });
  const user = userEvent.setup();
  return () => user.click(button);
};

describe("answering once", () => {
  it("sends once for a double click, before the parent has drawn anything", async () => {
    const { user, onSend, onSkip, send, letTryAgain } = await show(
      one("TextField", { optional: true }),
    );
    await user.dblClick(screen.getByRole("button", { name: "Send" }));
    await user.type(screen.getByRole("textbox"), "{Enter}");
    await user.click(screen.getByRole("button", { name: "Skip" }));
    expect(onSend).toHaveBeenCalledOnce();
    expect(onSkip).not.toHaveBeenCalled();
    letTryAgain();
    await send();
    expect(onSend).toHaveBeenCalledTimes(2);
  });

  it("opens again when saving fails under a parent that never sets disabled", async () => {
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const onSend = vi
      .fn<() => Promise<void>>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const press = await drawParent(onSend);
    await press();
    await press();
    expect(onSend).toHaveBeenCalledTimes(1);
    first.reject(new Error("Could not save"));
    await act(() => first.promise.catch(() => undefined));
    await press();
    expect(onSend).toHaveBeenCalledTimes(2);
    second.resolve();
    await act(() => second.promise);
    await press();
    expect(onSend).toHaveBeenCalledTimes(2);
  });

  it("opens again when saving fails under a parent that sets disabled on and off at once", async () => {
    const onSend = vi.fn<
      (answers: object, setDisabled: (disabled: boolean) => void) => Promise<void>
    >((_answers, setDisabled) => {
      setDisabled(true);
      setDisabled(false);
      return Promise.reject(new Error("Could not save"));
    });
    const press = await drawParent(onSend);
    await press();
    await press();
    expect(onSend).toHaveBeenCalledTimes(2);
  });

  it("opens again when the parent throws", async () => {
    const onSend = vi.fn<() => void>(() => {
      throw new Error("Could not save");
    });
    const press = await drawParent(onSend);
    await press();
    await press();
    expect(onSend).toHaveBeenCalledTimes(2);
  });

  it("waits for the promise even when disabled goes off before it", async () => {
    const saving = Promise.withResolvers<void>();
    const parent: { setDisabled?: (disabled: boolean) => void } = {};
    const onSend = vi.fn<(answers: object, set: (disabled: boolean) => void) => Promise<void>>(
      (_answers, set) => {
        parent.setDisabled = set;
        set(true);
        return saving.promise;
      },
    );
    const press = await drawParent(onSend);
    await press();
    act(() => parent.setDisabled?.(false));
    await press();
    expect(onSend).toHaveBeenCalledTimes(1);
    saving.resolve();
    await act(() => saving.promise);
    await press();
    expect(onSend).toHaveBeenCalledTimes(2);
  });

  it("holds for the plain question too", async () => {
    const { user, onSkip } = await show(undefined, { saved: null });
    await user.dblClick(screen.getByRole("button", { name: "Skip" }));
    expect(onSkip).toHaveBeenCalledOnce();
  });
});

describe("answers kept from before", () => {
  const input = {
    root: "card",
    elements: {
      card: { type: "Stack", children: ["one", "many", "order", "day", "words"] },
      one: { type: "Choice", props: { id: "one", label: "One", options: ["a", "b"] } },
      many: {
        type: "MultiChoice",
        props: { id: "many", label: "Many", options: ["a", "b"], other: false },
      },
      order: { type: "OrderedList", props: { id: "order", label: "Order", options: ["x", "y"] } },
      day: { type: "Date", props: { id: "day", label: "Day", optional: true } },
      words: { type: "LongText", props: { id: "words", label: "Words", optional: true } },
    },
  };
  const draw = async (keptDrafts: unknown) => {
    const onSend = vi.fn<(answers: GeneratedUiAnswers) => void>();
    const onDraftsChange = vi.fn<(drafts: unknown) => void>();
    const user = userEvent.setup();
    render(
      <GeneratedQuestion
        questionKey="kept"
        saved={savedOf(input)}
        keptDrafts={keptDrafts}
        onDraftsChange={onDraftsChange}
        onSend={onSend}
        onSkip={() => undefined}
      />,
    );
    const send = await screen.findByRole("button", { name: "Send" });
    return { user, onSend, onDraftsChange, send };
  };

  it("fill the question as it was left, from what it told of every change", async () => {
    const first = await draw(undefined);
    await first.user.click(
      within(screen.getByRole("radiogroup")).getByRole("radio", { name: "Something else…" }),
    );
    await first.user.type(screen.getByRole("textbox", { name: "Your own answer" }), "c");
    await first.user.click(screen.getByRole("checkbox", { name: "b" }));
    screen.getByRole("button", { name: /^Move x/ }).focus();
    await first.user.keyboard("[ArrowDown]");
    await first.user.type(screen.getByLabelText("Day"), "2027-01-02");
    await first.user.type(screen.getByLabelText("Words"), "Hi");
    const kept: unknown = JSON.parse(JSON.stringify(first.onDraftsChange.mock.lastCall?.[0]));
    cleanup();

    const second = await draw(kept);
    expect(second.onDraftsChange).not.toHaveBeenCalled();
    await second.user.click(second.send);
    expect(second.onSend).toHaveBeenCalledWith({
      one: "c",
      many: ["b"],
      order: ["y", "x"],
      day: "2027-01-02",
      words: "Hi",
    });
  });

  it("leave out whatever the question does not offer", async () => {
    const { user, onSend, send } = await draw({
      one: { picked: ["1", "0", "9"], text: 7 },
      many: { picked: ["other", "5", "0", "0", null], text: "x" },
      order: { picked: ["0"], text: "" },
      day: { picked: ["unfinished"], text: "soon" },
      words: "nothing like a draft",
      stranger: { picked: [], text: "" },
    });
    await user.click(send);
    expect(onSend).toHaveBeenCalledWith({
      one: "b",
      many: ["a"],
      order: ["x", "y"],
      day: null,
      words: null,
    });
  });
});

describe("what a screen reader is told", () => {
  it("is what to fix, again at every Send, and nothing before", async () => {
    const { user, send } = await show({
      root: "card",
      elements: {
        card: { type: "Stack", children: ["a", "b"] },
        a: { type: "TextField", props: { id: "a", label: "Your name" } },
        b: { type: "TextField", props: { id: "b", label: "Your team" } },
      },
    });
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toBe("");
    await send();
    expect(alert.textContent).toBe("Your name: Type an answer. 2 answers need a look.");
    const said = alert.firstChild;
    await user.type(screen.getByLabelText("Your name"), "Ada{Enter}");
    expect(alert.textContent).toBe("Your team: Type an answer.");
    expect(alert.firstChild).not.toBe(said);
    const again = alert.firstChild;
    await user.type(screen.getByLabelText("Your team"), "{Enter}");
    expect(alert.textContent).toBe("Your team: Type an answer.");
    expect(alert.firstChild).not.toBe(again);
  });
});

/** What each of two cards should hand over. */
const cardAnswers = (words: string, pick: string) => ({
  a: pick,
  "a-label": `${words}Second`,
  c: ["x", "y"],
  "c-help": `${words}Fourth`,
  "a-0-label": `${words}Fifth`,
});

describe("several cards on one page", () => {
  // Ids chosen to run into each other, were they used as they are.
  const input = {
    root: "card",
    elements: {
      card: { type: "Stack", children: ["a", "b", "c", "d", "e"] },
      a: {
        type: "Choice",
        props: { id: "a", label: "First", options: ["x", "y"], optional: true },
      },
      b: { type: "TextField", props: { id: "a-label", label: "Second", optional: true } },
      c: { type: "OrderedList", props: { id: "c", label: "Third", options: ["x", "y"] } },
      d: { type: "TextField", props: { id: "c-help", label: "Fourth", optional: true } },
      e: { type: "TextField", props: { id: "a-0-label", label: "Fifth", optional: true } },
    },
  };
  const card = (onSend: (answers: GeneratedUiAnswers) => void) => (
    <GeneratedQuestion
      questionKey="same"
      saved={savedOf(input)}
      onSend={onSend}
      onSkip={() => undefined}
    />
  );

  it("share no element id, label or radio group, even in roots of their own", async () => {
    const user = userEvent.setup();
    const first = vi.fn<(answers: GeneratedUiAnswers) => void>();
    const second = vi.fn<(answers: GeneratedUiAnswers) => void>();
    render(card(first));
    render(card(second));
    render(
      <GeneratedQuestion
        questionKey="same"
        saved={{ version: 2, spec: { label: "Newer" } }}
        onSend={() => undefined}
        onSkip={() => undefined}
      />,
    );
    await waitFor(() => expect(screen.getAllByRole("radiogroup")).toHaveLength(2));

    const own = [...document.querySelectorAll('[id^="question-form-"]')].map(({ id }) => id);
    expect(own.length).toBeGreaterThan(20);
    expect(new Set(own).size).toBe(own.length);
    for (const attribute of ["for", "aria-labelledby", "aria-describedby"]) {
      for (const element of document.querySelectorAll(`form [${attribute}]`)) {
        for (const id of (element.getAttribute(attribute) ?? "").split(" ")) {
          const named = document.getElementById(id);
          expect(named?.closest("form")).toBe(element.closest("form"));
        }
      }
    }
    const names = screen
      .getAllByRole("radiogroup")
      .map((group) => new Set([...group.querySelectorAll("input")].map(({ name }) => name)));
    expect(names.map((group) => group.size)).toEqual([1, 1]);
    expect(new Set(names.flatMap((group) => [...group])).size).toBe(2);

    for (const [index, words] of ["one", "two"].entries()) {
      for (const label of ["Second", "Fourth", "Fifth"]) {
        await user.type(screen.getAllByLabelText(label)[index] ?? document.body, words + label);
      }
    }
    await user.click(screen.getAllByRole("radio", { name: "x" })[0] ?? document.body);
    await user.click(screen.getAllByRole("radio", { name: "y" })[1] ?? document.body);
    for (const button of screen.getAllByRole("button", { name: "Send" }).slice(0, 2)) {
      await user.click(button);
    }
    expect(first).toHaveBeenCalledExactlyOnceWith(cardAnswers("one", "x"));
    expect(second).toHaveBeenCalledExactlyOnceWith(cardAnswers("two", "y"));
  });

  it("start empty for another question, under a key used before or not", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn<(answers: GeneratedUiAnswers) => void>();
    const view = (questionKey: string, question: string) => (
      <GeneratedQuestion
        questionKey={questionKey}
        saved={savedOf({ question })}
        onSend={onSend}
        onSkip={() => undefined}
      />
    );
    const { rerender } = render(view("one", "First?"));
    await user.type(await screen.findByLabelText("First?"), "Mine");
    // Drawn again from the store, the same question keeps what was typed.
    rerender(view("one", "First?"));
    expect(screen.getByLabelText<HTMLTextAreaElement>("First?").value).toBe("Mine");
    await user.click(screen.getByRole("button", { name: "Send" }));
    rerender(view("one", "Second?"));
    expect(screen.getByLabelText<HTMLTextAreaElement>("Second?").value).toBe("");
    await user.type(screen.getByLabelText("Second?"), "Yours");
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(onSend.mock.calls).toEqual([[{ answer: "Mine" }], [{ answer: "Yours" }]]);
    rerender(view("two", "Second?"));
    expect(screen.getByLabelText<HTMLTextAreaElement>("Second?").value).toBe("");
  });
});

describe("what cannot be drawn", () => {
  it("shows a newer question as its words, and still takes an answer", async () => {
    const { user, onSend } = await show(undefined, {
      saved: { version: 2, spec: { ask: { label: "When?", options: ["Now", "Later"] } } },
    });
    expect(screen.getByText(/needs a newer version of Zeke/)).toBeTruthy();
    for (const words of ["When?", "Now", "Later"]) {
      expect(screen.getByText(words)).toBeTruthy();
    }
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send" }).disabled).toBe(true);
    await user.type(screen.getByRole("textbox", { name: "Your answer" }), "Now");
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(onSend).toHaveBeenCalledWith({ answer: "Now" });
  });

  it("shows every question of a broken one, however many", async () => {
    const lines = Array.from({ length: 120 }, (_, index) => `Question ${index}`);
    const { user, onSend } = await show(undefined, {
      saved: { version: 1, spec: { old: lines.map((label) => ({ label })) } },
    });
    expect(screen.getByText(/can’t be shown as it was laid out/)).toBeTruthy();
    expect(screen.getAllByText(/^Question \d+$/)).toHaveLength(120);
    await user.type(screen.getByRole("textbox", { name: "Your answer" }), "All of them");
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(onSend).toHaveBeenCalledWith({ answer: "All of them" });
  });

  it.each([
    ["holds no words", null],
    ["is too long to show whole", { version: 2, spec: { label: "x".repeat(70_000) } }],
  ])("takes no answer to one that %s", async (_name, saved) => {
    const { user, onSkip } = await show(undefined, { saved });
    expect(screen.getByText(/can’t be answered here, only skipped/)).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Skip" }));
    expect(onSkip).toHaveBeenCalledOnce();
  });
});

it("tests above cover every question there is", () => {
  expect(
    Object.entries(generatedUiComponents).flatMap(([name, { role }]) =>
      role === "question" ? [name] : [],
    ),
  ).toEqual([
    "Choice",
    "MultiChoice",
    "Compare",
    "Select",
    "YesNo",
    "OrderedList",
    "TextField",
    "LongText",
    "Number",
    "Date",
  ]);
});
