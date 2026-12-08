// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { safeLinkUrl } from "@zeke/shared/messageLinks";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { codeCopiedFor, MessageText } from "../src/renderer/components/message-text.tsx";
import { parseMessage } from "@zeke/shared/messageMarkdown";

// The real parser, watched, so a test can count how often a message renders:
// the component parses its text once each time it renders.
vi.mock("@zeke/shared/messageMarkdown", async (importOriginal) => {
  const original = await importOriginal<typeof import("@zeke/shared/messageMarkdown")>();
  return { ...original, parseMessage: vi.fn<typeof original.parseMessage>(original.parseMessage) };
});

afterEach(cleanup);

/** Elements that could run code, load something or take input. None may appear. */
const forbiddenElements = [
  "script",
  "img",
  "iframe",
  "frame",
  "style",
  "svg",
  "math",
  "object",
  "embed",
  "video",
  "audio",
  "source",
  "link",
  "meta",
  "base",
  "form",
  "input",
  "button",
  "textarea",
];

/**
 * Hostile texts, each with characters that must still show as text. A
 * quote, `<` and `>` cannot be found by Testing Library's text queries
 * inside a link, so the check reads `textContent`.
 */
const hostileTexts: { text: string; shows: string[] }[] = [
  { text: "<script>alert(1)</script>", shows: ["<script>alert(1)</script>"] },
  { text: "<img src=x onerror=alert(1)>", shows: ["<img src=x onerror=alert(1)>"] },
  { text: '<iframe src="https://evil.example"></iframe>', shows: ["<iframe"] },
  { text: '<a href="javascript:alert(1)">x</a>', shows: ['<a href="javascript:alert(1)">x</a>'] },
  { text: "[x](javascript:alert(1))", shows: ["[x](javascript:alert(1))"] },
  { text: "[x](JaVaScRiPt:alert(1))", shows: ["[x](JaVaScRiPt:alert(1))"] },
  { text: "[x]( javascript:alert(1))", shows: ["[x]( javascript:alert(1))"] },
  {
    text: "[x](data:text/html,<script>alert(1)</script>)",
    shows: ["[x](data:text/html,<script>alert(1)</script>)"],
  },
  { text: "[x](file:///etc/passwd)", shows: ["[x](file:///etc/passwd)"] },
  {
    text: "[x](zeke-desktop://auth/callback#token=abc)",
    shows: ["[x](zeke-desktop://auth/callback#token=abc)"],
  },
  { text: "[x](vbscript:msgbox(1))", shows: ["[x](vbscript:msgbox(1))"] },
  { text: "![x](https://evil.example/pixel.png)", shows: ["!", "x"] },
  { text: "<style>body{display:none}</style>", shows: ["<style>body{display:none}</style>"] },
  { text: "<svg onload=alert(1)>", shows: ["<svg onload=alert(1)>"] },
  {
    text: "<object data=x></object><embed src=x>",
    shows: ["<object data=x></object><embed src=x>"],
  },
  { text: "<form><input autofocus onfocus=alert(1)>", shows: ["<form><input"] },
  { text: "&lt;script&gt; &amp; &#60;img&#62;", shows: ["&lt;script&gt; &amp; &#60;img&#62;"] },
  {
    text: "[<img src=x onerror=alert(1)>](https://zeke.example)",
    shows: ["<img src=x onerror=alert(1)>"],
  },
  { text: '[x](https://zeke.example/"onmouseover="alert(1))', shows: ["x"] },
  { text: '[x](https://zeke.example/">alert(1))', shows: ["x"] },
  {
    text: 'https://zeke.example/"><script>alert(1)</script>',
    shows: ["<script>alert(1)</script>"],
  },
  { text: "```html\n<script>alert(1)</script>\n```", shows: ["<script>alert(1)</script>"] },
  { text: "`<img src=x onerror=alert(1)>`", shows: ["<img src=x onerror=alert(1)>"] },
  { text: '**<b style="color:red">x</b>**', shows: ['<b style="color:red">x</b>'] },
  { text: "- <script>alert(1)</script>\n- ok", shows: ["<script>alert(1)</script>", "ok"] },
  { text: "> <img src=x onerror=alert(1)>", shows: ["<img src=x onerror=alert(1)>"] },
  { text: "1. [x](javascript:alert(1))", shows: ["[x](javascript:alert(1))"] },
  { text: '~<a href="javascript:alert(1)">x</a>~', shows: ['<a href="javascript:alert(1)">x</a>'] },
];

/** For a link's `onOpenLink` in tests that do not click it. */
const ignoreLink = () => {};

function expectNothingDangerous(container: HTMLElement) {
  // The one button allowed is a code block's own Copy, which holds only its word.
  const ownButton = "[data-code-copy]";
  expect(
    forbiddenElements.filter(
      (name) => container.querySelector(`${name}:not(${ownButton})`) !== null,
    ),
  ).toEqual([]);
  for (const button of container.querySelectorAll(ownButton)) {
    expect(button.tagName).toBe("BUTTON");
    expect(button.textContent).toBe("Copy");
    expect(button.children).toHaveLength(0);
  }

  const attributes = [...container.querySelectorAll("*")].flatMap((element) =>
    element.getAttributeNames().map((attribute) => `${element.tagName} ${attribute}`),
  );
  expect(
    attributes.filter(
      (attribute) =>
        / on/.test(attribute) || attribute.endsWith(" style") || attribute.endsWith(" target"),
    ),
  ).toEqual([]);

  const links = [...container.querySelectorAll("a")];
  const hrefs = links.map((link) => link.getAttribute("href"));
  expect(hrefs.map((href) => safeLinkUrl(href ?? ""))).toEqual(hrefs);
  // The title shows the address a link opens, whatever its label says.
  expect(links.map((link) => link.getAttribute("title"))).toEqual(hrefs);
}

describe("MessageText safety", () => {
  for (const { text, shows } of hostileTexts) {
    it(`renders ${JSON.stringify(text)} as harmless text`, () => {
      const { container } = render(<MessageText text={text} onOpenLink={ignoreLink} />);
      expectNothingDangerous(container);
      for (const visible of shows) {
        expect(container.textContent).toContain(visible);
      }
    });
  }

  it("does not put a code block's language word in the DOM", () => {
    const { container } = render(
      <MessageText text={"```danger\nhi\n```"} onOpenLink={ignoreLink} />,
    );
    expectNothingDangerous(container);
    expect(container.innerHTML).not.toContain("danger");
  });

  it("keeps an image's address only as a link, never as an image", () => {
    const { container } = render(
      <MessageText text="![x](https://evil.example/pixel.png)" onOpenLink={ignoreLink} />,
    );
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByRole("link", { name: "x" }).getAttribute("href")).toBe(
      "https://evil.example/pixel.png",
    );
  });
});

describe("MessageText", () => {
  it("renders bold, italics, inline code, code blocks and paragraphs", () => {
    const { container } = render(
      <MessageText
        text={"*bold* _italic_ `code`\nnext line\n```\nblock\n```"}
        onOpenLink={ignoreLink}
      />,
    );
    expect(container.querySelector("strong")?.textContent).toBe("bold");
    expect(container.querySelector("em")?.textContent).toBe("italic");
    expect(container.querySelector("p > code")?.textContent).toBe("code");
    expect(container.querySelector("pre > code")?.textContent).toBe("block");
    expect(container.querySelector("p")?.textContent).toBe("bold italic code\nnext line");
  });

  it("renders strikethrough, quotes and lists without their markers", () => {
    const { container } = render(
      <MessageText
        text={"~gone~\n> said **this**\n> and that\n- one\n- two\n4. four\n5. five"}
        onOpenLink={ignoreLink}
      />,
    );
    expect(container.querySelector("s")?.textContent).toBe("gone");
    expect(container.querySelector("blockquote")?.textContent).toBe("said this\nand that");
    expect(container.querySelector("blockquote strong")?.textContent).toBe("this");
    expect([...container.querySelectorAll("ul > li")].map((item) => item.textContent)).toEqual([
      "one",
      "two",
    ]);
    const numbered = container.querySelector("ol");
    expect(numbered?.getAttribute("start")).toBe("4");
    expect([...container.querySelectorAll("ol > li")].map((item) => item.textContent)).toEqual([
      "four",
      "five",
    ]);
    expect(container.textContent).not.toContain("> ");
  });

  it("starts a numbered list at 999 at most, so its numbers stay in the gutter", () => {
    const { container } = render(
      <MessageText text={"123456789. huge\n7. small"} onOpenLink={ignoreLink} />,
    );
    expect(container.querySelector("ol")?.getAttribute("start")).toBe("999");
    const { container: small } = render(<MessageText text={"7. seven"} onOpenLink={ignoreLink} />);
    expect(small.querySelector("ol")?.getAttribute("start")).toBe("7");
  });

  it("shows a link's real address on hover in a list and a quote too", () => {
    render(
      <MessageText
        text={
          "- [https://accounts.google.com](https://evil.example/a)\n> [ok](https://zeke.example)"
        }
        onOpenLink={ignoreLink}
      />,
    );
    expect(screen.getByRole("link", { name: "https://accounts.google.com" }).title).toBe(
      "https://evil.example/a",
    );
    expect(screen.getByRole("link", { name: "ok" }).title).toBe("https://zeke.example/");
  });

  it("renders a link that is never followed, with no target and no referrer", () => {
    render(<MessageText text="[Zeke](https://zeke.example/page)" onOpenLink={ignoreLink} />);
    const link = screen.getByRole("link", { name: "Zeke" });
    expect(link.getAttribute("href")).toBe("https://zeke.example/page");
    expect(link.getAttribute("rel")).toBe("noreferrer noopener");
    expect(link.hasAttribute("target")).toBe(false);
  });

  it("shows every link's real address as its title, also behind a label that looks like another", () => {
    const { container } = render(
      <MessageText
        text={
          "[https://accounts.google.com](https://evil.example/login) and https://zeke.example/a b **[x](mailto:a@b.example)**"
        }
        onOpenLink={ignoreLink}
      />,
    );
    const links = [...container.querySelectorAll("a")];
    expect(links).toHaveLength(3);
    for (const link of links) {
      expect(link.getAttribute("title")).toBe(link.getAttribute("href"));
    }
    expect(screen.getByRole("link", { name: "https://accounts.google.com" }).title).toBe(
      "https://evil.example/login",
    );
  });

  it("hands a clicked link to onOpenLink and prevents the click's default", () => {
    const onOpenLink = vi.fn<(url: string) => void>();
    render(<MessageText text="see https://zeke.example/a." onOpenLink={onOpenLink} />);
    const link = screen.getByRole("link", { name: "https://zeke.example/a" });

    const click = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    fireEvent(link, click);
    expect(click.defaultPrevented).toBe(true);
    expect(onOpenLink).toHaveBeenCalledExactlyOnceWith("https://zeke.example/a");
  });

  it("draws a bare domain as the usual link, opening it as https", () => {
    const onOpenLink = vi.fn<(url: string) => void>();
    const { container } = render(
      <MessageText text="see zeke.so/a. and notes.md" onOpenLink={onOpenLink} />,
    );
    expect(container.querySelectorAll("a")).toHaveLength(1);
    const link = screen.getByRole("link", { name: "zeke.so/a" });
    expect(link.getAttribute("href")).toBe("https://zeke.so/a");
    expect(link.title).toBe("https://zeke.so/a");
    fireEvent.click(link);
    expect(onOpenLink).toHaveBeenCalledExactlyOnceWith("https://zeke.so/a");
    expect(container.textContent).toBe("see zeke.so/a. and notes.md");
  });

  it("hands a middle-clicked link to onOpenLink, and only prevents a right click", () => {
    const onOpenLink = vi.fn<(url: string) => void>();
    render(<MessageText text="[Zeke](https://zeke.example)" onOpenLink={onOpenLink} />);
    const link = screen.getByRole("link", { name: "Zeke" });

    const middle = new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 });
    fireEvent(link, middle);
    expect(middle.defaultPrevented).toBe(true);
    expect(onOpenLink).toHaveBeenCalledExactlyOnceWith("https://zeke.example/");

    const right = new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 2 });
    fireEvent(link, right);
    expect(right.defaultPrevented).toBe(true);
    expect(onOpenLink).toHaveBeenCalledOnce();
  });

  it("renders nothing again when given the same props", () => {
    const parse = vi.mocked(parseMessage);
    parse.mockClear();
    const { rerender } = render(<MessageText text="**same**" onOpenLink={ignoreLink} />);
    const strong = screen.getByText("same");
    expect(parse).toHaveBeenCalledOnce();

    rerender(<MessageText text="**same**" onOpenLink={ignoreLink} />);
    expect(parse).toHaveBeenCalledOnce();
    expect(screen.getByText("same")).toBe(strong);

    rerender(<MessageText text="**changed**" onOpenLink={ignoreLink} />);
    expect(parse).toHaveBeenCalledTimes(2);
    expect(screen.getByText("changed").tagName).toBe("STRONG");
  });
});

/** A clipboard whose `writeText` answers as `writes` says. */
function stubClipboard(writes: () => Promise<void>) {
  const writeText = vi.fn<(text: string) => Promise<void>>(writes);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  return writeText;
}

describe("A code block's Copy button", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    Reflect.deleteProperty(navigator, "clipboard");
  });

  const code = 'const anchor = row.querySelector("[data-message-body]");\n  scroll();';

  it("copies the code as written, says Copied, then Copy again", async () => {
    vi.useFakeTimers();
    const writeText = stubClipboard(() => Promise.resolve());
    const { container } = render(
      <MessageText text={"```ts\n" + code + "\n```"} onOpenLink={ignoreLink} />,
    );
    const button = screen.getByRole("button", { name: "Copy code" });
    expect(button.getAttribute("type")).toBe("button");
    expect(button.className).toContain("select-none");
    // Outside the code: a selection of the block copies the code alone.
    expect(container.querySelector("pre")?.textContent).toBe(code);
    expect(container.querySelector("pre")?.contains(button)).toBe(false);

    await act(async () => {
      fireEvent.click(button);
    });
    expect(writeText).toHaveBeenCalledExactlyOnceWith(code);
    expect(button.textContent).toBe("Copied");
    expect(button.getAttribute("aria-label")).toBe("Copied");

    act(() => {
      vi.advanceTimersByTime(codeCopiedFor - 1);
    });
    expect(button.textContent).toBe("Copied");
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(button.textContent).toBe("Copy");
    expect(button.getAttribute("aria-label")).toBe("Copy code");
  });

  it("stays as it was when the copy fails, saying so without the code", async () => {
    stubClipboard(() => Promise.reject(new Error("denied")));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    render(<MessageText text={"```\nsecret\n```"} onOpenLink={ignoreLink} />);
    const button = screen.getByRole("button", { name: "Copy code" });

    await act(async () => {
      fireEvent.click(button);
    });
    expect(button.textContent).toBe("Copy");
    expect(logged).toHaveBeenCalledExactlyOnceWith("Could not copy a code block");
  });

  it("forgets its timer when it goes", async () => {
    vi.useFakeTimers();
    stubClipboard(() => Promise.resolve());
    const { unmount } = render(<MessageText text={"```\nx\n```"} onOpenLink={ignoreLink} />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
    });
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("is reached by the keyboard", () => {
    render(<MessageText text={"```\nx\n```"} onOpenLink={ignoreLink} />);
    const button = screen.getByRole("button", { name: "Copy code" });
    button.focus();
    expect(document.activeElement).toBe(button);
    expect(button.tabIndex).toBe(0);
  });

  it("renders only its block, never the message, as it changes", async () => {
    stubClipboard(() => Promise.resolve());
    const parse = vi.mocked(parseMessage);
    render(<MessageText text={"before\n```\nx\n```"} onOpenLink={ignoreLink} />);
    parse.mockClear();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
    });
    expect(screen.getByRole("button", { name: "Copied" })).toBeTruthy();
    expect(parse).not.toHaveBeenCalled();
  });

  it("is not there in inert text, which opens no link", () => {
    const { container } = render(<MessageText text={"```\nx\n```"} />);
    expect(container.querySelector("button")).toBeNull();
    expect(container.querySelector("pre > code")?.textContent).toBe("x");
  });
});
