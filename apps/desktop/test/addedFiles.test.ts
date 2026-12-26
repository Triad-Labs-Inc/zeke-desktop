import { decodeYDocFromUpdate, readProseMirrorDocFromYDoc } from "@zeke/doc-format";
import { workbookFromYjsUpdate } from "@zeke/doc-format/workbookEditing";
import { studioSheetsSchemaVersion } from "@zeke/shared/studioSheets";
import { Effect } from "effect";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { convertAddedFile, textOfFile } from "../src/main/addedFiles/convertAddedFile.ts";
import {
  addedFileFormatOf,
  readAddedFile,
  refusalBeforeReading,
  shownFileName,
  titleOfFileName,
} from "../src/main/addedFiles/readAddedFile.ts";
import { writeDocx } from "../src/main/docFiles/docDocx.ts";
import { WorkbookCalc } from "../src/main/docs/WorkbookCalc.ts";
import { openSafeZip } from "../src/office/ooxmlZip.ts";
import { zipOf } from "../src/main/studio/studioPptxPostProcess.ts";
import { barsPng, pictureId, wholeDoc } from "./docFileFixtures.ts";
import { wordFile } from "./wordFileFixtures.ts";

/**
 * A file of the person's computer read and made into one of Zeke's
 * documents, before anything is sent: real files in a folder of their own.
 */

const folders: Array<string> = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});
const folderOfFiles = () => {
  const folder = mkdtempSync(path.join(tmpdir(), "zeke-added-files-test-"));
  folders.push(folder);
  return folder;
};
const fileWith = (name: string, content: string | Uint8Array) => {
  const filePath = path.join(folderOfFiles(), name);
  writeFileSync(filePath, content);
  return filePath;
};

/** What a file becomes, or the sentence that says why not. */
const added = async (filePath: string) => {
  const format = addedFileFormatOf(filePath);
  if (format === undefined) return (await refusalBeforeReading(filePath))?.why;
  const read = await readAddedFile(filePath, format);
  if ("refusal" in read) return read.refusal.why;
  const name = path.basename(filePath);
  const conversion = await Effect.runPromise(
    Effect.gen(function* () {
      return yield* convertAddedFile(yield* WorkbookCalc, name, format, read.bytes);
    }).pipe(Effect.provide(WorkbookCalc.layer())),
  );
  return "refusal" in conversion ? conversion.refusal.why : conversion.converted;
};
const converted = async (filePath: string) => {
  const result = await added(filePath);
  if (result === undefined || typeof result === "string") throw new Error(result);
  return result;
};
const textsOf = (update: Uint8Array) =>
  readProseMirrorDocFromYDoc(decodeYDocFromUpdate(update)).children.map((node) => [
    node.type.name,
    node.textContent,
  ]);

type Cells = Readonly<Record<string, { readonly input: string }>>;

/**
 * An Excel file as the sheets engine writes one, its sheets' cells by name:
 * `edit` changes the XML of a part, and `extra` are parts of its own.
 */
const excelWith = async (
  sheets: Readonly<Record<string, Cells>>,
  edit: (part: string, xml: string) => string = (_part, xml) => xml,
  extra: ReadonlyArray<readonly [string, Uint8Array]> = [],
  namedRanges: ReadonlyArray<{ readonly name: string; readonly formula: string }> = [],
) => {
  const made = await Effect.runPromise(
    Effect.gen(function* () {
      return yield* (yield* WorkbookCalc).exportXlsx("Budget", {
        schemaVersion: studioSheetsSchemaVersion,
        sheets: Object.entries(sheets).map(([name, cells], index) => ({
          sheetId: `sheet-${index + 1}`,
          name,
          index,
          cells,
        })),
        namedRanges,
        charts: [],
      });
    }).pipe(Effect.provide(WorkbookCalc.layer())),
  );
  const zip = openSafeZip(made.bytes);
  return zipOf([
    ...(await Promise.all(
      [...zip.entries.keys()].map(
        async (name) =>
          [name, new TextEncoder().encode(edit(name, await zip.readEntryText(name)))] as const,
      ),
    )),
    ...extra,
  ]);
};

/** A number, a formula on it and a word, with `sheet` after its cells and `workbook` before its views. */
const excelFile = (workbook = "", sheet = "") =>
  excelWith(
    { Budget: { A1: { input: "20" }, B1: { input: "=A1*2" }, C1: { input: "Rent" } } },
    (part, xml) =>
      part === "xl/workbook.xml"
        ? xml.replace("<bookViews>", `${workbook}<bookViews>`)
        : part === "xl/worksheets/sheet1.xml"
          ? xml.replace("</sheetData>", `</sheetData>${sheet}`)
          : xml,
  );

/** Hides sheets of a workbook's XML, each in its own way. */
const hiding = (states: Readonly<Record<string, string>>) => (part: string, xml: string) =>
  part !== "xl/workbook.xml"
    ? xml
    : xml.replace(
        /<sheet ([^>]*?)(?: state="[^"]*")?([^>]*?)\/>/g,
        (tag, before: string, after: string) => {
          const hidden = Object.entries(states).find(([name]) => tag.includes(`name="${name}"`));
          return hidden === undefined ? tag : `<sheet ${before}${after} state="${hidden[1]}"/>`;
        },
      );

const alias = (name: string) => `${name} is an alias. Add the original file instead.`;

const broken = (name: string, noun: string) =>
  `${name} could not be opened. It may be damaged, or not ${noun}.`;

describe("a file made into a document", () => {
  it("makes a doc of Markdown with its heading as the title, and says how many pictures stay out", async () => {
    const file = fileWith(
      "notes.md",
      "# Offsite plan\n\n- One\n- Two\n\n![Map](map.png) and ![](https://zeke.example/b.png)\n",
    );
    const { kind, title, update, leftOut } = await converted(file);
    expect([kind, title]).toEqual(["doc", "Offsite plan"]);
    expect(textsOf(update).map(([type]) => type)).toEqual(["bulletList", "paragraph"]);
    expect(leftOut(0)).toBe(
      "Some things in the Markdown file could not be brought in: 2 pictures.",
    );
  });

  it("leaves plain text plain, whatever it was written in", async () => {
    const { title, update, leftOut } = await converted(fileWith("todo.txt", "# One\ntwo\n\nthree"));
    expect(title).toBeNull();
    expect(leftOut(0)).toBeNull();
    expect(textsOf(update)).toEqual([
      ["paragraph", "# Onetwo"],
      ["paragraph", "three"],
    ]);
    expect(textOfFile(new Uint8Array([0xff, 0xfe, 0x68, 0, 0xe9, 0]))).toBe("hé");
    expect(textOfFile(new Uint8Array([0x68, 0xe9]))).toBe("hé");
    expect(textOfFile(new Uint8Array([0x68, 0]))).toBeNull();
  });

  it("makes a doc of a Word file, its pictures apart", async () => {
    const bytes = await writeDocx(wholeDoc, "Plan", new Map([[pictureId, barsPng()]]));
    const { title, update, pictured, leftOut } = await converted(fileWith("plan.docx", bytes));
    expect(title).toBe("Plan");
    expect(textsOf(update).some(([type]) => type === "docImage")).toBe(false);
    expect([...(pictured?.pictures.keys() ?? [])]).toEqual(["picture-1"]);
    expect(leftOut(0)).toBeNull();
    expect(leftOut(1)).toBe("Some things in the Word file could not be brought in: 1 picture.");
  });

  it("says in plain words what a Word file held besides", async () => {
    const { leftOut } = await converted(
      fileWith(
        "old.docx",
        await wordFile(
          `<w:p><w:ins><w:r><w:t>New</w:t></w:r></w:ins><w:r><w:commentReference w:id="1"/></w:r><w:r><w:commentReference w:id="2"/></w:r><m:oMath/></w:p>`,
          { files: [["word/vbaProject.bin", new Uint8Array([1])]] },
        ),
      ),
    );
    expect(leftOut(0)).toBe(
      "Some things in the Word file could not be brought in: 1 equation, 2 comments and its macros. Its tracked changes are shown as accepted.",
    );
  });

  it("makes a sheet of CSV, a formula in it only words", async () => {
    const { kind, update, leftOut } = await converted(
      fileWith("Hiring budget.csv", 'Role,Cost\n"Design, senior",120\n=1+1,007\n'),
    );
    expect(kind).toBe("sheets");
    expect(leftOut(0)).toBeNull();
    const [sheet] = workbookFromYjsUpdate(update).sheets;
    expect(Object.entries(sheet!.cells).map(([at, cell]) => [at, cell.input])).toEqual(
      expect.arrayContaining([
        ["A2", "Design, senior"],
        ["B2", "120"],
        ["A3", "'=1+1"],
        ["B3", "'007"],
      ]),
    );
  });

  it.each([
    ["semicolons", '"Rol; puesto";Coste\nDiseño;1,5\n'],
    ["tabs", "Rol; puesto\tCoste\nDiseño\t1,5\n"],
  ])("finds the columns of a CSV parted by %s", async (_name, text) => {
    const { update } = await converted(fileWith("a.csv", text));
    const cells = workbookFromYjsUpdate(update).sheets[0]!.cells;
    expect(["A1", "B1", "A2", "B2"].map((at) => cells[at]?.input)).toEqual([
      "Rol; puesto",
      "Coste",
      "Diseño",
      "1.5",
    ]);
  });

  it("makes a sheet of an Excel file, formulas and all, and says what stays out", async () => {
    const file = await excelFile(
      "",
      '<mergeCells count="1"><mergeCell ref="A2:B2"/></mergeCells><conditionalFormatting sqref="A1"><cfRule type="expression" priority="1"><formula>A1</formula></cfRule></conditionalFormatting>',
    );
    const { kind, update, leftOut } = await converted(fileWith("budget.xlsx", file));
    expect(kind).toBe("sheets");
    const [sheet] = workbookFromYjsUpdate(update).sheets;
    expect(sheet!.name).toBe("Budget");
    expect(sheet!.cells["B1"]?.input).toBe("=A1*2");
    expect(sheet!.cells["C1"]?.input).toBe("Rent");
    expect(leftOut(0)).toBe(
      "Some things in the Excel file could not be brought in: conditional formatting and merged cells.",
    );
  });
});

const inputsOf = (update: Uint8Array) =>
  workbookFromYjsUpdate(update).sheets.map((sheet) => ({
    name: sheet.name,
    inputs: Object.fromEntries(Object.entries(sheet.cells).map(([at, cell]) => [at, cell.input])),
  }));

const encode = (text: string) => new TextEncoder().encode(text);

describe("what a sheet must not show, or say wrongly", () => {
  it("leaves hidden sheets out, and keeps what formulas made of them", async () => {
    const file = await excelWith(
      {
        Summary: {
          A1: { input: "=Salaries!A1+1" },
          A2: { input: "='Old pay'!A1&\"!\"" },
          A3: { input: "=Total*2" },
          A4: { input: "=A1*2" },
          A5: { input: "=INDIRECT(B5)" },
          B5: { input: "Salaries!A1" },
        },
        Salaries: { A1: { input: "4000" }, A2: { input: "secret name" } },
        "Old pay": { A1: { input: "word" } },
      },
      hiding({ Salaries: "hidden", "Old pay": "veryHidden" }),
      [],
      [{ name: "Total", formula: "Salaries!$A$1" }],
    );
    const { update, leftOut } = await converted(fileWith("pay.xlsx", file));
    const sheets = inputsOf(update);
    expect(sheets.map(({ name }) => name)).toEqual(["Summary"]);
    expect(sheets[0]?.inputs).toMatchObject({
      A1: "4001",
      A2: "'word!",
      A3: "8000",
      A4: "=A1*2",
      A5: "4000",
    });
    expect(workbookFromYjsUpdate(update).namedRanges ?? []).toEqual([]);
    expect(Buffer.from(update).includes("secret name")).toBe(false);
    expect(leftOut(0)).toBe(
      "Some things in the Excel file could not be brought in: 2 hidden sheets. Formulas that used a hidden sheet are kept as their results.",
    );
    const only = await excelWith(
      { Salaries: { A1: { input: "1" } } },
      hiding({ Salaries: "hidden" }),
    );
    expect(await added(fileWith("only.xlsx", only))).toBe("only.xlsx has only hidden sheets.");
  });

  it("keeps a result that would change without a hidden sheet, and nothing else", async () => {
    const file = await excelWith(
      {
        Summary: {
          A1: { input: "=IFERROR(INDIRECT(B1),0)" },
          B1: { input: "Salaries!A1" },
          A2: { input: "=A1*2" },
          A3: { input: "=IFERROR(INDIRECT(B1),0)+NOW()" },
          A4: { input: "=INDIRECT(B4)" },
          B4: { input: "C4" },
          C4: { input: "7" },
          A5: { input: "=NOW()" },
          A6: { input: "=A5+1" },
        },
        Salaries: { A1: { input: "100" } },
      },
      hiding({ Salaries: "hidden" }),
    );
    const { update } = await converted(fileWith("pay.xlsx", file));
    expect(inputsOf(update)[0]?.inputs).toMatchObject({
      A1: "100",
      A2: "=A1*2",
      A3: "=IFERROR(INDIRECT(B1),0)+NOW()",
      A4: "=INDIRECT(B4)",
      A5: "=NOW()",
      A6: "=A5+1",
    });
  });

  it("counts pictures and links, and says hidden rows are shown", async () => {
    const relationships = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
    const file = await excelWith(
      { Budget: { A1: { input: "20" } } },
      (part, xml) =>
        part === "xl/worksheets/sheet1.xml"
          ? xml
              .replace("<row ", '<row hidden="1" ')
              .replace(
                "</worksheet>",
                `<hyperlinks><hyperlink ref="A1" location="Budget!A1"/></hyperlinks><drawing xmlns:r="${relationships}" r:id="rId9"/></worksheet>`,
              )
          : xml,
      [
        [
          "xl/drawings/drawing1.xml",
          encode(
            '<xdr:wsDr xmlns:xdr="urn:x"><xdr:twoCellAnchor><xdr:pic/></xdr:twoCellAnchor><xdr:oneCellAnchor><xdr:pic/></xdr:oneCellAnchor><xdr:oneCellAnchor><xdr:sp/></xdr:oneCellAnchor></xdr:wsDr>',
          ),
        ],
        [
          "xl/worksheets/_rels/sheet1.xml.rels",
          encode(
            `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId9" Type="${relationships}/drawing" Target="../drawings/drawing1.xml"/></Relationships>`,
          ),
        ],
      ],
    );
    expect((await converted(fileWith("a.xlsx", file))).leftOut(0)).toBe(
      "Some things in the Excel file could not be brought in: 2 pictures, 1 text box or shape and 1 link. Its hidden rows and columns are shown.",
    );
  });

  it("reads a European CSV as its author wrote it, and says what it could not settle", async () => {
    const { update, leftOut } = await converted(
      fileWith(
        "ventas.csv",
        "sep=;\nRef;Precio;Fecha\n007;1.234,56;02/03/2024\n1234567890123456789;1,234;25/12/2024\n",
      ),
    );
    expect(inputsOf(update)[0]?.inputs).toEqual({
      A1: "Ref",
      B1: "Precio",
      C1: "Fecha",
      A2: "'007",
      B2: "1234.56",
      C2: "2024-03-02",
      A3: "'1234567890123456789",
      B3: "1.234",
      C3: "2024-12-25",
    });
    expect(leftOut(0)).toBeNull();
    const unclear = await converted(fileWith("a.csv", "a;b\n1.234;02/03/2024\n"));
    expect(inputsOf(unclear.update)[0]?.inputs).toMatchObject({ A2: "'1.234", B2: "'02/03/2024" });
    expect(unclear.leftOut(0)).toBe(
      "2 numbers and dates are kept as text: Zeke could not tell how they are written.",
    );
  });
});

it("counts with long decimals of a CSV file, and keeps them as they were written", async () => {
  const { update } = await converted(
    fileWith("a.csv", "Share\n0.30000000000000004\n0.123456789012345678\n"),
  );
  const evaluated = await Effect.runPromise(
    Effect.gen(function* () {
      return yield* (yield* WorkbookCalc).evaluate(workbookFromYjsUpdate(update));
    }).pipe(Effect.provide(WorkbookCalc.layer())),
  );
  const { cells } = evaluated.sheets[0]!;
  expect(["A2", "A3"].map((at) => cells[at]?.value)).toEqual([0.3, 0.123456789012346]);
  expect(inputsOf(update)[0]?.inputs).toMatchObject({
    A2: "0.30000000000000004",
    A3: "0.123456789012345678",
  });
});

it("shows a price of a CSV file with its sign and currency, as a number", async () => {
  const { update, leftOut } = await converted(
    fileWith("ventas.csv", "Ref;Precio\na;12,50 €\nb;-5,00 €\nc;£3,20\nd;-1.234,50\n"),
  );
  const { cells } = workbookFromYjsUpdate(update).sheets[0]!;
  const evaluated = await Effect.runPromise(
    Effect.gen(function* () {
      return yield* (yield* WorkbookCalc).evaluate(workbookFromYjsUpdate(update));
    }).pipe(Effect.provide(WorkbookCalc.layer())),
  );
  const shown = evaluated.sheets[0]!.cells;
  expect(["B2", "B3", "B4", "B5"].map((at) => shown[at]?.value)).toEqual([12.5, -5, 3.2, -1234.5]);
  expect(["B2", "B3", "B4"].map((at) => shown[at]?.formatted)).toEqual([
    "€12.50",
    "-€5.00",
    "£3.20",
  ]);
  expect(cells["B3"]?.input).toBe("-5.00");
  expect(leftOut(0)).toBeNull();
});

describe("a file that is not added", () => {
  it("is named, with why: its kind, a folder, an alias, nothing in it", async () => {
    const folder = folderOfFiles();
    mkdirSync(path.join(folder, "Old stuff"));
    mkdirSync(path.join(folder, "Letter.pages"));
    mkdirSync(path.join(folder, "folder.md"));
    symlinkSync("/etc/passwd", path.join(folder, "passwords.txt"));
    writeFileSync(path.join(folder, "report.docx"), Buffer.from("book\0\0\0\0mark\0\0\0\0rest"));
    writeFileSync(path.join(folder, "empty.docx"), "");
    writeFileSync(path.join(folder, "blank.md"), " \n\n");
    writeFileSync(path.join(folder, "blank.csv"), "\n");
    for (const name of ["contract.pdf", "photo.PNG", "talk.pptx", "Makefile", "old.doc"]) {
      writeFileSync(path.join(folder, name), "x");
    }
    const why = (name: string) => added(path.join(folder, name));
    expect(await why("contract.pdf")).toBe("Spaces can't open contract.pdf yet.");
    expect(await why("photo.PNG")).toBe("Spaces can't open photo.PNG yet.");
    expect(await why("talk.pptx")).toBe("Spaces can't open talk.pptx yet.");
    expect(await why("Makefile")).toBe("Spaces can't open Makefile yet.");
    expect(await why("Letter.pages")).toBe("Spaces can't open Letter.pages yet.");
    expect(await why("old.doc")).toBe("Spaces can't open old.doc. Save it as .docx first.");
    expect(await why("Old stuff")).toBe("Old stuff is a folder. Add the files in it instead.");
    expect(await why("folder.md")).toBe("folder.md is a folder. Add the files in it instead.");
    expect(await why("passwords.txt")).toBe(alias("passwords.txt"));
    expect(await why("report.docx")).toBe(alias("report.docx"));
    for (const name of ["empty.docx", "blank.md", "blank.csv"]) {
      expect(await why(name)).toBe(`${name} is empty.`);
    }
    expect(await why("gone.md")).toBe("gone.md is not there any more.");
  });

  it("says so when it is broken, or something else under a familiar name", async () => {
    const excel = await excelFile();
    expect(await added(fileWith("a.docx", "%PDF-1.7"))).toBe(broken("a.docx", "a Word file"));
    expect(await added(fileWith("b.docx", excel))).toBe(broken("b.docx", "a Word file"));
    expect(await added(fileWith("c.xlsx", await wordFile("<w:p/>")))).toBe(
      broken("c.xlsx", "an Excel file"),
    );
    expect(await added(fileWith("d.xlsx", excel.slice(0, 300)))).toBe(
      broken("d.xlsx", "an Excel file"),
    );
    expect(await added(fileWith("e.md", barsPng()))).toBe(broken("e.md", "a text file"));
    expect(await added(fileWith("f.csv", excel))).toBe(broken("f.csv", "a text file"));
  });

  it("says so when it is too large, on the disk or once open", async () => {
    const huge = fileWith("huge.md", "x");
    truncateSync(huge, 6 * 1024 * 1024);
    expect(await added(huge)).toBe("huge.md is over 5 MB, the most Spaces can open.");
    expect(await added(fileWith("long.txt", "word ".repeat(120_000)))).toBe(
      "long.txt holds more than one doc can.",
    );
    const bomb = await zipOf([["_rels/.rels", new Uint8Array(40 * 1024 * 1024)]]);
    expect(bomb.byteLength).toBeLessThan(1024 * 1024);
    expect(await added(fileWith("bomb.docx", bomb))).toBe("bomb.docx holds more than one doc can.");
    expect(await added(fileWith("bomb.xlsx", bomb))).toBe(
      "bomb.xlsx holds more than one sheet can.",
    );
    expect(await added(fileWith("wide.csv", ",".repeat(20_000)))).toBe(
      "wide.csv holds more than one sheet can.",
    );
  });

  it("says so for dates sheets cannot do", async () => {
    const old = await excelFile('<workbookPr date1904="1"/>');
    expect(await added(fileWith("mac.xlsx", old))).toBe(
      "mac.xlsx counts its dates from 1904, which sheets can't do yet.",
    );
  });

  it("notices one that changes while it is read", async () => {
    const growing = fileWith("log.txt", "line\n".repeat(1_000_000));
    const outcomes = new Set<string>();
    // Grown before it was opened it is whole, else it is refused: never cut short.
    for (let turn = 0; turn < 20; turn += 1) {
      const reading = readAddedFile(growing, "text");
      for (let more = 0; more < 5; more += 1) {
        appendFileSync(growing, "more\n");
        await new Promise((resolve) => setImmediate(resolve));
      }
      const read = await reading;
      outcomes.add("refusal" in read ? read.refusal.why : String(read.bytes.at(-1)));
    }
    expect(outcomes).toContain("log.txt changed while Zeke read it.");
    expect([...outcomes].every((each) => each === "10" || each.includes("changed"))).toBe(true);
  });

  it.skipIf(process.getuid?.() === 0)("says so for one it may not read", async () => {
    const secret = fileWith("secret.txt", "x");
    chmodSync(secret, 0o000);
    expect(await added(secret)).toBe("Zeke is not allowed to read secret.txt.");
  });

  it("is shown by a name that cannot mislead or run on", () => {
    expect(shownFileName("photo\u202Egpj.exe")).toBe("photogpj.exe");
    expect(shownFileName("a\nb.pdf")).toBe("ab.pdf");
    expect(shownFileName("\u0000")).toBe("This file");
    expect(Array.from(shownFileName(`${"計".repeat(300)}.pdf`)).length).toBeLessThanOrEqual(80);
    expect(titleOfFileName("Company overview.docx")).toBe("Company overview");
    expect(titleOfFileName("Cafe\u0301.md")).toBe("Café");
    expect(Array.from(titleOfFileName("🎉".repeat(300)))).toHaveLength(200);
  });
});
