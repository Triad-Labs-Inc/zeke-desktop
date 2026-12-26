import { describe, expect, it } from "vitest";
import { writeDocx } from "../src/main/docFiles/docDocx.ts";
import { DocxNotRead, readDocx } from "../src/main/docFiles/readDocx.ts";
import { zipOf } from "../src/main/studio/studioPptxPostProcess.ts";
import { OfficeParseError } from "../src/office/ooxmlZip.ts";
import { barsPng, docOf, pictureId, wholeDoc } from "./docFileFixtures.ts";
import { wordFile } from "./wordFileFixtures.ts";

/** What a Word file reads as: one this app wrote, one Word wrote, and one made to do harm. */

interface Json {
  readonly type: string;
  readonly text?: string;
  readonly attrs?: Record<string, unknown>;
  readonly marks?: ReadonlyArray<{
    readonly type: string;
    readonly attrs?: { readonly href?: string };
  }>;
  readonly content?: ReadonlyArray<Json>;
}

/** Attributes Word has no place for, or that name something of the doc's own. */
const notInWord = new Set(["blockId", "language"]);
const defaults: Readonly<Record<string, unknown>> = { colspan: 1, rowspan: 1 };

/** A doc as plain values: nothing that is only a default, and no comments. */
const plain = (node: Json): object => {
  const attrs = Object.fromEntries(
    Object.entries(node.attrs ?? {}).filter(
      ([name, value]) => !notInWord.has(name) && value !== null && defaults[name] !== value,
    ),
  );
  const marks = (node.marks ?? []).flatMap((mark) =>
    mark.type === "comment" ? [] : [mark.type === "link" ? { link: mark.attrs?.href } : mark.type],
  );
  return {
    [node.type]: node.text ?? (node.content ?? []).map(plain),
    ...(Object.keys(attrs).length === 0 ? {} : { attrs }),
    ...(marks.length === 0 ? {} : { marks }),
  };
};
const contentOf = (doc: ReturnType<typeof docOf>) =>
  doc.children.map((node) => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- ProseMirror's own JSON
    return plain(node.toJSON() as Json);
  });

const text = (value: string, ...marks: ReadonlyArray<string>) => ({
  type: "text",
  text: value,
  marks: marks.map((type) => ({ type })),
});
const block = (type: string, ...content: ReadonlyArray<object>) => ({ type, content });
const p = (value: string) => block("paragraph", text(value));
const li = (...content: ReadonlyArray<object>) => block("listItem", ...content);

const writtenAndRead = async (doc: ReturnType<typeof docOf>, title = "") =>
  readDocx(await writeDocx(doc, title, new Map([[pictureId, barsPng()]])));

const lines = async (body: string, parts: Parameters<typeof wordFile>[1] = {}) => {
  const { doc, leftOut, title } = await readDocx(await wordFile(body, parts));
  return { content: contentOf(doc), leftOut, title };
};
const nothingLeftOut = {
  pictures: 0,
  drawings: 0,
  textBoxes: 0,
  equations: 0,
  comments: 0,
  notes: 0,
  headersAndFooters: 0,
  macros: false,
  contents: false,
  trackedChanges: 0,
  filesInside: 0,
  hiddenText: false,
  symbols: 0,
  raised: 0,
};

const run = (properties: string, words: string) =>
  `<w:r><w:rPr>${properties}</w:rPr><w:t xml:space="preserve">${words}</w:t></w:r>`;

/** A style with `look` for its text, based on another unless `base` is empty. */
const lookStyle = (kind: string, id: string, base: string, look: string) =>
  `<w:style w:type="${kind}" w:styleId="${id}"><w:name w:val="${id}"/>${base === "" ? "" : `<w:basedOn w:val="${base}"/>`}<w:rPr>${look}</w:rPr></w:style>`;
const inStyle = (id: string, ...runs: ReadonlyArray<string>) =>
  `<w:p><w:pPr><w:pStyle w:val="${id}"/></w:pPr>${runs.join("")}</w:p>`;

const level = (at: number, format: string, sign: string, font = "") =>
  `<w:lvl w:ilvl="${at}"><w:start w:val="1"/><w:numFmt w:val="${format}"/><w:lvlText w:val="${sign}"/><w:pPr><w:ind w:left="${720 * (at + 1)}" w:hanging="360"/></w:pPr>${font === "" ? "" : `<w:rPr><w:rFonts w:ascii="${font}"/></w:rPr>`}</w:lvl>`;

const item = (listId: number, at: number, words: string) =>
  `<w:p><w:pPr><w:numPr><w:ilvl w:val="${at}"/><w:numId w:val="${listId}"/></w:numPr></w:pPr><w:r><w:t>${words}</w:t></w:r></w:p>`;

const cell = (inside: string, properties = "") =>
  `<w:tc><w:tcPr>${properties}</w:tcPr>${inside}</w:tc>`;

const words = (value: string) => `<w:p><w:r><w:t>${value}</w:t></w:r></w:p>`;

const picture = (id: string) =>
  `<w:r><w:drawing><wp:inline><wp:extent cx="${300 * 9525}" cy="1"/><wp:docPr id="1" descr="Bars"/><a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="${id}"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;

const refusal = async (bytes: Uint8Array) =>
  readDocx(bytes).then(
    () => "read",
    (error: unknown) =>
      error instanceof DocxNotRead
        ? error.reason
        : error instanceof OfficeParseError
          ? error.code
          : `unexpected: ${String(error)}`,
  );

const word = (name: string, xml: string) =>
  zipOf([
    [
      "_rels/.rels",
      new TextEncoder().encode(
        `<Relationships><Relationship Id="a" Type="x/officeDocument" Target="${name}"/></Relationships>`,
      ),
    ],
    ["word/document.xml", new TextEncoder().encode(xml)],
  ]);

/** A paragraph of nothing but `value`, as {@link plain} has it. */
const one = (value: string) => ({ paragraph: [{ text: value }] });

describe("a Word file this app wrote", () => {
  it("reads back as the same doc, with its title and picture", async () => {
    const { title, doc, pictures, leftOut } = await writtenAndRead(wholeDoc, "Plan & more");
    expect(title).toBe("Plan & more");
    expect(leftOut).toEqual(nothingLeftOut);
    expect([...pictures.values()]).toEqual([barsPng()]);
    const read = JSON.stringify(contentOf(doc)).replaceAll("picture-1", pictureId);
    expect(JSON.parse(read)).toEqual(contentOf(wholeDoc));
  });

  it.each<[string, ReadonlyArray<object>]>([
    ["paragraphs and empty ones", [p("One"), block("paragraph"), p("Two")]],
    [
      "items of several blocks",
      [
        block(
          "bulletList",
          li(p("First"), p("More of it"), block("blockquote", p("Quoted in it"))),
          li(p("Second"), block("codeBlock", text("a\n\tb"))),
        ),
        p("After"),
      ],
    ],
    [
      "quotes in quotes, and lists in them",
      [
        block(
          "blockquote",
          p("Outer"),
          block("blockquote", p("Inner")),
          block("bulletList", li(p("Item"), block("bulletList", li(p("Deeper")))), li(p("Next"))),
          p("Outer again"),
        ),
        block("bulletList", li(p("Not quoted"))),
        block("blockquote", block("orderedList", li(p("Quoted number")))),
      ],
    ],
    [
      "numbered lists that start again",
      [
        { ...block("orderedList", li(p("Five"))), attrs: { start: 5 } },
        { ...block("orderedList", li(p("One")), li(p("Two"))), attrs: { start: 1 } },
      ],
    ],
    [
      "a table and a picture in a list, and two tables on end",
      [
        block(
          "bulletList",
          li(p("Item"), block("table", block("tableRow", block("tableCell", p("In it"))))),
          li(p("Next")),
        ),
        block("table", block("tableRow", block("tableCell", p("One")))),
        block("table", block("tableRow", block("tableCell", p("Two")))),
        block("blockquote", block("table", block("tableRow", block("tableCell", p("Quoted"))))),
      ],
    ],
    [
      "code blocks on end, and marks over each other",
      [
        block("codeBlock", text("one")),
        block("codeBlock", text("two")),
        block(
          "paragraph",
          text("both", "bold", "italic"),
          text(" x ", "strike"),
          text("c", "code"),
        ),
      ],
    ],
  ])("reads back %s", async (_name, content) => {
    const doc = docOf(...content);
    expect(contentOf((await writtenAndRead(doc)).doc)).toEqual(contentOf(doc));
  });

  it("reads back an empty doc, and an untitled one", async () => {
    const { title, doc } = await writtenAndRead(docOf({ type: "paragraph" }));
    expect(title).toBeNull();
    expect(contentOf(doc)).toEqual([{ paragraph: [] }]);
  });
});

describe("a Word file Word wrote", () => {
  it("reads headings of any depth, by style and by outline level", async () => {
    const { content, title } = await lines(
      `<w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>Company overview</w:t></w:r></w:p>
       <w:p><w:pPr><w:pStyle w:val="berschrift1"/></w:pPr><w:r><w:t>One</w:t></w:r></w:p>
       <w:p><w:pPr><w:pStyle w:val="Heading5"/></w:pPr><w:r><w:t>Five</w:t></w:r></w:p>
       <w:p><w:pPr><w:outlineLvl w:val="1"/></w:pPr><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t>Two</w:t></w:r></w:p>`,
      {
        styles: `<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/></w:style>
          <w:style w:type="paragraph" w:styleId="berschrift1"><w:name w:val="heading 1"/><w:rPr><w:b/></w:rPr></w:style>
          <w:style w:type="paragraph" w:styleId="Heading5"><w:name w:val="heading 5"/></w:style>`,
      },
    );
    expect(title).toBe("Company overview");
    expect(content).toEqual([
      { heading: [{ text: "One" }], attrs: { level: 1 } },
      { heading: [{ text: "Five" }], attrs: { level: 3 } },
      { heading: [{ text: "Two" }], attrs: { level: 2 } },
    ]);
  });

  it("reads marks from a run, its style and its paragraph's, and links two ways", async () => {
    const { content } = await lines(
      `<w:p><w:pPr><w:pStyle w:val="Loud"/></w:pPr>${run("", "loud ")}${run('<w:b w:val="0"/>', "quiet ")}${run('<w:rStyle w:val="Slanted"/><w:b w:val="0"/>', "slanted")}</w:p>
       <w:p><w:hyperlink r:id="web"><w:r><w:t>web</w:t></w:r></w:hyperlink><w:hyperlink r:id="file"><w:r><w:t> file</w:t></w:r></w:hyperlink><w:hyperlink r:id="script"><w:r><w:t> script</w:t></w:r></w:hyperlink></w:p>
       <w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> HYPERLINK "https://zeke.example/a" </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>field</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r><w:r><w:t xml:space="preserve"> after</w:t></w:r></w:p>`,
      {
        styles: `<w:style w:type="paragraph" w:styleId="Loud"><w:name w:val="Loud"/><w:rPr><w:b/></w:rPr></w:style>
          <w:style w:type="character" w:styleId="Slanted"><w:name w:val="Slanted"/><w:basedOn w:val="Base"/></w:style>
          <w:style w:type="character" w:styleId="Base"><w:name w:val="Base"/><w:basedOn w:val="Slanted"/><w:rPr><w:i/></w:rPr></w:style>`,
        links: {
          web: "https://zeke.example/",
          file: "file:///etc/passwd",
          script: "javascript:alert(1)",
        },
      },
    );
    expect(content).toEqual([
      {
        paragraph: [
          { text: "loud ", marks: ["bold"] },
          { text: "quiet " },
          { text: "slanted", marks: ["italic"] },
        ],
      },
      {
        paragraph: [
          { text: "web", marks: [{ link: "https://zeke.example/" }] },
          { text: " file script" },
        ],
      },
      {
        paragraph: [
          { text: "field", marks: [{ link: "https://zeke.example/a" }] },
          { text: " after" },
        ],
      },
    ]);
  });

  it("cancels a look out that a run's style and its paragraph's both have, and none within a style", async () => {
    const strong = '<w:rStyle w:val="Strong"/>';
    const { content, leftOut } = await lines(
      `${inStyle("Louder", run("", "loud "), run(strong, "not "), run(`${strong}<w:b/>`, "again"))}
       ${inStyle("Darker", run("", "Secret"), run('<w:rStyle w:val="Unseen"/>', "shown"))}
       <w:p>${run(strong, "strong")}${run('<w:rStyle w:val="Unseen"/>', "Secret")}</w:p>`,
      {
        styles: [
          lookStyle("paragraph", "Loud", "", "<w:b/>"),
          // Bold as the one it is based on is: that takes nothing back.
          lookStyle("paragraph", "Louder", "Loud", "<w:b/>"),
          lookStyle("paragraph", "Dark", "", "<w:vanish/>"),
          lookStyle("paragraph", "Darker", "Dark", "<w:vanish/>"),
          lookStyle("character", "Strong", "", "<w:b/>"),
          lookStyle("character", "Unseen", "", "<w:vanish/>"),
        ].join(""),
      },
    );
    expect(content).toEqual([
      {
        paragraph: [
          { text: "loud ", marks: ["bold"] },
          { text: "not " },
          { text: "again", marks: ["bold"] },
        ],
      },
      one("shown"),
      { paragraph: [{ text: "strong", marks: ["bold"] }] },
    ]);
    expect(leftOut.hiddenText).toBe(true);
  });

  it("reads Word's lists: nested, going on after a paragraph, in a style, and to tick", async () => {
    const { content } = await lines(
      `${item(1, 0, "One")}${item(1, 1, "a")}<w:p><w:pPr><w:ind w:left="720"/></w:pPr><w:r><w:t>Still one</w:t></w:r></w:p>${item(1, 0, "Two")}
       <w:p><w:r><w:t>Between</w:t></w:r></w:p>${item(1, 0, "Three")}
       <w:p><w:pPr><w:pStyle w:val="ListBullet"/></w:pPr><w:r><w:t>Styled</w:t></w:r></w:p>
       <w:p><w:pPr><w:pStyle w:val="ListBullet2"/></w:pPr><w:r><w:t>Deeper</w:t></w:r></w:p>
       ${item(3, 0, "To do")}${item(0, 0, "No list")}
       <w:p><w:sdt><w:sdtPr><w14:checkbox><w14:checked w14:val="1"/></w14:checkbox></w:sdtPr><w:sdtContent><w:r><w:t>☒</w:t></w:r></w:sdtContent></w:sdt><w:r><w:t xml:space="preserve"> Ticked</w:t></w:r></w:p>`,
      {
        numbering: `<w:abstractNum w:abstractNumId="1">${level(0, "decimal", "%1.")}${level(1, "lowerLetter", "%2)")}</w:abstractNum>
          <w:abstractNum w:abstractNumId="2">${level(0, "bullet", "\uF0B7", "Symbol")}</w:abstractNum>
          <w:abstractNum w:abstractNumId="3">${level(0, "bullet", "\uF0A8", "Wingdings")}</w:abstractNum>
          ${[1, 2, 3].map((id) => `<w:num w:numId="${id}"><w:abstractNumId w:val="${id}"/></w:num>`).join("")}
          <w:num w:numId="4"><w:abstractNumId w:val="2"/></w:num>`,
        styles: `<w:style w:type="paragraph" w:styleId="ListBullet"><w:name w:val="List Bullet"/><w:pPr><w:numPr><w:numId w:val="2"/></w:numPr></w:pPr></w:style>
          <w:style w:type="paragraph" w:styleId="ListBullet2"><w:name w:val="List Bullet 2"/><w:pPr><w:numPr><w:numId w:val="4"/></w:numPr></w:pPr></w:style>`,
      },
    );
    expect(content).toEqual([
      {
        orderedList: [
          {
            listItem: [
              one("One"),
              { orderedList: [{ listItem: [one("a")] }], attrs: { start: 1 } },
              one("Still one"),
            ],
          },
          { listItem: [one("Two")] },
        ],
        attrs: { start: 1 },
      },
      one("Between"),
      { orderedList: [{ listItem: [one("Three")] }], attrs: { start: 3 } },
      {
        bulletList: [
          { listItem: [one("Styled"), { bulletList: [{ listItem: [one("Deeper")] }] }] },
        ],
      },
      { taskList: [{ taskItem: [one("To do")], attrs: { checked: false } }] },
      one("No list"),
      { taskList: [{ taskItem: [one("Ticked")], attrs: { checked: true } }] },
    ]);
  });

  it("reads tables with merged cells, and a table or list inside one as its words", async () => {
    const { content } = await lines(
      `<w:tbl><w:tblGrid><w:gridCol w:w="1500"/><w:gridCol w:w="3000"/></w:tblGrid>
        <w:tr><w:trPr><w:tblHeader/></w:trPr>${cell(words("Name"))}${cell(words("Sum"))}</w:tr>
        <w:tr>${cell(words("Tall"), '<w:vMerge w:val="restart"/>')}${cell(words("1"))}</w:tr>
        <w:tr>${cell("<w:p/>", "<w:vMerge/>")}${cell(`<w:tbl><w:tr>${cell(words("in"))}${cell(words("side"))}</w:tr></w:tbl><w:p/>`)}</w:tr>
        <w:tr>${cell(words("Wide"), '<w:gridSpan w:val="2"/>')}</w:tr></w:tbl>`,
    );
    expect(content).toEqual([
      {
        table: [
          {
            tableRow: [
              { tableHeader: [one("Name")], attrs: { colwidth: [100] } },
              { tableHeader: [one("Sum")], attrs: { colwidth: [200] } },
            ],
          },
          {
            tableRow: [
              { tableCell: [one("Tall")], attrs: { rowspan: 2, colwidth: [100] } },
              { tableCell: [one("1")], attrs: { colwidth: [200] } },
            ],
          },
          { tableRow: [{ tableCell: [one("in\tside")], attrs: { colwidth: [200] } }] },
          { tableRow: [{ tableCell: [one("Wide")], attrs: { colspan: 2, colwidth: [100, 200] } }] },
        ],
      },
    ]);
  });

  it("parts the text with a line where a page ends", async () => {
    const { content } = await lines(
      `<w:p><w:r><w:t>One</w:t></w:r></w:p><w:p><w:r><w:br w:type="page"/></w:r></w:p>
       <w:p><w:r><w:t>Two</w:t></w:r><w:r><w:br w:type="page"/></w:r></w:p><w:p><w:r><w:t>Three</w:t></w:r></w:p>`,
    );
    expect(content.map((each) => Object.keys(each)[0])).toEqual([
      "paragraph",
      "horizontalRule",
      "paragraph",
      "horizontalRule",
      "paragraph",
    ]);
  });

  it("leaves out what a doc cannot hold and counts it, and reads tracked changes as accepted", async () => {
    const box = `<w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><wp:anchor><wps:txbx><w:txbxContent><w:p><w:r><w:t>In a box</w:t></w:r></w:p></w:txbxContent></wps:txbx></wp:anchor></w:drawing></mc:Choice><mc:Fallback><w:pict><v:textbox><w:txbxContent><w:p/></w:txbxContent></v:textbox></w:pict></mc:Fallback></mc:AlternateContent></w:r>`;
    const { content, leftOut } = await lines(
      `<w:sdt><w:sdtPr><w:docPartObj><w:docPartGallery w:val="Table of Contents"/></w:docPartObj></w:sdtPr><w:sdtContent><w:p><w:r><w:t>Contents</w:t></w:r></w:p></w:sdtContent></w:sdt>
       <w:p><w:r><w:t xml:space="preserve">Kept </w:t></w:r><w:ins><w:r><w:t>new</w:t></w:r></w:ins><w:del><w:r><w:delText>old</w:delText></w:r></w:del>${box}
       <m:oMath><m:r><m:t>x+1</m:t></m:r></m:oMath><w:r><w:commentReference w:id="0"/></w:r><w:r><w:footnoteReference w:id="1"/></w:r>
       <w:r><w:rPr><w:vanish/></w:rPr><w:t>hidden</w:t></w:r><w:r><w:drawing><wp:inline><a:graphic><a:graphicData><c:chart r:id="none"/></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>
       <w:sectPr><w:headerReference w:type="default" r:id="header"/><w:footerReference w:type="default" r:id="footer"/></w:sectPr>`,
      {
        header: "<w:p><w:r><w:t>Secret</w:t></w:r></w:p>",
        footer: "<w:p/>",
        files: [["word/vbaProject.bin", new Uint8Array([1])]],
      },
    );
    expect(content).toEqual([{ paragraph: [{ text: "Kept new" }] }]);
    expect(leftOut).toEqual({
      ...nothingLeftOut,
      drawings: 1,
      textBoxes: 1,
      equations: 1,
      comments: 1,
      notes: 1,
      headersAndFooters: 1,
      macros: true,
      contents: true,
      hiddenText: true,
      trackedChanges: 2,
    });
  });

  it("reads a picture after its paragraph, and counts one no doc can show or that is elsewhere", async () => {
    const { doc, leftOut, pictures } = await readDocx(
      await wordFile(
        `<w:p><w:r><w:t>See</w:t></w:r>${picture("bars")}${picture("bars")}${picture("metafile")}${picture("gone")}${picture("web")}</w:p>`,
        {
          pictures: { bars: ["bars.png", barsPng()], metafile: ["old.emf", new Uint8Array(50)] },
          links: { web: "https://zeke.example/tracker.png" },
        },
      ),
    );
    expect(pictures.size).toBe(1);
    expect(leftOut.pictures).toBe(3);
    const image = {
      docImage: [],
      attrs: {
        imageId: "picture-1",
        width: 300,
        height: 200,
        align: "left",
        caption: "",
        alt: "Bars",
      },
    };
    expect(contentOf(doc)).toEqual([{ paragraph: [{ text: "See" }] }, image, image]);
  });

  it("gives only the pictures the doc shows, none that was deleted or is hidden", async () => {
    const hidden = picture("hidden").replace("<w:r>", "<w:r><w:rPr><w:vanish/></w:rPr>");
    const boxed = `<w:r><w:drawing><wp:anchor><wps:txbx><w:txbxContent><w:p>${picture("boxed")}</w:p></w:txbxContent></wps:txbx></wp:anchor></w:drawing></w:r>`;
    const either = `<mc:AlternateContent><mc:Choice Requires="wps">${picture("bars")}</mc:Choice><mc:Fallback>${picture("other")}</mc:Fallback></mc:AlternateContent>`;
    const names = ["deleted", "moved", "row", "hidden", "styled", "boxed", "other", "bars"];
    const { doc, pictures } = await readDocx(
      await wordFile(
        `<w:p><w:del>${picture("deleted")}</w:del><w:moveFrom>${picture("moved")}</w:moveFrom>${hidden}${boxed}${either}</w:p>
         <w:p><w:pPr><w:pStyle w:val="Hidden"/></w:pPr>${picture("styled")}</w:p>
         <w:tbl><w:tr>${cell(words("a"))}</w:tr><w:tr><w:trPr><w:del/></w:trPr>${cell(`<w:p>${picture("row")}</w:p>`)}</w:tr></w:tbl>`,
        {
          styles:
            '<w:style w:type="paragraph" w:styleId="Hidden"><w:name w:val="Hidden"/><w:rPr><w:vanish/></w:rPr></w:style>',
          // Each with bytes of its own, to be told apart.
          pictures: Object.fromEntries(
            names.map((name, at) => [name, [`${name}.png`, new Uint8Array([...barsPng(), at])]]),
          ),
        },
      ),
    );
    expect([...pictures.values()].map((bytes) => names[bytes.at(-1)!])).toEqual(["bars"]);
    const shown = contentOf(doc).filter((each) => "docImage" in each);
    expect(shown).toMatchObject([{ attrs: { imageId: [...pictures.keys()][0] } }]);
  });
});

const runOf = (inside: string, properties = "") =>
  `<w:r><w:rPr>${properties}</w:rPr>${inside}</w:r>`;

const said = (value: string) => `<w:t xml:space="preserve">${value}</w:t>`;

const mark = (type: string, inside = "") =>
  `<w:fldChar w:fldCharType="${type}">${inside}</w:fldChar>`;

const sign = (font: string, char: string) => `<w:sym w:font="${font}" w:char="${char}"/>`;

const raised = (value: string, how = "superscript") =>
  runOf(said(value), `<w:vertAlign w:val="${how}"/>`);

const field = (data: string) =>
  runOf(mark("begin", `<w:ffData>${data}</w:ffData>`)) +
  runOf("<w:instrText>FORM</w:instrText>") +
  runOf(mark("end"));

const styled = (style: string, value = "x") =>
  `<w:p><w:pPr><w:pStyle w:val="${style}"/></w:pPr><w:r><w:t>${value}</w:t></w:r></w:p>`;

const indented = (left: string) =>
  `<w:p><w:pPr><w:ind w:left="${left}"/></w:pPr><w:r><w:t>x</w:t></w:r></w:p>`;

describe("words a Word file must not lose silently", () => {
  it("goes on after a field that ends in a deletion, or never", async () => {
    const { content, leftOut } = await lines(
      `<w:p>${runOf(mark("begin"))}${runOf("<w:instrText>PAGE</w:instrText>")}<w:del>${runOf(mark("end"))}</w:del>${runOf(said("same line"))}</w:p>${words("after")}
       <w:p>${runOf(mark("begin"))}${runOf("<w:instrText>PAGE</w:instrText>")}</w:p>${words("and after")}`,
    );
    expect(content).toEqual([one("same line"), one("after"), { paragraph: [] }, one("and after")]);
    expect(leftOut.trackedChanges).toBe(1);
  });

  it("writes the signs of symbol fonts, and counts those it can't", async () => {
    const { content, leftOut } = await lines(
      `<w:p>${runOf(said("Done ") + sign("Wingdings", "F0FC") + sign("Wingdings", "00E0") + sign("Symbol", "F061") + sign("Symbol", "F057") + sign("Webdings", "F061"))}${runOf(said("\uF0AE\uF0B3"), '<w:rFonts w:ascii="Symbol"/>')}</w:p>`,
    );
    expect(content).toEqual([one("Done ✓→αΩ→≥")]);
    expect(leftOut.symbols).toBe(1);
  });

  it("writes raised and lowered numbers as such, and says when it can't", async () => {
    const { content, leftOut } = await lines(
      `<w:p>${runOf(said("10"))}${raised("-6")}${runOf(said(" H"))}${raised("2", "subscript")}${runOf(said("O 1"))}${raised("st")}</w:p>`,
    );
    expect(content).toEqual([one("10⁻⁶ H₂O 1st")]);
    expect(leftOut).toEqual(nothingLeftOut);
    expect((await lines(`<w:p>${raised("note")}</w:p>`)).leftOut.raised).toBe(1);
  });

  it("shows an old form's boxes and choices", async () => {
    const { content } = await lines(
      `<w:p>${runOf(said("Agree "))}${field("<w:checkBox><w:checked/></w:checkBox>")}${field('<w:checkBox><w:default w:val="0"/></w:checkBox>')}${runOf(said(" "))}${field('<w:ddList><w:result w:val="1"/><w:listEntry w:val="No"/><w:listEntry w:val="Yes"/></w:ddList>')}</w:p>`,
    );
    expect(content).toEqual([one("Agree ☒☐ Yes")]);
  });

  it("counts files inside it, and is refused when there is nothing else", async () => {
    const { content, leftOut } = await lines(`${words("Mine")}<w:altChunk r:id="x"/>`);
    expect([content, leftOut.filesInside]).toEqual([[one("Mine")], 1]);
    expect(await refusal(await wordFile('<w:altChunk r:id="x"/><w:p/>'))).toBe("only-inside");
  });

  it("finds cells however they are wrapped, and accepts a deleted row", async () => {
    const { content, leftOut } = await lines(
      `<w:tbl><w:tr><w:customXml>${cell(words("a"))}</w:customXml>${cell(words("b"))}</w:tr><w:tr><w:trPr><w:del/></w:trPr>${cell(words("gone"))}</w:tr></w:tbl>`,
    );
    expect(content).toEqual([
      { table: [{ tableRow: [{ tableCell: [one("a")] }, { tableCell: [one("b")] }] }] },
    ]);
    expect(leftOut.trackedChanges).toBe(1);
  });

  it("keeps a title too long for a doc in its text", async () => {
    const long = "Annual review of everything ".repeat(12).trim();
    const { title, content } = await lines(
      `<w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr>${runOf(said(long))}</w:p>`,
      { styles: '<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/></w:style>' },
    );
    expect(title).toBeNull();
    expect(content).toEqual([{ heading: [{ text: long }], attrs: { level: 1 } }]);
  });
});

describe("a paragraph in the Title style", () => {
  const styles = '<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/></w:style>';
  const titled = (inside: string) =>
    lines(`<w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr>${inside}</w:p>${words("Then")}`, {
      styles,
      pictures: { bars: ["bars.png", barsPng()] },
    });
  const comment = '<w:r><w:commentReference w:id="1"/></w:r>';

  it("gives the doc its title, and its picture the start of the text", async () => {
    const { title, content, leftOut } = await titled(`${runOf(said("Plan"))}${picture("bars")}`);
    expect(title).toBe("Plan");
    expect(content).toMatchObject([{ attrs: { imageId: "picture-1" } }, one("Then")]);
    expect(leftOut).toEqual(nothingLeftOut);
  });

  it("stays out when its style hides it, as a heading's and code's text does", async () => {
    const hide = "<w:rPr><w:vanish/></w:rPr></w:style>";
    const names = ["Title", "heading 1", "Code"];
    const { title, content, leftOut } = await lines(
      `${names.map((_, at) => styled(`s${at}`, `Secret ${at}`)).join("")}
       <w:p><w:pPr><w:pStyle w:val="s1"/></w:pPr>${run('<w:vanish w:val="0"/>', "Shown")}</w:p>`,
      {
        styles: names
          .map(
            (name, at) =>
              `<w:style w:type="paragraph" w:styleId="s${at}"><w:name w:val="${name}"/>${hide}`,
          )
          .join(""),
      },
    );
    expect(title).toBeNull();
    expect(leftOut.hiddenText).toBe(true);
    expect(JSON.stringify(content)).not.toContain("Secret");
    expect(content.at(-1)).toMatchObject({ heading: [{ text: "Shown" }] });
  });

  it("is read once when it is no title after all", async () => {
    const long = await titled(`${runOf(said("Annual review ".repeat(30)))}${comment}`);
    expect([long.title, long.leftOut.comments]).toEqual([null, 1]);
    const bare = await titled(`${picture("bars")}${comment}`);
    expect([bare.title, bare.leftOut.comments]).toEqual([null, 1]);
    expect(bare.content).toMatchObject([{ attrs: { imageId: "picture-1" } }, one("Then")]);
  });
});

describe("a Word file made to do harm, or none at all", () => {
  it("is refused: no zip, no Word file, entities, bombs and paths out of it", async () => {
    expect(await refusal(new Uint8Array(0))).toBe("malformed_zip");
    expect(await refusal(new TextEncoder().encode("%PDF-1.7 not a zip at all"))).toBe(
      "malformed_zip",
    );
    expect(await refusal(await zipOf([["a.txt", new Uint8Array([1])]]))).toBe("not-word");
    expect(await refusal(await word("../../etc/passwd", "<w:document/>"))).toBe("not-word");
    expect(await refusal(await word("https://zeke.example/a.xml", "<a/>"))).toBe("not-word");
    expect(await refusal(await word("word/document.xml", "<workbook/>"))).toBe("not-word");
    expect(await refusal(await word("word/document.xml", "<w:document><w:body>"))).toBe(
      "malformed_xml",
    );
    expect(
      await refusal(
        await word(
          "word/document.xml",
          '<!DOCTYPE d [<!ENTITY a SYSTEM "file:///etc/passwd">]><w:document><w:body><w:p><w:r><w:t>&a;</w:t></w:r></w:p></w:body></w:document>',
        ),
      ),
    ).toBe("xxe_rejected");
    expect(await refusal(await word("word/document.xml", " ".repeat(40 * 1024 * 1024)))).toBe(
      "uncompressed_cap",
    );
    expect(
      await refusal(
        await wordFile("<w:sdt><w:sdtContent>".repeat(150) + "</w:sdtContent></w:sdt>".repeat(150)),
      ),
    ).toBe("malformed_xml");
    const long = `<w:p><w:r><w:t>${"word ".repeat(200)}</w:t></w:r></w:p>`.repeat(600);
    expect(await refusal(await wordFile(long))).toBe("too-long");
  });

  it("stays in bounds: spans, styles and lists that name themselves, odd characters", async () => {
    const { content } = await lines(
      `<w:p><w:pPr><w:pStyle w:val="A"/><w:numPr><w:ilvl w:val="99"/><w:numId w:val="77"/></w:numPr><w:ind w:left="999999999"/></w:pPr><w:r><w:t>a&#0;&#8;b&#xD800;</w:t></w:r></w:p>
       <w:tbl><w:tr><w:tc><w:tcPr><w:gridSpan w:val="4000000"/></w:tcPr><w:p><w:r><w:t>Huge</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:tbl/>`,
      {
        styles: `<w:style w:type="paragraph" w:styleId="A"><w:name w:val="A"/><w:basedOn w:val="B"/></w:style><w:style w:type="paragraph" w:styleId="B"><w:name w:val="B"/><w:basedOn w:val="A"/></w:style>`,
      },
    );
    expect(content).toEqual([
      { paragraph: [{ text: "ab\uFFFD" }] },
      { paragraph: [{ text: "Huge" }] },
    ]);
  });

  it("does no more work for what its numbers say, or for how its parts are chained", async () => {
    const ours =
      '<w:style w:type="paragraph" w:styleId="Code"><w:name w:val="x"/></w:style><w:style w:type="paragraph" w:styleId="CaptionedPicture"><w:name w:val="y"/></w:style>';
    const chain = Array.from(
      { length: 4_000 },
      (_, at) =>
        `<w:style w:type="paragraph" w:styleId="s${at}"><w:name w:val="n${at}"/><w:basedOn w:val="s${at + 1}"/></w:style>`,
    ).join("");
    const begin = '<w:r><w:fldChar w:fldCharType="begin"/></w:r>';
    const files = await Promise.all([
      ...["400000000001", "1e300", String(360 * 3_000_000), "-5"].map((left) =>
        wordFile(indented(left), { styles: ours }),
      ),
      wordFile(styled("s0").repeat(2_000), { styles: chain }),
      wordFile(styled("K").repeat(20_000), {
        styles: '<w:style w:type="paragraph" w:styleId="K"><w:name w:val="Code"/></w:style>',
      }),
      wordFile(`<w:p>${begin.repeat(40_000)}${"<w:r><w:t>x</w:t></w:r>".repeat(40_000)}</w:p>`),
      wordFile(
        `<w:p>${begin}${'<w:r><w:instrText xml:space="preserve">          </w:instrText></w:r>'.repeat(40_000)}</w:p>`,
      ),
      // Fields in fields, each with a long code, around many runs.
      wordFile(
        `<w:p>${`${begin}<w:r><w:instrText xml:space="preserve">${" ".repeat(5_000)}</w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>`.repeat(20)}${"<w:r><w:t>x</w:t></w:r>".repeat(100_000)}</w:p>`,
      ),
    ]);
    for (const [at, file] of files.entries()) {
      const started = performance.now();
      await readDocx(file);
      expect(performance.now() - started, `file ${at}`).toBeLessThan(2_500);
    }
  });

  it("reads a long report in good time", async () => {
    const body =
      `<w:p><w:pPr><w:spacing w:after="0"/></w:pPr>${'<w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">words </w:t></w:r><w:r><w:t xml:space="preserve">and more </w:t></w:r>'.repeat(10)}</w:p>`.repeat(
        3_000,
      );
    const file = await wordFile(body);
    const started = performance.now();
    const { doc } = await readDocx(file);
    expect(doc.childCount).toBe(3_000);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
