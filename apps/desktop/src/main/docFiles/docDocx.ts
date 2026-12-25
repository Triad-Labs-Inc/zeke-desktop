import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { docTableMaxSpan, isSafeDocLinkUrl, normalizeDocTableAlignment } from "@zeke/doc-format";
import { escapeSvgText } from "@zeke/shared";
import {
  clampDocImageWidthPercent,
  docImageKindOf,
  normalizeDocImageAlignment,
} from "@zeke/shared/docImageRules";
import { imageSizeOf } from "@zeke/shared/imageSizes";
import { zipOf } from "../studio/studioPptxPostProcess.ts";
import type { DocFileImages } from "./docFile.ts";

/**
 * A doc as a Word file (WordprocessingML), written by hand: a doc has some
 * twenty kinds of block and mark, and a library for the whole format would
 * be many times this. Everything uses Word's own styles, lists and tables,
 * so the file can be worked on as if it was made there.
 *
 * The elements inside `w:pPr`, `w:rPr`, `w:tblPr` and `w:tcPr` have a fixed
 * order in the format, and Word calls a file that breaks it damaged.
 */

/** A4 with margins of an inch, in twentieths of a point. */
const page = { width: 11_906, height: 16_838, margin: 1_440 };
const textWidth = page.width - 2 * page.margin;
const textHeight = page.height - 2 * page.margin;
const emuPerPixel = 9_525;
const emuPerTwip = 635;
/** How far a list's text is in from what it lies in. */
const listIndent = 425;
const quoteIndent = 360;
/** Word opens no table with more columns. */
const mostColumns = 63;
/** Nor, in any useful time, one with more cells, those a tall one covers among them. */
const mostCells = 100_000;
const deepestList = 8;

const lists = { bullet: 1, todo: 2, done: 3 } as const;
/** Each numbered list has an id of its own: many readers pass over a list told to start again. */
const firstNumbered = 4;

const namespaces =
  'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
  'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" ' +
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
  'xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"';
const relationshipTypes = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const xmlHeader = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

const stringOf = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const spanOf = (value: unknown): number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 1
    ? Math.min(value, docTableMaxSpan)
    : 1;

/** Where a block lies, and so how it is drawn. */
interface Place {
  /** How far in it starts, in twips. */
  readonly indent: number;
  readonly quotes: number;
  /** How many lists it is in. */
  readonly depth: number;
  /** The list whose sign stands before the item's first paragraph. */
  readonly item: { readonly listId: number; readonly level: number } | null;
  readonly inTable: boolean;
  readonly bold: boolean;
  readonly align: "left" | "center" | "right" | null;
}

const outside: Place = {
  indent: 0,
  quotes: 0,
  depth: 0,
  item: null,
  inTable: false,
  bold: false,
  align: null,
};

const quoteBorder =
  '<w:pBdr><w:left w:val="single" w:sz="18" w:space="10" w:color="D9D9D6"/></w:pBdr>';
const ruleBorder =
  '<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="BFBFBC"/></w:pBdr>';

class DocxWriter {
  readonly #images: DocFileImages;
  readonly #relationships: Array<string> = [];
  readonly #links = new Map<string, string>();
  readonly #media = new Map<string, { readonly id: string; readonly name: string }>();
  readonly #files: Array<readonly [string, Uint8Array]> = [];
  /** Each numbered list, and the number it starts with at its level. */
  readonly #numbered: Array<{ readonly level: number; readonly start: number }> = [];
  #drawings = 0;

  constructor(images: DocFileImages) {
    this.#images = images;
  }

  write(doc: ProseMirrorNode, title: string): Promise<Uint8Array> {
    const heading = title === "" ? "" : this.#paragraph("Title", outside, run(title, ""));
    const body = heading + this.#blocks(doc, outside);
    const section =
      `<w:sectPr><w:pgSz w:w="${page.width}" w:h="${page.height}"/>` +
      `<w:pgMar w:top="${page.margin}" w:right="${page.margin}" w:bottom="${page.margin}" w:left="${page.margin}" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr>`;
    return zipOf([
      ["[Content_Types].xml", xmlPart(contentTypes)],
      ["_rels/.rels", xmlPart(packageRelationships)],
      [
        "word/document.xml",
        xmlPart(`<w:document ${namespaces}><w:body>${body}${section}</w:body></w:document>`),
      ],
      ["word/styles.xml", xmlPart(styles)],
      ["word/numbering.xml", xmlPart(this.#numbering())],
      ["word/settings.xml", xmlPart(settings)],
      [
        "word/_rels/document.xml.rels",
        xmlPart(
          `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
            ["styles", "numbering", "settings"]
              .map(
                (name) =>
                  `<Relationship Id="${name}" Type="${relationshipTypes}/${name}" Target="${name}.xml"/>`,
              )
              .join("") +
            `${this.#relationships.join("")}</Relationships>`,
        ),
      ],
      [
        "docProps/core.xml",
        xmlPart(
          `<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${escapeSvgText(title)}</dc:title></cp:coreProperties>`,
        ),
      ],
      ...this.#files,
    ]);
  }

  #blocks(parent: ProseMirrorNode, place: Place): string {
    let out = "";
    parent.forEach((node, _offset, index) => {
      // The sign stands before an item's first block only.
      out += this.#block(node, index === 0 ? place : { ...place, item: null });
    });
    return out;
  }

  #block(node: ProseMirrorNode, place: Place): string {
    switch (node.type.name) {
      case "paragraph":
        return this.#paragraph(place.quotes > 0 ? "Quote" : "", place, this.#inline(node, place));
      case "heading": {
        const level: unknown = node.attrs["level"];
        const style = `Heading${level === 2 || level === 3 ? level : 1}`;
        return this.#paragraph(style, place, this.#inline(node, place));
      }
      case "bulletList":
      case "orderedList":
      case "taskList":
        return this.#list(node, place);
      case "blockquote":
        return this.#blocks(node, {
          ...place,
          indent: place.indent + quoteIndent,
          quotes: place.quotes + 1,
        });
      case "codeBlock":
        return this.#paragraph("Code", place, run(node.textContent, ""));
      case "horizontalRule":
        return this.#paragraph("", place, "", ruleBorder);
      case "docImage":
        return this.#image(node, place);
      case "docLinkPreview": {
        const url = stringOf(node.attrs["url"]);
        return this.#paragraph("", place, this.#link(url, run(url, linkLook)));
      }
      case "table":
        return this.#table(node, place);
      default:
        return this.#blocks(node, place);
    }
  }

  #paragraph(style: string, place: Place, content: string, border = ""): string {
    const { item, align, quotes, inTable } = place;
    const indent =
      item !== null
        ? `<w:ind w:left="${place.indent}" w:hanging="${listIndent - 85}"/>`
        : place.indent > 0
          ? `<w:ind w:left="${place.indent}"/>`
          : "";
    const properties =
      (style === "" ? "" : `<w:pStyle w:val="${style}"/>`) +
      (item === null
        ? ""
        : `<w:numPr><w:ilvl w:val="${item.level}"/><w:numId w:val="${item.listId}"/></w:numPr>`) +
      (border === "" && quotes > 0 ? quoteBorder : border) +
      // Items stand closer together than paragraphs, and a cell has room of its own.
      (inTable
        ? '<w:spacing w:before="40" w:after="40"/>'
        : place.depth > 0 && style === ""
          ? '<w:spacing w:after="60"/>'
          : "") +
      indent +
      (align === null || align === "left" ? "" : `<w:jc w:val="${align}"/>`);
    return `<w:p>${properties === "" ? "" : `<w:pPr>${properties}</w:pPr>`}${content}</w:p>`;
  }

  #inline(parent: ProseMirrorNode, place: Place): string {
    let out = "";
    let open: { readonly href: string; readonly content: string } | null = null;
    const close = () => {
      if (open !== null) out += this.#link(open.href, open.content);
      open = null;
    };
    parent.forEach((node) => {
      const marks = new Map(node.marks.map((mark) => [mark.type.name, mark]));
      const href = stringOf(marks.get("link")?.attrs["href"]);
      const isLink = isSafeDocLinkUrl(href);
      const isCode = marks.has("code");
      const look =
        (isLink ? linkLook : "") +
        (isCode ? '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/>' : "") +
        (marks.has("bold") || place.bold ? "<w:b/><w:bCs/>" : "") +
        (marks.has("italic") ? "<w:i/><w:iCs/>" : "") +
        (marks.has("strike") ? "<w:strike/>" : "") +
        (isCode ? '<w:sz w:val="19"/><w:shd w:val="clear" w:color="auto" w:fill="F1F1EF"/>' : "");
      const content = node.isText ? run(node.text ?? "", look) : "<w:r><w:br/></w:r>";
      if (!isLink) {
        close();
        out += content;
        return;
      }
      if (open !== null && open.href !== href) close();
      open = { href, content: (open?.content ?? "") + content };
    });
    close();
    return out;
  }

  #link(href: string, content: string): string {
    if (!isSafeDocLinkUrl(href)) return content;
    let id = this.#links.get(href);
    if (id === undefined) {
      id = `link${this.#links.size + 1}`;
      this.#links.set(href, id);
      this.#relationships.push(
        `<Relationship Id="${id}" Type="${relationshipTypes}/hyperlink" Target="${escapeSvgText(new URL(href).href)}" TargetMode="External"/>`,
      );
    }
    return `<w:hyperlink r:id="${id}">${content}</w:hyperlink>`;
  }

  #list(list: ProseMirrorNode, place: Place): string {
    const level = Math.min(place.depth, deepestList);
    let listId: number = lists.bullet;
    if (list.type.name === "orderedList") {
      const start: unknown = list.attrs["start"];
      const isNumber = typeof start === "number" && Number.isSafeInteger(start) && start >= 0;
      this.#numbered.push({ level, start: isNumber ? Math.min(start, 32_767) : 1 });
      listId = firstNumbered + this.#numbered.length - 1;
    }
    let out = "";
    list.forEach((item) => {
      const isTask = item.type.name === "taskItem";
      const isDone = item.attrs["checked"] === true;
      out += this.#blocks(item, {
        ...place,
        indent: place.indent + listIndent,
        depth: place.depth + 1,
        item: { listId: isTask ? (isDone ? lists.done : lists.todo) : listId, level },
      });
    });
    return out;
  }

  #image(node: ProseMirrorNode, place: Place): string {
    const align = normalizeDocImageAlignment(node.attrs["align"]);
    const at: Place = { ...place, item: null, align };
    const caption = stringOf(node.attrs["caption"]);
    const drawing = this.#drawing(node, place);
    return (
      (drawing === ""
        ? ""
        : this.#paragraph(caption === "" ? "" : "CaptionedPicture", at, drawing)) +
      (caption === "" ? "" : this.#paragraph("Caption", at, run(caption, "")))
    );
  }

  #drawing(node: ProseMirrorNode, place: Place): string {
    const imageId = stringOf(node.attrs["imageId"]);
    const bytes = this.#images.get(imageId);
    const kind = bytes === undefined ? null : docImageKindOf(bytes);
    const size = bytes === undefined ? null : imageSizeOf(bytes);
    if (bytes === undefined || kind === null || size === null) return "";
    let media = this.#media.get(imageId);
    if (media === undefined) {
      const name = `image${this.#media.size + 1}.${kind}`;
      media = { id: `picture${this.#media.size + 1}`, name };
      this.#media.set(imageId, media);
      this.#files.push([`word/media/${name}`, bytes]);
      this.#relationships.push(
        `<Relationship Id="${media.id}" Type="${relationshipTypes}/image" Target="media/${name}"/>`,
      );
    }
    const room = (textWidth - place.indent) * emuPerTwip;
    const percent: unknown = node.attrs["widthPercent"];
    const wanted =
      typeof percent === "number"
        ? (room * clampDocImageWidthPercent(percent)) / 100
        : size.width * emuPerPixel;
    // Room for a caption under a picture as high as the page.
    const highest = textHeight * emuPerTwip * 0.92;
    const width = Math.min(wanted, room, (highest * size.width) / size.height);
    const across = Math.max(1, Math.round(width));
    const down = Math.max(1, Math.round((width * size.height) / size.width));
    this.#drawings += 1;
    const id = this.#drawings;
    const words = escapeSvgText(stringOf(node.attrs["alt"]));
    return (
      `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${across}" cy="${down}"/>` +
      `<wp:docPr id="${id}" name="Picture ${id}" descr="${words}"/>` +
      '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic>' +
      `<pic:nvPicPr><pic:cNvPr id="${id}" name="${media.name}"/><pic:cNvPicPr/></pic:nvPicPr>` +
      `<pic:blipFill><a:blip r:embed="${media.id}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
      `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${across}" cy="${down}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>` +
      "</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>"
    );
  }

  #table(table: ProseMirrorNode, place: Place): string {
    const laidOut = layOut(table);
    if (laidOut === null) return this.#plainTable(table, place);
    const { rows, columns } = laidOut;
    const room = textWidth - place.indent;
    const widths = columnWidths(rows, columns, room);
    let out = "";
    rows.forEach((cells, index) => {
      const isHeading = index === 0 && cells.every(({ node }) => node?.type.name === "tableHeader");
      out += `<w:tr>${isHeading ? "<w:trPr><w:tblHeader/></w:trPr>" : ""}`;
      let column = 0;
      for (const { node, span, merge } of cells) {
        const width = widths.slice(column, column + span).reduce((sum, each) => sum + each, 0);
        column += span;
        const isHeader = node?.type.name === "tableHeader";
        out +=
          `<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/>` +
          (span > 1 ? `<w:gridSpan w:val="${span}"/>` : "") +
          (merge === "start"
            ? '<w:vMerge w:val="restart"/>'
            : merge === "goes-on"
              ? "<w:vMerge/>"
              : "") +
          (isHeader ? '<w:shd w:val="clear" w:color="auto" w:fill="F1F1EF"/>' : "") +
          "</w:tcPr>";
        const inCell: Place = {
          ...outside,
          inTable: true,
          bold: isHeader,
          align: normalizeDocTableAlignment(node?.attrs["align"]),
        };
        out += node === null || merge === "goes-on" ? "<w:p/>" : this.#blocks(node, inCell);
        out += "</w:tc>";
      }
      out += "</w:tr>";
    });
    const indent = place.indent > 0 ? `<w:tblInd w:w="${place.indent}" w:type="dxa"/>` : "";
    return (
      `<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="${room}" w:type="dxa"/>${indent}<w:tblLayout w:type="fixed"/></w:tblPr>` +
      `<w:tblGrid>${widths.map((width) => `<w:gridCol w:w="${width}"/>`).join("")}</w:tblGrid>${out}</w:tbl>` +
      // Two tables with nothing between them would be one.
      '<w:p><w:pPr><w:spacing w:after="60" w:line="120" w:lineRule="exact"/></w:pPr></w:p>'
    );
  }

  /** A table Word could not open: a line for each row, tabs between its cells. */
  #plainTable(table: ProseMirrorNode, place: Place): string {
    let out = "";
    table.forEach((row) => {
      const cells: Array<string> = [];
      row.forEach((cell) => {
        cells.push(cell.textBetween(0, cell.content.size, " ", " "));
      });
      out += this.#paragraph("", place, run(cells.join("\t"), ""));
    });
    return out;
  }

  #numbering(): string {
    const signs: ReadonlyArray<readonly [id: number, level: (at: number) => string]> = [
      [lists.bullet, (at) => listLevel(at, "bullet", ["•", "◦", "▪"][at % 3]!, "Arial")],
      [lists.todo, (at) => listLevel(at, "bullet", "☐", "MS Gothic")],
      [lists.done, (at) => listLevel(at, "bullet", "☒", "MS Gothic")],
      ...this.#numbered.map(
        ({ level, start }, index) =>
          [
            firstNumbered + index,
            (at: number) => listLevel(at, "decimal", `%${at + 1}.`, "", at === level ? start : 1),
          ] as const,
      ),
    ];
    const levels = Array.from({ length: deepestList + 1 }, (_, at) => at);
    const kinds = signs.map(
      ([id, level]) =>
        `<w:abstractNum w:abstractNumId="${id}"><w:multiLevelType w:val="hybridMultilevel"/>${levels.map(level).join("")}</w:abstractNum>`,
    );
    const uses = signs.map(
      ([id]) => `<w:num w:numId="${id}"><w:abstractNumId w:val="${id}"/></w:num>`,
    );
    return `<w:numbering ${namespaces}>${kinds.join("")}${uses.join("")}</w:numbering>`;
  }
}

const linkLook = '<w:rStyle w:val="Hyperlink"/>';

/** `text` as one run that looks like `look`, its lines and tabs as Word writes them. */
const run = (text: string, look: string): string =>
  text === ""
    ? ""
    : `<w:r>${look === "" ? "" : `<w:rPr>${look}</w:rPr>`}${text
        .split(/(\r\n?|\n|\t)/)
        .map((part) =>
          part === ""
            ? ""
            : part === "\t"
              ? "<w:tab/>"
              : /^[\r\n]/.test(part)
                ? "<w:br/>"
                : `<w:t xml:space="preserve">${escapeSvgText(part)}</w:t>`,
        )
        .join("")}</w:r>`;

interface LaidOutCell {
  /** `null` where the table has no cell. */
  readonly node: ProseMirrorNode | null;
  readonly span: number;
  /** How the cell is part of one over several rows. */
  readonly merge: "start" | "goes-on" | null;
}

/**
 * A table's rows with a cell in every column: Word wants the places a tall
 * cell covers written out, and as many columns in each row. `null` for a
 * table Word cannot open, found out before anything is made to fill it up.
 */
const layOut = (table: ProseMirrorNode) => {
  /** By their first column, the cells above that go on in the next row. */
  let above = new Map<number, { readonly cell: LaidOutCell; readonly left: number }>();
  const rows: Array<Array<LaidOutCell>> = [];
  const widths: Array<number> = [];
  let columns = 1;
  let cellCount = 0;
  for (let rowIndex = 0; rowIndex < table.childCount; rowIndex += 1) {
    const row = table.child(rowIndex);
    const cells: Array<LaidOutCell> = [];
    const below: typeof above = new Map();
    let column = 0;
    const goOn = () => {
      let covering = above.get(column);
      while (covering !== undefined) {
        const cell = { ...covering.cell, merge: "goes-on" as const };
        cells.push(cell);
        if (covering.left > 1) below.set(column, { cell, left: covering.left - 1 });
        above.delete(column);
        column += cell.span;
        covering = above.get(column);
      }
    };
    for (let index = 0; index < row.childCount; index += 1) {
      const node = row.child(index);
      goOn();
      let span = 1;
      // Never over a cell that goes on from above.
      while (span < spanOf(node.attrs["colspan"]) && !above.has(column + span)) span += 1;
      const tall = Math.min(spanOf(node.attrs["rowspan"]), table.childCount - rowIndex);
      const cell: LaidOutCell = { node, span, merge: tall > 1 ? "start" : null };
      cells.push(cell);
      if (tall > 1) below.set(column, { cell, left: tall - 1 });
      column += span;
      if (column > mostColumns) return null;
    }
    goOn();
    // What is still covered further on, past columns this row does not have.
    for (const at of [...above.keys()].toSorted((a, b) => a - b)) {
      if (column < at) cells.push({ node: null, span: at - column, merge: null });
      column = Math.max(column, at);
      goOn();
    }
    cellCount += cells.length;
    if (column > mostColumns || cellCount > mostCells) return null;
    above = below;
    rows.push(cells);
    widths.push(column);
    columns = Math.max(columns, column);
  }
  rows.forEach((cells, index) => {
    const missing = columns - widths[index]!;
    if (missing > 0) cells.push({ node: null, span: missing, merge: null });
  });
  return { rows, columns };
};

/** Each column's part of `room`: as the person set them, the others an equal share. */
const columnWidths = (
  rows: ReadonlyArray<ReadonlyArray<LaidOutCell>>,
  columns: number,
  room: number,
): ReadonlyArray<number> => {
  const set = Array.from({ length: columns }, () => 0);
  for (const cells of rows) {
    let column = 0;
    for (const { node, span } of cells) {
      const own: unknown = node?.attrs["colwidth"];
      if (Array.isArray(own)) {
        for (let part = 0; part < span; part += 1) {
          const width: unknown = own[part];
          if (typeof width === "number" && width > 0) set[column + part] ||= width;
        }
      }
      column += span;
    }
  }
  const known = set.filter((width) => width > 0);
  const usual =
    known.length === 0 ? 1 : known.reduce((sum, width) => sum + width, 0) / known.length;
  const wanted = set.map((width) => width || usual);
  const total = wanted.reduce((sum, width) => sum + width, 0);
  return wanted.map((width) => Math.max(1, Math.floor((width / total) * room)));
};

const xmlPart = (text: string) => new TextEncoder().encode(xmlHeader + text);

const listLevel = (at: number, format: string, sign: string, font: string, start = 1) =>
  `<w:lvl w:ilvl="${at}"><w:start w:val="${start}"/><w:numFmt w:val="${format}"/><w:lvlText w:val="${sign}"/><w:lvlJc w:val="left"/>` +
  `<w:pPr><w:ind w:left="${listIndent * (at + 1)}" w:hanging="${listIndent - 85}"/></w:pPr>` +
  `${font === "" ? "" : `<w:rPr><w:rFonts w:ascii="${font}" w:eastAsia="${font}" w:hAnsi="${font}" w:hint="eastAsia"/></w:rPr>`}</w:lvl>`;

const contentTypes =
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  ["png", "jpeg", "gif", "webp"]
    .map((kind) => `<Default Extension="${kind}" ContentType="image/${kind}"/>`)
    .join("") +
  [
    ["document", "document.main"],
    ["styles", "styles"],
    ["numbering", "numbering"],
    ["settings", "settings"],
  ]
    .map(
      ([name, type]) =>
        `<Override PartName="/word/${name}.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${type}+xml"/>`,
    )
    .join("") +
  '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>';

const packageRelationships =
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  `<Relationship Id="document" Type="${relationshipTypes}/officeDocument" Target="word/document.xml"/>` +
  '<Relationship Id="core" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>';

/** Without the mode, Word opens the file as one from an old version. */
const settings = `<w:settings ${namespaces}><w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat></w:settings>`;

const paragraphStyle = (id: string, name: string, paragraph: string, text: string) =>
  `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/><w:basedOn w:val="Normal"/><w:next w:val="${id === "Code" ? "Code" : "Normal"}"/><w:qFormat/><w:pPr>${paragraph}</w:pPr><w:rPr>${text}</w:rPr></w:style>`;

const headingStyle = (level: number, size: number, before: number) =>
  paragraphStyle(
    `Heading${level}`,
    `heading ${level}`,
    `<w:keepNext/><w:spacing w:before="${before}" w:after="80"/><w:outlineLvl w:val="${level - 1}"/>`,
    `<w:b/><w:bCs/><w:sz w:val="${size}"/><w:szCs w:val="${size}"/>`,
  );

const styles =
  `<w:styles ${namespaces}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr></w:rPrDefault>` +
  '<w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>' +
  '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>' +
  paragraphStyle(
    "Title",
    "Title",
    '<w:spacing w:after="240" w:line="240" w:lineRule="auto"/>',
    '<w:b/><w:bCs/><w:sz w:val="48"/><w:szCs w:val="48"/>',
  ) +
  headingStyle(1, 34, 360) +
  headingStyle(2, 28, 300) +
  headingStyle(3, 24, 240) +
  paragraphStyle("Quote", "Quote", "", '<w:color w:val="595959"/>') +
  paragraphStyle(
    "Code",
    "Code",
    '<w:shd w:val="clear" w:color="auto" w:fill="F1F1EF"/><w:spacing w:line="252" w:lineRule="auto"/>',
    '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/><w:sz w:val="18"/><w:szCs w:val="18"/>',
  ) +
  // On the page its caption is on.
  paragraphStyle("CaptionedPicture", "Captioned Picture", "<w:keepNext/>", "") +
  paragraphStyle(
    "Caption",
    "caption",
    "",
    '<w:color w:val="595959"/><w:sz w:val="19"/><w:szCs w:val="19"/>',
  ) +
  '<w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:rPr><w:color w:val="0563C1"/><w:u w:val="single"/></w:rPr></w:style>' +
  '<w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:name w:val="Normal Table"/><w:tblPr><w:tblCellMar><w:left w:w="108" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>' +
  `<w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/><w:basedOn w:val="TableNormal"/><w:tblPr><w:tblBorders>${[
    "top",
    "left",
    "bottom",
    "right",
    "insideH",
    "insideV",
  ]
    .map((side) => `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="BFBFBC"/>`)
    .join("")}</w:tblBorders></w:tblPr></w:style></w:styles>`;

/** `doc` as a `.docx`, under `title`; a picture that is not in `images` leaves only its caption. */
export const writeDocx = (
  doc: ProseMirrorNode,
  title: string,
  images: DocFileImages,
): Promise<Uint8Array> => new DocxWriter(images).write(doc, title);
