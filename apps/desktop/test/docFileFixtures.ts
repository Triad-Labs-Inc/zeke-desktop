import { buildDocSchema } from "@zeke/doc-format";
import { deflateSync, crc32 } from "node:zlib";

/** One doc with every block and mark a doc has, for its files (`docFiles.test.ts`). */

const schema = buildDocSchema();
export const pictureId = "70000000-0000-4000-8000-000000000003";

const text = (value: string, ...marks: ReadonlyArray<object>) => ({
  type: "text",
  text: value,
  marks,
});
const node = (type: string, attrs: object, ...content: ReadonlyArray<object>) => ({
  type,
  attrs,
  content,
});
const paragraph = (...content: ReadonlyArray<object>) => node("paragraph", {}, ...content);
const words = (value: string) => paragraph(text(value));
const mark = (type: string, attrs: object = {}) => ({ type, attrs });
const item = (...content: ReadonlyArray<object>) => node("listItem", {}, ...content);
const task = (checked: boolean, ...content: ReadonlyArray<object>) =>
  node("taskItem", { checked }, ...content);
const row = (...cells: ReadonlyArray<object>) => node("tableRow", {}, ...cells);
const cell = (attrs: object, ...content: ReadonlyArray<object>) =>
  node("tableCell", attrs, ...content);
const header = (attrs: object, value: string) => node("tableHeader", attrs, words(value));

export const docOf = (...content: ReadonlyArray<object>) =>
  schema.nodeFromJSON({ type: "doc", content });

export const wholeDoc = docOf(
  node("heading", { level: 1 }, text("Why now")),
  paragraph(
    text("Plain, "),
    text("bold", mark("bold")),
    text(", "),
    text("italic", mark("italic")),
    text(", "),
    text("struck", mark("strike")),
    text(", "),
    text("a < b", mark("code")),
    text(" and "),
    text("a link", mark("link", { href: "https://zeke.example/a?b=1&c=2" })),
    text(".", mark("comment", { commentId: "secret-comment" })),
    { type: "hardBreak" },
    text("Second line"),
  ),
  node("heading", { level: 2 }, text("Lists")),
  node(
    "bulletList",
    {},
    item(
      words("First"),
      node("orderedList", { start: 3 }, item(words("Third")), item(words("Fourth"))),
    ),
    item(words("Second")),
  ),
  node("orderedList", { start: 1 }, item(words("One")), item(words("Two"))),
  node(
    "taskList",
    {},
    task(true, words("Done"), node("taskList", {}, task(false, words("Inside")))),
    task(false, words("To do")),
  ),
  node("heading", { level: 3 }, text("Quote and code")),
  node("blockquote", {}, words("Quoted"), node("bulletList", {}, item(words("In a quote")))),
  node("codeBlock", { language: "ts" }, text("const a = 1;\n\tif (a < 2) {}")),
  { type: "horizontalRule" },
  node(
    "table",
    {},
    row(
      header({}, "Name"),
      header({ align: "center" }, "Middle"),
      header({ align: "right" }, "Sum"),
    ),
    row(
      cell({ rowspan: 2 }, words("Tall")),
      cell({ colspan: 2, align: "center" }, words("Wide"), words("Twice")),
    ),
    row(cell({ align: "center" }, words("m")), cell({ align: "right" }, words("12"))),
  ),
  node("docImage", {
    imageId: pictureId,
    width: 300,
    height: 200,
    widthPercent: 50,
    align: "right",
    alt: "Three bars",
    caption: "Figure 1",
  }),
  words("The end"),
);

const chunk = (type: string, data: Uint8Array) => {
  const body = Buffer.concat([Buffer.from(type), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
};

/** A real PNG with three bars in it. */
export const barsPng = (width = 300, height = 200): Uint8Array => {
  const rows = Buffer.alloc((width * 3 + 1) * height, 255);
  for (let y = 0; y < height; y += 1) {
    rows[y * (width * 3 + 1)] = 0;
    for (let x = 0; x < width; x += 1) {
      const bar = Math.floor((x / width) * 6);
      const isBar = bar % 2 === 1 && y > height - (height / 4) * ((bar + 1) / 2);
      if (isBar) rows.set([204, 94, 60], y * (width * 3 + 1) + 1 + x * 3);
    }
  }
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, 2, 0, 0, 0], 8);
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", head),
      chunk("IDAT", deflateSync(rows)),
      chunk("IEND", Buffer.alloc(0)),
    ]),
  );
};
