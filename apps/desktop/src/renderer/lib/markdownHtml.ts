/**
 * The HTML of drawn Markdown (`MarkdownContent`), for the clipboard: only its
 * structure, so a doc or an email keeps headings, lists and tables in its own
 * looks, and never the window's classes, buttons or icons.
 */

/** The tag each drawn one is copied as; the text of any other is copied without a tag. */
const copiedTags: Readonly<Record<string, string>> = {
  // A heading is drawn one level down, under the page's own.
  H2: "h1",
  H3: "h2",
  H4: "h3",
  H5: "h4",
  H6: "h5",
  P: "p",
  BLOCKQUOTE: "blockquote",
  PRE: "pre",
  CODE: "code",
  STRONG: "strong",
  EM: "em",
  S: "s",
  TABLE: "table",
  THEAD: "thead",
  TBODY: "tbody",
  TR: "tr",
  TH: "th",
  TD: "td",
};

const escaped = (text: string): string =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const isLeftOut = (element: Element): boolean =>
  element.getAttribute("aria-hidden") === "true" || element.hasAttribute("data-not-copied");

const isList = (node: Node): node is Element =>
  node instanceof Element && (node.tagName === "UL" || node.tagName === "OL");

const insideOf = (node: Node, inCode: boolean): string => {
  let html = "";
  let lists: Array<Element> = [];
  for (const child of node.childNodes) {
    if (isList(child)) {
      lists.push(child);
      continue;
    }
    html += listsHtml(lists) + htmlOf(child, inCode);
    lists = [];
  }
  return html + listsHtml(lists);
};

/**
 * Lists are drawn flat, each item with the depth it was written at, and one of
 * another kind inside a list is drawn as a list after it. Copied, what is
 * deeper goes inside the item above it.
 */
const listsHtml = (lists: ReadonlyArray<Element>): string => {
  const open: Array<{ readonly tag: string; readonly depth: number; next: number }> = [];
  let html = "";
  const close = () => {
    html += `</li></${open.pop()?.tag}>`;
  };
  for (const list of lists) {
    const tag = list.tagName.toLowerCase();
    // Only a drawn list's first item says its number: a list inside it starts at 1.
    let start: number | null = Number(list.getAttribute("start") ?? 1);
    for (const item of list.children) {
      const depth = Number(item.getAttribute("data-depth") ?? 0);
      while ((open.at(-1)?.depth ?? -1) > depth) {
        close();
      }
      let around = open.at(-1);
      const isAnother =
        around?.tag !== tag || (tag === "ol" && start !== null && start !== around.next);
      if (around?.depth === depth && isAnother) {
        close();
        around = open.at(-1);
      }
      if (around?.depth === depth) {
        html += "</li>";
      } else {
        around = { tag, depth, next: start ?? 1 };
        html += tag === "ol" && around.next !== 1 ? `<ol start="${around.next}">` : `<${tag}>`;
        open.push(around);
      }
      around.next += 1;
      start = null;
      const checked = item.getAttribute("data-checked");
      const box = checked === null ? "" : checked === "true" ? "☑ " : "☐ ";
      html += `<li>${box}${insideOf(item, false)}`;
    }
  }
  while (open.length > 0) {
    close();
  }
  return html;
};

const htmlOf = (node: Node, inCode: boolean): string => {
  if (node.nodeType === Node.TEXT_NODE) {
    const text = escaped(node.nodeValue ?? "");
    return inCode ? text : text.replaceAll("\n", "<br>");
  }
  if (!(node instanceof Element) || isLeftOut(node)) {
    return "";
  }
  if (node.tagName === "HR") {
    return "<hr>";
  }
  const inside = insideOf(node, inCode || node.tagName === "PRE");
  if (node.tagName === "A") {
    const href = node.getAttribute("href") ?? "";
    // Studio's own links open nothing outside Zeke: their words are enough.
    return /^(?:https?:|mailto:)/i.test(href) ? `<a href="${escaped(href)}">${inside}</a>` : inside;
  }
  const tag = copiedTags[node.tagName];
  const align = node.getAttribute("data-align");
  const style = align === "right" || align === "center" ? ` style="text-align:${align}"` : "";
  return tag === undefined ? inside : `<${tag}${style}>${inside}</${tag}>`;
};

export const markdownHtml = (drawn: Iterable<Element>): string =>
  [...drawn].map((element) => insideOf(element, false)).join("");
