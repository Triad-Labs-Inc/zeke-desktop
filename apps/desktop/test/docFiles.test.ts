import { buildDocSchema, renderPublicDocHtml } from "@zeke/doc-format";
import { docImageMaxBytes } from "@zeke/shared/docImageRules";
import { webcrypto } from "node:crypto";
import { describe, expect, it } from "vitest";
import { downloadChoicesOf } from "../src/downloadFormats.ts";
import { downloadNameOf } from "../src/main/docFiles/downloadName.ts";
import { writeDocx } from "../src/main/docFiles/docDocx.ts";
import { docPrintHtml, printDocPdf } from "../src/main/docFiles/docPdf.ts";
import { openSafeZip } from "../src/office/ooxmlZip.ts";
import {
  parseSafeXml,
  xmlChild,
  xmlChildren,
  xmlCollectText,
  type XmlNode,
} from "../src/office/safeXml.ts";
import { barsPng, docOf, pictureId, wholeDoc } from "./docFileFixtures.ts";

/** What people get when they download a file: its name, and a doc as Word and PDF. */

describe("a download's name", () => {
  it.each([
    ["Q3 board plan", "Q3 board plan.docx"],
    ["untitled.doc.json", "Untitled.docx"],
    ["  ", "Untitled.docx"],
    ["...", "Untitled.docx"],
    [".hidden", "hidden.docx"],
    ['Q1/Q2: who?\n\tand "why"', "Q1-Q2-who and why.docx"],
    ["../../etc/passwd", "etc-passwd.docx"],
    ["Notes.docx", "Notes.docx"],
    ["v1.2 plan", "v1.2 plan.docx"],
    ["計画 🎉", "計画 🎉.docx"],
  ])("makes %j %j", (title, name) => {
    expect(downloadNameOf(title, "docx")).toBe(name);
  });

  it("fits in 255 bytes for every kind, with its ending", () => {
    for (const title of ["計".repeat(100), "🎉".repeat(200), "a".repeat(1_000)]) {
      for (const { format } of Object.values(downloadChoicesOf).flat()) {
        const name = downloadNameOf(title, format);
        expect(Buffer.byteLength(name)).toBeLessThanOrEqual(200);
        expect(name.endsWith(`.${format}`)).toBe(true);
      }
    }
    expect(downloadNameOf("con", "pdf")).toBe("_con.pdf");
    expect(downloadNameOf("photo\u202Egpj", "pdf")).toBe("photogpj.pdf");
  });

  it("is never Zeke's own JSON, for any kind", () => {
    const formats = Object.values(downloadChoicesOf).flatMap((choices) =>
      choices.map(({ format }) => format),
    );
    expect(formats).toEqual(["docx", "pdf", "md", "pptx", "pdf", "xlsx", "csv", "png", "pdf"]);
  });
});

const docWithPicture = (imageId: string) =>
  buildDocSchema().nodeFromJSON({
    type: "doc",
    content: [{ type: "docImage", attrs: { imageId } }],
  });

const images = new Map([[pictureId, barsPng()]]);

const read = async (bytes: Uint8Array) => {
  const zip = openSafeZip(bytes);
  const part = async (name: string) => parseSafeXml(await zip.readEntryText(name));
  const root = await part("word/document.xml");
  const body = xmlChild(root.local === "document" ? root : root.children[0]!, "body")!;
  return { zip, part, body };
};

const attrOf = (node: XmlNode | undefined, name: string) => node?.attrs[`w:${name}`];
const propertyOf = (paragraph: XmlNode, name: string) => {
  const properties = xmlChild(paragraph, "pPr");
  return properties === undefined ? undefined : xmlChild(properties, name);
};
const paragraphWith = (body: XmlNode, text: string) =>
  body.children.find((node) => node.local === "p" && xmlCollectText(node) === text)!;

const lineOf = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });

const cellOf = (attrs: object) => ({
  type: "tableCell",
  attrs,
  content: [{ type: "paragraph" }],
});
const rowOf = (...cells: ReadonlyArray<object>) => ({ type: "tableRow", content: cells });
const tableOfRows = (...rows: ReadonlyArray<object>) => ({ type: "table", content: rows });
const many = <Item>(count: number, item: (at: number) => Item) =>
  Array.from({ length: count }, (_, at) => item(at));
const lineText = { type: "text", text: "word ".repeat(40) };

describe("a doc as a Word file", () => {
  it("has the title and every block in Word's own styles", async () => {
    const { body, zip } = await read(await writeDocx(wholeDoc, "Plan & more", images));
    expect(zip.entries.has("word/styles.xml")).toBe(true);
    const outline = body.children
      .filter((node) => node.local === "p")
      .map((node) => [attrOf(propertyOf(node, "pStyle"), "val") ?? "", xmlCollectText(node)])
      .filter(([, text]) => text !== "");
    expect(outline).toEqual([
      ["Title", "Plan & more"],
      ["Heading1", "Why now"],
      ["", "Plain, bold, italic, struck, a < b and a link.Second line"],
      ["Heading2", "Lists"],
      ["", "First"],
      ["", "Third"],
      ["", "Fourth"],
      ["", "Second"],
      ["", "One"],
      ["", "Two"],
      ["", "Done"],
      ["", "Inside"],
      ["", "To do"],
      ["Heading3", "Quote and code"],
      ["Quote", "Quoted"],
      ["Quote", "In a quote"],
      ["Code", "const a = 1;if (a < 2) {}"],
      ["Caption", "Figure 1"],
      ["", "The end"],
    ]);
  });

  it("keeps marks, line breaks and links, and nothing of a comment", async () => {
    const bytes = await writeDocx(wholeDoc, "Plan", images);
    const { body, zip, part } = await read(bytes);
    const line = body.children.find((node) => xmlCollectText(node).startsWith("Plain, "))!;
    const looks = xmlChildren(line, "r").map((run) => [
      xmlCollectText(run),
      ...(xmlChild(run, "rPr")?.children.map(({ local }) => local) ?? []),
    ]);
    expect(looks).toContainEqual(["bold", "b", "bCs"]);
    expect(looks).toContainEqual(["italic", "i", "iCs"]);
    expect(looks).toContainEqual(["struck", "strike"]);
    expect(looks).toContainEqual(["a < b", "rFonts", "sz", "shd"]);
    expect(xmlChildren(line, "r").some((run) => xmlChild(run, "br") !== undefined)).toBe(true);
    const id = xmlChild(line, "hyperlink")?.attrs["r:id"];
    const links = await part("word/_rels/document.xml.rels");
    expect(JSON.stringify(links)).toContain("https://zeke.example/a?b=1&c=2");
    expect(JSON.stringify(links)).toContain(`"Id":"${id}"`);
    const parts = [...zip.entries.keys()].filter((name) => /\.(xml|rels)$/.test(name));
    const written = await Promise.all(parts.map((name) => zip.readEntryText(name)));
    expect(written.join("")).not.toContain("secret-comment");
  });

  it("numbers each list on its own, from its start, at its depth", async () => {
    const { body, part } = await read(await writeDocx(wholeDoc, "", images));
    const listOf = (text: string) => {
      const list = propertyOf(paragraphWith(body, text), "numPr")!;
      return [attrOf(xmlChild(list, "numId"), "val"), attrOf(xmlChild(list, "ilvl"), "val")];
    };
    expect(listOf("First")).toEqual(["1", "0"]);
    expect(listOf("Third")).toEqual(["4", "1"]);
    expect(listOf("Fourth")).toEqual(["4", "1"]);
    expect(listOf("One")).toEqual(["5", "0"]);
    expect(listOf("Done")).toEqual(["3", "0"]);
    expect(listOf("Inside")).toEqual(["2", "1"]);
    const numbering = await part("word/numbering.xml");
    const third = xmlChildren(numbering, "abstractNum").find(
      (list) => attrOf(list, "abstractNumId") === "4",
    )!;
    const starts = xmlChildren(third, "lvl").map((level) =>
      attrOf(xmlChild(level, "start"), "val"),
    );
    expect(starts).toEqual(["1", "3", "1", "1", "1", "1", "1", "1", "1"]);
  });

  it("lays a table out with merged cells, alignment and a heading row", async () => {
    const { body } = await read(await writeDocx(wholeDoc, "", images));
    const table = xmlChild(body, "tbl")!;
    const rows = xmlChildren(table, "tr").map((row) =>
      xmlChildren(row, "tc").map((cell) => {
        const properties = xmlChild(cell, "tcPr")!;
        const merge = xmlChild(properties, "vMerge");
        return [
          xmlChildren(cell, "p").map(xmlCollectText).join("/"),
          attrOf(xmlChild(properties, "gridSpan"), "val") ?? "1",
          merge === undefined ? "" : (attrOf(merge, "val") ?? "continue"),
          attrOf(propertyOf(xmlChild(cell, "p")!, "jc"), "val") ?? "",
        ];
      }),
    );
    expect(rows).toEqual([
      [
        ["Name", "1", "", ""],
        ["Middle", "1", "", "center"],
        ["Sum", "1", "", "right"],
      ],
      [
        ["Tall", "1", "restart", ""],
        ["Wide/Twice", "2", "", "center"],
      ],
      [
        ["", "1", "continue", ""],
        ["m", "1", "", "center"],
        ["12", "1", "", "right"],
      ],
    ]);
    expect(xmlChildren(xmlChild(table, "tblGrid")!, "gridCol")).toHaveLength(3);
    expect(xmlChild(xmlChild(xmlChildren(table, "tr")[0]!, "trPr")!, "tblHeader")).toBeDefined();
  });

  it("holds each picture once, at its width, with its description", async () => {
    const twice = docOf(...[0, 1].map(() => ({ type: "docImage", attrs: { imageId: pictureId } })));
    const bytes = await writeDocx(twice, "", images);
    const { zip } = await read(bytes);
    const media = [...zip.entries.keys()].filter((name) => name.startsWith("word/media/"));
    expect(media).toEqual(["word/media/image1.png"]);
    expect(await zip.readEntryBytes(media[0]!)).toEqual(barsPng());

    const { zip: whole } = await read(await writeDocx(wholeDoc, "", images));
    const document = await whole.readEntryText("word/document.xml");
    // Half of the 9,026 twips between A4's margins, 635 to one, and two thirds as high.
    expect(document).toContain('<wp:extent cx="2865755" cy="1910503"/>');
    expect(document).toContain('descr="Three bars"');
    const { zip: without } = await read(await writeDocx(wholeDoc, "", new Map()));
    expect(await without.readEntryText("word/document.xml")).not.toContain("<w:drawing>");
  });

  it("opens for an empty doc, characters XML has none for, a ragged and a very wide table", async () => {
    const empty = await read(await writeDocx(docOf({ type: "paragraph" }), "", images));
    expect(xmlCollectText(empty.body)).toBe("");
    const odd = await read(
      await writeDocx(docOf(lineOf("a\u0000\u0008b\ud800 <&>")), "\u0001T", images),
    );
    expect(xmlCollectText(odd.body)).toMatch(/^Tab.? <&>$/);
    const tableOf = (...rows: ReadonlyArray<ReadonlyArray<object>>) => ({
      type: "table",
      content: rows.map((cells) => ({
        type: "tableRow",
        content: cells.map((attrs) => ({ type: "tableCell", attrs, content: [lineOf("c")] })),
      })),
    });
    const ragged = await read(
      await writeDocx(docOf(tableOf([{}, { rowspan: 9 }, {}], [{}], [{}])), "", images),
    );
    const cells = xmlChildren(xmlChild(ragged.body, "tbl")!, "tr").map(
      (row) => xmlChildren(row, "tc").length,
    );
    // What a short row has none of is one empty cell.
    expect(cells).toEqual([3, 3, 3]);
    const wide = await read(
      await writeDocx(docOf(tableOf(Array.from({ length: 64 }, () => ({})))), "", images),
    );
    expect(xmlChild(wide.body, "tbl")).toBeUndefined();
    expect(xmlCollectText(wide.body)).toBe("c".repeat(64));
  });

  it("puts pictures in as they are, and leaves the thread to others meanwhile", async () => {
    // The largest a doc takes, not compressible: the same bytes under each id.
    const largest = new Uint8Array(docImageMaxBytes);
    for (let at = 0; at < largest.length; at += 65_536) {
      webcrypto.getRandomValues(largest.subarray(at, at + 65_536));
    }
    largest.set(barsPng());
    const ids = ["a", "b", "c"];
    const doc = docOf(...ids.map((imageId) => ({ type: "docImage", attrs: { imageId } })));
    let longestWait = 0;
    let last = performance.now();
    const timer = setInterval(() => {
      longestWait = Math.max(longestWait, performance.now() - last);
      last = performance.now();
    }, 5);
    const bytes = await writeDocx(doc, "", new Map(ids.map((id) => [id, largest])));
    clearInterval(timer);
    longestWait = Math.max(longestWait, performance.now() - last);
    expect(longestWait).toBeLessThan(700);
    const zip = openSafeZip(bytes, {
      maxEntryCount: 50,
      maxArchiveBytes: bytes.length,
      maxEntryUncompressedBytes: bytes.length,
      maxTotalUncompressedBytes: 2 * bytes.length,
    });
    expect(zip.entries.get("word/media/image1.png")?.compressionMethod).toBe(0);
    expect(zip.entries.get("word/document.xml")?.compressionMethod).toBe(8);
  });

  it("writes very large and odd docs in good time", async () => {
    const started = performance.now();
    // One row of 5,000 columns over 30,000 of one: 150 million places, none of them made.
    const wide = tableOfRows(
      rowOf(...many(100, () => cellOf({ colspan: 50 }))),
      ...many(30_000, () => rowOf(cellOf({}))),
    );
    const ragged = docOf(wide);
    const laidOut = performance.now();
    await writeDocx(ragged, "", images);
    expect(performance.now() - laidOut).toBeLessThan(2_500);
    // As wide as Word takes, over many short rows; and tall cells over each other.
    await writeDocx(
      docOf(
        tableOfRows(rowOf(...many(63, () => cellOf({}))), ...many(5_000, () => rowOf(cellOf({})))),
        tableOfRows(
          ...many(5_000, (at) =>
            rowOf(...(at % 50 === 0 ? many(62, () => cellOf({ rowspan: 50 })) : []), cellOf({})),
          ),
        ),
      ),
      "",
      images,
    );
    const marked = many(50_000, (at) => ({
      type: "text",
      text: "ab ",
      marks: [{ type: at % 2 === 0 ? "bold" : "italic" }],
    }));
    const line = { type: "paragraph", content: [lineText] };
    await writeDocx(
      docOf(
        { type: "paragraph", content: marked },
        { type: "codeBlock", content: [{ type: "text", text: "`a\n".repeat(200_000) }] },
        ...many(5_000, () => line),
        ...many(2_000, () => ({
          type: "orderedList",
          content: [{ type: "listItem", content: [line] }],
        })),
      ),
      "Long",
      images,
    );
    expect(performance.now() - started).toBeLessThan(15_000);
  }, 30_000);
});

describe("a doc as a PDF", () => {
  it("prints its title and text, its pictures from the window's own addresses", async () => {
    let asked: Parameters<Parameters<typeof printDocPdf>[3] & object>[0] | undefined;
    const pdf = await printDocPdf(wholeDoc, "Plan <1>", images, async (request) => {
      asked = request;
      return new TextEncoder().encode("%PDF-1.7\n");
    });
    expect(new TextDecoder().decode(pdf)).toContain("%PDF");
    const html = asked!.html;
    expect(html).toContain('<h1 class="doc-title">Plan &lt;1&gt;</h1>');
    const [url, picture] = [...asked!.assetsByUrl!][0]!;
    expect(url).toBe(`zeke-slides-print://render/${asked!.renderToken}/assets/0`);
    expect(picture).toEqual({ bytes: barsPng(), mimeType: "image/png" });
    expect(html).toContain(`<img src="${url}"`);
    for (const part of ["loading=", "secret-comment", "<script", "http://", "javascript:"]) {
      expect(html).not.toContain(part);
    }
  });

  it("prints a private doc's picture whatever its id, which a public page would not ask for", () => {
    const doc = docWithPicture("cover-image");
    expect(docPrintHtml(doc, "", (id) => `x:${id}`)).toContain('<img src="x:cover-image"');
    expect(renderPublicDocHtml(doc, { imageUrl: (id) => `x:${id}` })).not.toContain("<img");
  });

  it("prints long code in blocks Chromium breaks into pages quickly, every line kept", () => {
    const code = Array.from({ length: 1_000 }, (_, at) => (at % 7 === 0 ? "" : `<${at}>`)).join(
      "\n",
    );
    const doc = buildDocSchema().nodeFromJSON({
      type: "doc",
      content: [{ type: "codeBlock", content: [{ type: "text", text: code }] }],
    });
    const html = docPrintHtml(doc, "", () => null);
    const printed = /<pre><code>(.*)<\/code><\/pre>/s.exec(html)![1]!;
    const blocks = printed.split("</div>").slice(0, -1);
    expect(blocks).toHaveLength(20);
    // As a page shows them: each block ends its last line, and a last line break shows nothing.
    const shown = blocks.map((block) => block.replace("<div>", "").replace(/\n$/, ""));
    expect(shown.join("\n").replaceAll("&lt;", "<").replaceAll("&gt;", ">")).toBe(code);
  });

  it("prints a picture that is not here as its caption, and refuses what is not a PDF", async () => {
    const html = docPrintHtml(wholeDoc, "", () => null);
    expect(html).not.toContain("<img");
    expect(html).not.toContain('class="doc-title"');
    expect(html).toContain("Figure 1");
    await expect(
      printDocPdf(wholeDoc, "", images, async () => new Uint8Array([1])),
    ).rejects.toThrow("not a PDF");
  });
});
