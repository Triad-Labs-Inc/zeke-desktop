import type { Mark, Node as ProseMirrorNode, Schema } from "@tiptap/pm/model";
import { buildDocSchema, docTableMaxSpan, isSafeDocLinkUrl } from "@zeke/doc-format";
import { maxMarkdownFileChars } from "@zeke/doc-format/markdown";
import {
  clampDocImageWidthPercent,
  docImageAltMaxLength,
  docImageCaptionMaxLength,
  docImageProblem,
} from "@zeke/shared/docImageRules";
import { normalizeDocTitle } from "@zeke/shared/docRules";
import { imageSizeOf } from "@zeke/shared/imageSizes";
import { openSafeZip, type SafeZipArchive } from "../../office/ooxmlZip.ts";
import {
  parseSafeXml,
  resolveOoxmlTarget,
  xmlChild,
  xmlChildren,
  xmlCollectText,
  xmlNamespacedAttr,
  type XmlNode,
} from "../../office/safeXml.ts";

/**
 * A Word file (`.docx`) as a doc: the way back from `docDocx.ts`, which
 * writes one, so a doc written there reads here as it was. What a doc has
 * no place for is left out and counted ({@link DocxLeftOut}); a tracked
 * change is read as if it was accepted.
 *
 * The file is a stranger's: it is opened under limits, its XML is refused
 * with any entity of its own, nothing it names outside itself is ever
 * fetched, and its macros are never read.
 */

/** What a Word file holds that its doc does not, in pieces of each. */
export interface DocxLeftOut {
  pictures: number;
  drawings: number;
  textBoxes: number;
  equations: number;
  comments: number;
  notes: number;
  headersAndFooters: number;
  macros: boolean;
  contents: boolean;
  /** Not left out: read as accepted. */
  trackedChanges: number;
  /** Other files put inside it, which Word shows as its own text. */
  filesInside: number;
  hiddenText: boolean;
  /** Signs of a symbol font with no letter of their own. */
  symbols: number;
  /** Not left out: superscripts and subscripts read as ordinary text. */
  raised: number;
}

export interface ReadDocx {
  /** Of the paragraph in Word's own Title style the file opens with; `null` without one. */
  readonly title: string | null;
  /** Its images named by their id in `pictures`. */
  readonly doc: ProseMirrorNode;
  readonly pictures: ReadonlyMap<string, Uint8Array>;
  readonly leftOut: Readonly<DocxLeftOut>;
}

/** Why a file is no Word file this app reads. */
export class DocxNotRead extends Error {
  readonly reason: "not-word" | "too-long" | "only-inside";
  constructor(reason: DocxNotRead["reason"]) {
    super(reason);
    this.name = "DocxNotRead";
    this.reason = reason;
  }
}

/** The largest Word file read. */
export const docxMaxBytes = 50 * 1024 * 1024;

const zipLimits = {
  maxArchiveBytes: docxMaxBytes,
  maxEntryCount: 4_096,
  maxEntryUncompressedBytes: 32 * 1024 * 1024,
  maxTotalUncompressedBytes: 128 * 1024 * 1024,
};
const maxXmlBytes = 24 * 1024 * 1024;
/** Word nests drawings and equations deeper than a workbook nests anything. */
const xmlLimits = { maxDepth: 200, maxNodes: 600_000 };
const maxPictures = 200;
/** A table with more is shown as lines, as a Markdown file's is. */
const maxTableCells = 5_000;

const twipsPerPixel = 15;
const emuPerPixel = 9_525;
const emuPerTwip = 635;
/**
 * The file's own numbers never say how much work it is: the furthest indent
 * is Word's own limit, and what lies in what goes only so deep.
 */
const furthestIndent = 31_680;
const largestNumber = 2_147_483_647;
const deepestQuote = 20;
/** Word follows about half as many. */
const longestStyleChain = 20;
const deepestField = 20;
const longestFieldCode = 5_000;
/** The indents and marks `docDocx.ts` writes. */
const own = { list: 425, quote: 360, quoteColor: "D9D9D6", headerFill: "F1F1EF" } as const;

const codeStyles = /^(?:code|html preformatted|source code|code block|preformatted text)$/i;
const codeCharacterStyles = /^(?:html code|verbatim char|source code|code char|inline code|code)$/i;
const codeFonts =
  /^(?:consolas|menlo|monaco|sf mono|source code pro|fira code|fira mono|cascadia (?:code|mono)|jetbrains mono|roboto mono)$/i;

/** Box signs a list may use: in any font, and Wingdings' own. */
const boxes = { "\u2610": false, "\u2611": true, "\u2612": true } as const;
const wingdingsBoxes = {
  "\uF06F": false,
  "\uF0A8": false,
  "\uF052": true,
  "\uF0FE": true,
} as const;

const checkedOf = (signs: Readonly<Record<string, boolean>>, sign: string): boolean | null =>
  Object.hasOwn(signs, sign) ? signs[sign]! : null;

const valOf = (node: XmlNode | undefined) =>
  node === undefined ? undefined : xmlNamespacedAttr(node, "val");
const numberOf = (raw: string | undefined): number | null => {
  const value = raw === undefined ? Number.NaN : Number(raw);
  return Number.isFinite(value)
    ? Math.round(Math.max(-largestNumber, Math.min(value, largestNumber)))
    : null;
};
const asIndent = (value: number | null): number | null =>
  value === null ? null : Math.max(0, Math.min(value, furthestIndent));
/** An on-off property: on by being there, unless it says otherwise; `null` when it is not. */
const switchOf = (properties: XmlNode | undefined, name: string): boolean | null => {
  const node = properties === undefined ? undefined : xmlChild(properties, name);
  if (node === undefined) return null;
  const value = valOf(node);
  return value !== "0" && value !== "false" && value !== "off";
};
const child = (node: XmlNode | undefined, name: string) =>
  node === undefined ? undefined : xmlChild(node, name);

const hasDescendant = (node: XmlNode, matches: (each: XmlNode) => boolean): boolean =>
  node.children.some((each) => matches(each) || hasDescendant(each, matches));

interface Style {
  readonly name: string;
  readonly basedOn: string | undefined;
  readonly paragraph: XmlNode | undefined;
  readonly run: XmlNode | undefined;
}

interface ListLevel {
  /** `null` for a level with no sign: its text is no list. */
  readonly kind: "bullet" | "number" | "todo" | "done" | null;
  readonly start: number;
  readonly left: number;
}

/** The sign before a paragraph. */
interface ItemSign {
  readonly listId: string;
  readonly level: number;
  readonly kind: NonNullable<ListLevel["kind"]>;
  /** The number of its list's first item. */
  readonly start: number;
  /** Where its text starts, in twips. */
  readonly left: number;
}

/** Blocks still being put together: a quote or a list goes on over many paragraphs. */
interface OpenBlocks {
  readonly blocks: Array<Block>;
}
interface OpenQuote extends OpenBlocks {
  readonly kind: "quote";
}
interface OpenItem extends OpenBlocks {
  readonly checked: boolean;
}
interface OpenList {
  readonly kind: "list";
  readonly type: "bulletList" | "orderedList" | "taskList";
  readonly listId: string;
  readonly level: number;
  /** Where its items' text starts, in twips. */
  readonly left: number;
  readonly start: number;
  readonly items: Array<OpenItem>;
}
interface OpenImage {
  readonly kind: "image";
  readonly attrs: Record<string, unknown>;
}
/** Code, which Word has one paragraph of for each line. */
interface OpenCode {
  readonly kind: "code";
  readonly lines: Array<string>;
}
type Block = ProseMirrorNode | OpenQuote | OpenList | OpenImage | OpenCode;

/** What a paragraph's runs hold, beside its text. */
interface Inline {
  nodes: Array<ProseMirrorNode>;
  readonly images: Array<OpenImage>;
  /** Whether a page ends before its text, and after it. */
  breakBefore: boolean;
  breakAfter: boolean;
  hasRule: boolean;
  /** Whether a box to tick stands in it, and whether that is ticked. */
  box: boolean | null;
}

/** How a run is read, from what it lies in. */
interface RunPlace {
  readonly href: string | null;
  /** The paragraph's own style. */
  readonly style: string | undefined;
  /** Whether the text goes without that style's looks, such as a heading's bold. */
  readonly plain: boolean;
}

/** A field Word works out, such as a link: its code, then what it shows. */
interface Field {
  code: string;
  shows: boolean;
  /** Where it goes, once its code is over; `null` for one that is no link. */
  href: string | null;
}

class DocxReader {
  readonly #zip: SafeZipArchive;
  readonly #main: string;
  readonly #schema: Schema = buildDocSchema();
  readonly #pictures = new Map<string, Uint8Array>();
  /** Each picture part once: its id, or `null` for one a doc cannot show. */
  readonly #parts = new Map<string, string | null>();
  readonly #leftOut: DocxLeftOut = {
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
  readonly #chains = new Map<string, ReadonlyArray<Style>>();
  #styles = new Map<string, Style>();
  #defaultStyle: string | undefined;
  #numbering = new Map<string, ReadonlyArray<ListLevel>>();
  #relationships = new Map<string, { readonly target: string; readonly external: boolean }>();
  /** The next number of each list, by its id and level: it goes on after a paragraph between. */
  readonly #counters = new Map<string, number>();
  readonly #root: OpenBlocks = { blocks: [] };
  /** The quotes and lists the next paragraph may go on in, outermost first. */
  #open: Array<OpenQuote | OpenList> = [];
  #fields: Array<Field> = [];
  /** The paragraph in the Title style, read to see whether it is one: it is never read twice. */
  #titleRead: { readonly node: XmlNode; readonly inline: Inline } | null = null;
  /** Fields begun past {@link deepestField}, for their ends to be told apart. */
  #fieldsPast = 0;
  #characters = 0;
  #textWidth = 9_026;
  /** Whether `docDocx.ts` wrote the file, whose indents then say exactly what each block is in. */
  #isOurs = false;

  constructor(zip: SafeZipArchive, main: string) {
    this.#zip = zip;
    this.#main = main;
  }

  async read(): Promise<ReadDocx> {
    const document = await this.#part(this.#main);
    const body = document.local === "document" ? xmlChild(document, "body") : undefined;
    if (body === undefined) throw new DocxNotRead("not-word");
    await this.#readParts();
    this.#readPage(body);
    await this.#loadPictures(document);
    await this.#countBeside(document);
    const { title, content } = this.#splitTitle(body.children);
    this.#blocks(content);
    const blocks = this.#nodesOf(this.#root.blocks);
    if (
      this.#leftOut.filesInside > 0 &&
      title === null &&
      blocks.every((block) => block.textContent.trim() === "" && block.type.name !== "docImage")
    ) {
      throw new DocxNotRead("only-inside");
    }
    const doc = this.#schema.node(
      "doc",
      null,
      blocks.length === 0 ? [this.#schema.node("paragraph")] : blocks,
    );
    doc.check();
    return { title, doc, pictures: this.#picturesIn(doc), leftOut: this.#leftOut };
  }

  // The file's parts.

  async #part(name: string): Promise<XmlNode> {
    return parseSafeXml(await this.#zip.readEntryText(name, maxXmlBytes), xmlLimits);
  }

  async #partIfThere(name: string | undefined): Promise<XmlNode | undefined> {
    return name !== undefined && this.#zip.entries.has(name) ? this.#part(name) : undefined;
  }

  async #readParts() {
    const folder = this.#main.slice(0, this.#main.lastIndexOf("/") + 1);
    const file = this.#main.slice(folder.length);
    const relationships = await this.#partIfThere(`${folder}_rels/${file}.rels`);
    const partOf = new Map<string, string>();
    for (const node of relationships?.children ?? []) {
      const { Id: id, Target: target, Type: type = "", TargetMode: mode } = node.attrs;
      if (id === undefined || target === undefined) continue;
      const external = mode === "External";
      const path = external ? target : resolveOoxmlTarget(this.#main, target);
      if (path === null) continue;
      this.#relationships.set(id, { target: path, external });
      if (!external) partOf.set(type.slice(type.lastIndexOf("/") + 1), path);
    }
    const styles = await this.#partIfThere(partOf.get("styles") ?? `${folder}styles.xml`);
    for (const node of styles === undefined ? [] : xmlChildren(styles, "style")) {
      const id = xmlNamespacedAttr(node, "styleId");
      if (id === undefined) continue;
      this.#styles.set(id, {
        name: valOf(xmlChild(node, "name")) ?? id,
        basedOn: valOf(xmlChild(node, "basedOn")),
        paragraph: xmlChild(node, "pPr"),
        run: xmlChild(node, "rPr"),
      });
      const isDefault = xmlNamespacedAttr(node, "default");
      if (
        xmlNamespacedAttr(node, "type") === "paragraph" &&
        (isDefault === "1" || isDefault === "true")
      ) {
        this.#defaultStyle = id;
      }
    }
    this.#isOurs = this.#styles.has("CaptionedPicture") && this.#styles.has("Code");
    const numbering = await this.#partIfThere(partOf.get("numbering") ?? `${folder}numbering.xml`);
    if (numbering !== undefined) this.#readNumbering(numbering);
    this.#leftOut.macros = [...this.#zip.entries.keys()].some((name) =>
      /(?:^|\/)vbaProject\.bin$/i.test(name),
    );
  }

  #readNumbering(numbering: XmlNode) {
    const levelsOf = (nodes: ReadonlyArray<XmlNode>) => {
      const levels: Array<ListLevel> = [];
      for (const node of nodes) {
        const at = numberOf(xmlNamespacedAttr(node, "ilvl"));
        if (at !== null && at >= 0 && at <= 8) levels[at] = levelOf(node);
      }
      return levels;
    };
    const kinds = new Map<string, ReadonlyArray<ListLevel>>();
    for (const node of xmlChildren(numbering, "abstractNum")) {
      const id = xmlNamespacedAttr(node, "abstractNumId");
      if (id !== undefined) kinds.set(id, levelsOf(xmlChildren(node, "lvl")));
    }
    for (const node of xmlChildren(numbering, "num")) {
      const id = xmlNamespacedAttr(node, "numId");
      if (id === undefined) continue;
      const levels = [...(kinds.get(valOf(xmlChild(node, "abstractNumId")) ?? "") ?? [])];
      for (const override of xmlChildren(node, "lvlOverride")) {
        const at = numberOf(xmlNamespacedAttr(override, "ilvl"));
        if (at === null || at < 0 || at > 8) continue;
        const level = xmlChild(override, "lvl");
        const start = numberOf(valOf(xmlChild(override, "startOverride")));
        const base = level === undefined ? levels[at] : levelOf(level);
        if (base !== undefined) levels[at] = start === null ? base : { ...base, start };
      }
      this.#numbering.set(id, levels);
    }
  }

  /** How wide the page's text is, which a picture's width is a part of. */
  #readPage(body: XmlNode) {
    const section = xmlChildren(body, "sectPr").at(-1);
    const size = child(section, "pgSz");
    const margins = child(section, "pgMar");
    if (size === undefined || margins === undefined) return;
    const [across, left, right] = [
      attrOf(size, "w"),
      attrOf(margins, "left"),
      attrOf(margins, "right"),
    ].map((value) => numberOf(value) ?? 0);
    const width = across! - left! - right!;
    if (width > 1_000) this.#textWidth = width;
  }

  /** Reads every picture the text shows, before the text: a part is read once however often it shows. */
  async #loadPictures(document: XmlNode) {
    const paths = new Set<string>();
    const visit = (node: XmlNode) => {
      const path = this.#picturePath(node);
      if (path !== null) paths.add(path);
      for (const each of node.children) visit(each);
    };
    visit(document);
    for (const path of paths) {
      if (!this.#zip.entries.has(path) || this.#pictures.size >= maxPictures) {
        this.#parts.set(path, null);
        continue;
      }
      const bytes = await this.#zip.readEntryBytes(path);
      if (docImageProblem(bytes) !== null) {
        this.#parts.set(path, null);
        continue;
      }
      const id = `picture-${this.#pictures.size + 1}`;
      this.#pictures.set(id, bytes);
      this.#parts.set(path, id);
    }
  }

  /** The pictures `doc` shows, and never one that was deleted or hidden: these leave the computer. */
  #picturesIn(doc: ProseMirrorNode): ReadonlyMap<string, Uint8Array> {
    const shown = new Set<unknown>();
    doc.descendants((node) => {
      if (node.type.name === "docImage") shown.add(node.attrs["imageId"]);
    });
    return new Map([...this.#pictures].filter(([id]) => shown.has(id)));
  }

  /** The part a picture element shows; `null` for any other element, and one that is not in the file. */
  #picturePath(node: XmlNode): string | null {
    const id =
      node.local === "blip"
        ? xmlNamespacedAttr(node, "embed")
        : node.local === "imagedata"
          ? xmlNamespacedAttr(node, "id")
          : undefined;
    const relationship = id === undefined ? undefined : this.#relationships.get(id);
    return relationship === undefined || relationship.external ? null : relationship.target;
  }

  /** Counts the headers and footers with words in them. */
  async #countBeside(document: XmlNode) {
    const paths = new Set<string>();
    const visit = (node: XmlNode) => {
      if (node.local === "headerReference" || node.local === "footerReference") {
        const path = this.#relationships.get(xmlNamespacedAttr(node, "id") ?? "")?.target;
        if (path !== undefined) paths.add(path);
      }
      for (const each of node.children) visit(each);
    };
    visit(document);
    for (const path of paths) {
      const part = await this.#partIfThere(path);
      if (part !== undefined && xmlCollectText(part).trim() !== "") {
        this.#leftOut.headersAndFooters += 1;
      }
    }
  }

  // Styles.

  /** The first of `read` over a style and those it is based on that is not `null`. */
  #fromStyle<Value>(id: string | undefined, read: (style: Style) => Value | null): Value | null {
    if (id === undefined) return null;
    for (const style of this.#chainOf(id)) {
      const value = read(style);
      if (value !== null) return value;
    }
    return null;
  }

  /** A style and those it is based on, nearest first. */
  #chainOf(id: string): ReadonlyArray<Style> {
    const known = this.#chains.get(id);
    if (known !== undefined) return known;
    const chain = new Set<Style>();
    for (
      let style = this.#styles.get(id);
      style !== undefined && !chain.has(style) && chain.size < longestStyleChain;
      style = style.basedOn === undefined ? undefined : this.#styles.get(style.basedOn)
    ) {
      chain.add(style);
    }
    const found = [...chain];
    this.#chains.set(id, found);
    return found;
  }

  #styleOf(paragraph: XmlNode): string | undefined {
    return valOf(child(xmlChild(paragraph, "pPr"), "pStyle")) ?? this.#defaultStyle;
  }

  #hasStyle(id: string | undefined, name: RegExp): boolean {
    return this.#fromStyle(id, (style) => (name.test(style.name) ? true : null)) === true;
  }

  /** A heading's level as a doc has it, or `null` for any other paragraph. */
  #headingLevel(paragraph: XmlNode, style: string | undefined): number | null {
    const level =
      outlineOf(xmlChild(paragraph, "pPr")) ??
      this.#fromStyle(style, (each) => {
        const named = /^heading (\d)$/i.exec(each.name);
        if (named !== null) return Number(named[1]);
        return /^title$/i.test(each.name) ? 1 : outlineOf(each.paragraph);
      });
    // An outline level of 9 is body text.
    return level === null || level < 1 || level > 9 ? null : Math.min(level, 3);
  }

  #signOf(paragraph: XmlNode, style: string | undefined): ItemSign | null {
    const properties = xmlChild(paragraph, "pPr");
    const direct = child(properties, "numPr");
    const styled = this.#fromStyle(style, (each) => child(each.paragraph, "numPr") ?? null);
    const read = (name: string) =>
      valOf(child(direct, name)) ?? valOf(child(styled ?? undefined, name));
    const listId = read("numId");
    if (listId === undefined || listId === "0") return null;
    // "List Bullet 2" is a list of its own at its first level, only drawn further in.
    const named = this.#fromStyle(style, (each) => {
      const match = /^list (?:bullet|number) (\d)$/i.exec(each.name);
      return match === null ? null : Number(match[1]) - 1;
    });
    const level = Math.min(8, Math.max(0, numberOf(read("ilvl")) ?? 0));
    const found = this.#numbering.get(listId)?.[level];
    if (found === undefined || found.kind === null) return null;
    return {
      listId,
      level: Math.max(level, named ?? 0),
      kind: found.kind,
      start: Math.max(0, found.start),
      left: this.#indentOf(paragraph, style) || found.left,
    };
  }

  #indentOf(paragraph: XmlNode, style: string | undefined): number {
    return (
      leftOf(xmlChild(paragraph, "pPr")) ??
      this.#fromStyle(style, (each) => leftOf(each.paragraph)) ??
      0
    );
  }

  // Blocks.

  #splitTitle(children: ReadonlyArray<XmlNode>) {
    const at = children.findIndex((node) => node.local === "p" || node.local === "tbl");
    const first = children[at];
    const style = first === undefined ? undefined : this.#styleOf(first);
    if (
      first?.local !== "p" ||
      style === undefined ||
      !/^title$/i.test(this.#styles.get(style)?.name ?? "")
    ) {
      return { title: null, content: children };
    }
    const inline = this.#inline(first, { href: null, style, plain: true });
    this.#titleRead = { node: first, inline };
    const title = inline.nodes
      .map((node) => (node.isText ? (node.text ?? "") : " "))
      .join("")
      .replace(/\s+/g, " ")
      .trim();
    // One too long for a doc stays in its text, as a heading.
    if (title === "" || normalizeDocTitle(title) === null) {
      return { title: null, content: children };
    }
    this.#pushImages(this.#root, inline.images, xmlChild(first, "pPr"));
    return { title, content: children.toSpliced(at, 1) };
  }

  #blocks(children: ReadonlyArray<XmlNode>) {
    for (const node of children) {
      switch (node.local) {
        case "p":
          this.#paragraph(node);
          break;
        case "tbl":
          this.#table(node);
          break;
        case "sdt": {
          const properties = xmlChild(node, "sdtPr");
          const gallery = valOf(child(child(properties, "docPartObj"), "docPartGallery"));
          if (gallery === "Table of Contents") {
            this.#leftOut.contents = true;
            break;
          }
          this.#blocks(xmlChild(node, "sdtContent")?.children ?? []);
          break;
        }
        case "ins":
        case "moveTo":
          this.#leftOut.trackedChanges += 1;
          this.#blocks(node.children);
          break;
        case "customXml":
        case "smartTag":
          this.#blocks(node.children);
          break;
        case "AlternateContent":
          this.#blocks(chosenOf(node));
          break;
        case "oMathPara":
        case "oMath":
          this.#leftOut.equations += 1;
          break;
        case "altChunk":
          this.#leftOut.filesInside += 1;
          break;
        case "del":
        case "moveFrom":
          this.#deleted(node);
          break;
        default:
      }
    }
  }

  #paragraph(node: XmlNode) {
    const style = this.#styleOf(node);
    if (this.#hasStyle(style, /^(?:toc \d|toc heading)$/i)) {
      this.#leftOut.contents = true;
      return;
    }
    const properties = xmlChild(node, "pPr");
    this.#countParagraphChanges(properties);
    const isCode = this.#hasStyle(style, codeStyles);
    const level = this.#headingLevel(node, style);
    const inline =
      node === this.#titleRead?.node
        ? this.#titleRead.inline
        : this.#inline(node, { href: null, style, plain: isCode || level !== null });
    if (this.#isOurs && inline.nodes.length === 0 && isTableGap(properties)) return;
    const sign = level === null && !isCode ? this.#signOf(node, style) : null;
    const indent = this.#indentOf(node, style);
    const isQuote = this.#isQuote(properties, style);
    const target =
      sign === null
        ? this.#placeAt(indent, isQuote)
        : this.#itemAt(sign, isQuote ? this.#quotesAt(indent, sign.level + 1) : 0);
    const into =
      inline.box === null || sign !== null ? target : this.#boxItemAt(target, inline.box);
    const isRule =
      inline.nodes.length === 0 &&
      inline.images.length === 0 &&
      (inline.hasRule || child(child(properties, "pBdr"), "bottom") !== undefined);
    if (isRule) {
      into.blocks.push(this.#schema.node("horizontalRule"));
      return;
    }
    // A doc has no pages: where one ends, a line parts the text.
    if (inline.breakBefore && into.blocks.length > 0) {
      into.blocks.push(this.#schema.node("horizontalRule"));
    }
    const isImageOnly = inline.nodes.length === 0 && inline.images.length > 0;
    if (isCode && !isImageOnly) {
      this.#code(into, inline.nodes);
    } else if (!isImageOnly || sign !== null || into !== target) {
      const pictured = into.blocks.at(-1);
      const words = textOf(inline.nodes);
      if (
        this.#hasStyle(style, /^caption$/i) &&
        inline.images.length === 0 &&
        isOpenImage(pictured) &&
        pictured.attrs["caption"] === "" &&
        words !== "" &&
        words.length <= docImageCaptionMaxLength
      ) {
        pictured.attrs["caption"] = words;
      } else if (inline.nodes.length > 0 || !inline.breakBefore) {
        into.blocks.push(
          level === null
            ? this.#schema.node("paragraph", null, inline.nodes)
            : this.#schema.node("heading", { level }, inline.nodes),
        );
      }
    }
    this.#pushImages(into, inline.images, properties);
    if (inline.breakAfter) into.blocks.push(this.#schema.node("horizontalRule"));
  }

  #pushImages(into: OpenBlocks, images: ReadonlyArray<OpenImage>, properties: XmlNode | undefined) {
    for (const image of images) {
      image.attrs["align"] = alignOf(properties) ?? "left";
      into.blocks.push(image);
    }
  }

  #countParagraphChanges(properties: XmlNode | undefined) {
    const run = child(properties, "rPr");
    if (child(run, "ins") !== undefined || child(run, "del") !== undefined) {
      this.#leftOut.trackedChanges += 1;
    }
  }

  /** One block of code for each paragraph this app wrote; Word's own has one paragraph for each line. */
  #code(into: OpenBlocks, inline: ReadonlyArray<ProseMirrorNode>) {
    const line = inline.map((node) => (node.isText ? (node.text ?? "") : "\n")).join("");
    const last = into.blocks.at(-1);
    if (!this.#isOurs && last !== undefined && "kind" in last && last.kind === "code") {
      last.lines.push(line);
    } else {
      into.blocks.push({ kind: "code", lines: [line] });
    }
  }

  #isQuote(properties: XmlNode | undefined, style: string | undefined): boolean {
    if (this.#isOurs) {
      const line = child(child(properties, "pBdr"), "left");
      return line !== undefined && xmlNamespacedAttr(line, "color") === own.quoteColor;
    }
    return this.#hasStyle(style, /^(?:quote|intense quote|block text)$/i);
  }

  /**
   * How many quotes a quoted paragraph is in, inside `lists` lists: our own
   * indents add up to one answer, and any other file's quotes are one deep.
   */
  #quotesAt(indent: number, lists: number): number {
    const left = indent - lists * own.list;
    return this.#isOurs && left > 0 && left % own.quote === 0
      ? Math.min(left / own.quote, deepestQuote)
      : 1;
  }

  /** The place of a paragraph with no sign: in the quotes and the list items its indent is still inside. */
  #placeAt(indent: number, isQuote: boolean): OpenBlocks {
    let lists = 0;
    let quotes = isQuote ? 1 : 0;
    if (this.#isOurs) {
      for (let count = 0; count * own.list <= indent; count += 1) {
        const left = indent - count * own.list;
        if (left % own.quote !== 0) continue;
        [lists, quotes] = [count, Math.min(left / own.quote, deepestQuote)];
        break;
      }
    } else {
      const inside = this.#open.filter(
        (each) => each.kind === "list" && each.left > 0 && indent >= each.left - 20,
      );
      lists = inside.length;
    }
    this.#closeTo(quotes, (open) => open.filter(isList).length <= lists);
    return this.#openQuotes(quotes);
  }

  /** Closes what the next block is not in: what holds more quotes, or lists that do not `fit`. */
  #closeTo(quotes: number, fits: (open: ReadonlyArray<OpenQuote | OpenList>) => boolean) {
    while (this.#open.length > 0 && (quotesIn(this.#open) > quotes || !fits(this.#open))) {
      this.#open.pop();
    }
  }

  /** Opens the quotes still missing, and answers the place inside. */
  #openQuotes(quotes: number): OpenBlocks {
    for (let at = quotesIn(this.#open); at < quotes; at += 1) {
      const quote: OpenQuote = { kind: "quote", blocks: [] };
      this.#inside().blocks.push(quote);
      this.#open.push(quote);
    }
    return this.#inside();
  }

  /** The innermost place open now. */
  #inside(): OpenBlocks {
    const last = this.#open.at(-1);
    if (last === undefined) return this.#root;
    return last.kind === "quote" ? last : last.items.at(-1)!;
  }

  /** A new item for the sign, in the list it goes on or a new one. */
  #itemAt(sign: ItemSign, quotes: number): OpenItem {
    this.#closeTo(quotes, (open) =>
      open.every((each) => !isList(each) || each.level <= sign.level),
    );
    // A list of its level open in as many quotes takes it; one in fewer ends before it.
    const beside = this.#open.findIndex((each) => isList(each) && each.level === sign.level);
    if (beside !== -1) {
      const isSame = quotesIn(this.#open.slice(0, beside)) === quotes;
      this.#open.length = isSame ? beside + 1 : beside;
    }
    this.#openQuotes(quotes);
    const type =
      sign.kind === "bullet" ? "bulletList" : sign.kind === "number" ? "orderedList" : "taskList";
    const last = this.#open.at(-1);
    const item: OpenItem = { checked: sign.kind === "done", blocks: [] };
    const goesOn =
      last?.kind === "list" &&
      last.level === sign.level &&
      last.type === type &&
      (type !== "orderedList" || last.listId === sign.listId);
    if (goesOn) {
      last.items.push(item);
    } else {
      if (last?.kind === "list" && last.level === sign.level) this.#open.pop();
      const list: OpenList = {
        kind: "list",
        type,
        listId: sign.listId,
        level: sign.level,
        left: sign.left,
        start: this.#nextNumber(sign),
        items: [item],
      };
      this.#inside().blocks.push(list);
      this.#open.push(list);
    }
    this.#count(sign);
    return item;
  }

  #nextNumber(sign: ItemSign): number {
    return this.#counters.get(`${sign.listId} ${sign.level}`) ?? sign.start;
  }

  /** Moves the list's number on, and starts its deeper levels again. */
  #count(sign: ItemSign) {
    this.#counters.set(`${sign.listId} ${sign.level}`, this.#nextNumber(sign) + 1);
    for (let deeper = sign.level + 1; deeper <= 8; deeper += 1) {
      this.#counters.delete(`${sign.listId} ${deeper}`);
    }
  }

  /** The item of a paragraph that opens with a box to tick, which Word has outside any list. */
  #boxItemAt(target: OpenBlocks, checked: boolean): OpenItem {
    const last = target.blocks.at(-1);
    const item: OpenItem = { checked, blocks: [] };
    if (last !== undefined && "kind" in last && last.kind === "list" && last.type === "taskList") {
      last.items.push(item);
    } else {
      target.blocks.push({
        kind: "list",
        type: "taskList",
        listId: "",
        level: 0,
        left: 0,
        start: 1,
        items: [item],
      });
    }
    return item;
  }

  #nodesOf(blocks: ReadonlyArray<Block>): Array<ProseMirrorNode> {
    return blocks.map((block) => {
      if (!("kind" in block)) return block;
      if (block.kind === "image") return this.#schema.node("docImage", block.attrs);
      if (block.kind === "code") {
        const code = block.lines.join("\n");
        return this.#schema.node("codeBlock", null, code === "" ? [] : [this.#schema.text(code)]);
      }
      if (block.kind === "quote") {
        return this.#schema.node("blockquote", null, this.#nodesOf(block.blocks));
      }
      const isTask = block.type === "taskList";
      return this.#schema.node(
        block.type,
        block.type === "orderedList" ? { start: block.start } : null,
        block.items.map((item) =>
          this.#schema.node(
            isTask ? "taskItem" : "listItem",
            isTask ? { checked: item.checked } : null,
            startingWithParagraph(this.#schema, this.#nodesOf(item.blocks)),
          ),
        ),
      );
    });
  }

  // Tables.

  #table(table: XmlNode) {
    const indent = asIndent(numberOf(attrOf(child(xmlChild(table, "tblPr"), "tblInd"), "w")));
    const into = this.#placeAt(indent ?? 0, false);
    const rows = rowsOf(table).filter((row) => {
      const isDeleted = child(xmlChild(row, "trPr"), "del") !== undefined;
      if (isDeleted) this.#leftOut.trackedChanges += 1;
      return !isDeleted;
    });
    const grid = layOutRows(rows);
    const columns = grid.reduce((most, cells) => Math.max(most, cells.at(-1)?.end ?? 0), 0);
    const images: Array<OpenImage> = [];
    const cellCount = grid.reduce((sum, cells) => sum + cells.length, 0);
    if (grid.length === 0 || columns === 0) return;
    if (columns > docTableMaxSpan || cellCount > maxTableCells) {
      for (const cells of grid) {
        const words = cells.map((cell) =>
          cell.node === null ? "" : textOf(this.#cellLines(cell.node, images).flat()),
        );
        const line = words.join("\t").trimEnd();
        into.blocks.push(
          this.#schema.node("paragraph", null, line === "" ? [] : [this.#schema.text(line)]),
        );
      }
    } else {
      const widths = columnWidths(table, columns);
      into.blocks.push(
        this.#schema.node(
          "table",
          null,
          grid.flatMap((cells, index) =>
            cells.length === 0
              ? []
              : [
                  this.#schema.node(
                    "tableRow",
                    null,
                    cells.map((cell) => this.#cell(cell, rows[index]!, widths, images)),
                  ),
                ],
          ),
        ),
      );
    }
    into.blocks.push(...images);
  }

  #cell(
    cell: GridCell,
    row: XmlNode,
    widths: ReadonlyArray<number> | null,
    images: Array<OpenImage>,
  ): ProseMirrorNode {
    const fill = attrOf(child(child(cell.node ?? undefined, "tcPr"), "shd"), "fill");
    const isHeader =
      switchOf(xmlChild(row, "trPr"), "tblHeader") === true ||
      (this.#isOurs && fill === own.headerFill);
    let lines = cell.node === null ? [] : this.#cellLines(cell.node, images);
    const texts = lines.flat().filter((node) => node.isText);
    // A heading cell is drawn bold: only a word bolder than the others would say something.
    const bold = this.#schema.marks["bold"]!;
    if (isHeader && texts.every((node) => bold.isInSet(node.marks) !== undefined)) {
      lines = lines.map((line) => line.map((node) => node.mark(bold.removeFromSet(node.marks))));
    }
    const first = cell.node === null ? undefined : xmlChild(cell.node, "p");
    return this.#schema.node(
      isHeader ? "tableHeader" : "tableCell",
      {
        colspan: cell.end - cell.start,
        rowspan: cell.rows,
        colwidth: widths?.slice(cell.start, cell.end) ?? null,
        align: first === undefined ? null : alignOf(xmlChild(first, "pPr")),
      },
      (lines.length === 0 ? [[]] : lines).map((line) => this.#schema.node("paragraph", null, line)),
    );
  }

  /** A cell's paragraphs: a doc's holds nothing else, so a list keeps its signs and a table its rows as text. */
  #cellLines(cell: XmlNode, images: Array<OpenImage>): Array<Array<ProseMirrorNode>> {
    const lines: Array<Array<ProseMirrorNode>> = [];
    const visit = (children: ReadonlyArray<XmlNode>) => {
      for (const node of children) {
        if (node.local === "p") {
          const style = this.#styleOf(node);
          this.#countParagraphChanges(xmlChild(node, "pPr"));
          const inline = this.#inline(node, { href: null, style, plain: false });
          const sign = this.#signOf(node, style);
          const before = sign === null ? boxSign(inline.box) : this.#signText(sign);
          images.push(...inline.images);
          for (const image of inline.images) image.attrs["align"] = "left";
          if (inline.nodes.length > 0 || inline.images.length === 0) {
            lines.push(before === "" ? inline.nodes : [this.#schema.text(before), ...inline.nodes]);
          }
        } else if (node.local === "tbl") {
          for (const row of rowsOf(node)) {
            const words = cellsOf(row.children).map((each) =>
              textOf(this.#cellLines(each, images).flat()),
            );
            const line = words.join("\t").trimEnd();
            if (line !== "") lines.push([this.#schema.text(line)]);
          }
        } else if (node.local === "sdt") {
          visit(xmlChild(node, "sdtContent")?.children ?? []);
        } else if (["ins", "moveTo", "customXml", "smartTag"].includes(node.local)) {
          visit(node.children);
        } else if (node.local === "AlternateContent") {
          visit(chosenOf(node));
        } else if (node.local === "altChunk") {
          this.#leftOut.filesInside += 1;
        }
      }
    };
    visit(cell.children);
    // Word ends every cell with a paragraph, an empty one after a table or a picture.
    while (lines.length > 1 && lines.at(-1)!.length === 0) lines.pop();
    return lines;
  }

  #signText(sign: ItemSign): string {
    const number = this.#nextNumber(sign);
    this.#count(sign);
    if (sign.kind === "bullet") return "• ";
    if (sign.kind !== "number") return boxSign(sign.kind === "done");
    return `${number}. `;
  }

  // Text.

  #inline(paragraph: XmlNode, place: RunPlace): Inline {
    const inline: Inline = {
      nodes: [],
      images: [],
      breakBefore: false,
      breakAfter: false,
      hasRule: false,
      box: null,
    };
    this.#runs(paragraph.children, place, inline);
    // A field's code ends with its paragraph at the latest: one left open would take all that follows.
    for (const field of this.#fields) field.shows = true;
    if (inline.box !== null) trimStart(this.#schema, inline.nodes);
    return inline;
  }

  #runs(children: ReadonlyArray<XmlNode>, place: RunPlace, into: Inline) {
    for (const node of children) {
      switch (node.local) {
        case "r":
          this.#run(node, place, into);
          break;
        case "hyperlink": {
          const link = this.#relationships.get(xmlNamespacedAttr(node, "id") ?? "");
          const href = link?.external === true ? link.target : null;
          this.#runs(node.children, { ...place, href: href ?? place.href }, into);
          break;
        }
        case "fldSimple": {
          const code = xmlNamespacedAttr(node, "instr") ?? "";
          this.#runs(node.children, { ...place, href: fieldLinkOf(code) ?? place.href }, into);
          break;
        }
        case "ins":
        case "moveTo":
          this.#leftOut.trackedChanges += 1;
          this.#runs(node.children, place, into);
          break;
        case "del":
        case "moveFrom":
          this.#deleted(node);
          break;
        case "sdt":
          this.#control(node, place, into);
          break;
        case "smartTag":
        case "customXml":
        case "dir":
        case "bdo":
          this.#runs(node.children, place, into);
          break;
        case "AlternateContent":
          this.#runs(chosenOf(node), place, into);
          break;
        case "oMath":
        case "oMathPara":
          this.#leftOut.equations += 1;
          break;
        default:
      }
    }
  }

  /** What is not there once the change is accepted, but for the ends of fields that began before it. */
  #deleted(node: XmlNode) {
    this.#leftOut.trackedChanges += 1;
    const visit = (each: XmlNode) => {
      if (each.local === "fldChar") this.#fieldMark(each);
      for (const inside of each.children) visit(inside);
    };
    visit(node);
  }

  #fieldMark(node: XmlNode) {
    const type = xmlNamespacedAttr(node, "fldCharType");
    if (type === "begin") {
      if (this.#fields.length < deepestField)
        this.#fields.push({ code: "", shows: false, href: null });
      else this.#fieldsPast += 1;
    } else if (type === "end") {
      if (this.#fieldsPast > 0) this.#fieldsPast -= 1;
      else this.#fields.pop();
    } else if (type === "separate" && this.#fieldsPast === 0) {
      const field = this.#fields.at(-1);
      if (field === undefined || field.shows) return;
      field.shows = true;
      // Read once here: every run inside asks where it goes.
      field.href = fieldLinkOf(field.code);
    }
  }

  /** A content control: a box to tick at the start of a paragraph makes it an item, any other its text. */
  #control(node: XmlNode, place: RunPlace, into: Inline) {
    const box = child(xmlChild(node, "sdtPr"), "checkbox");
    if (box !== undefined && into.nodes.length === 0 && into.box === null) {
      into.box = switchOf(box, "checked") === true;
      return;
    }
    this.#runs(xmlChild(node, "sdtContent")?.children ?? [], place, into);
  }

  #run(run: XmlNode, place: RunPlace, into: Inline) {
    const properties = xmlChild(run, "rPr");
    // A heading's text goes without its style's looks, but not if the style hides it.
    const isHidden = this.#look(properties, { ...place, plain: false }, "vanish");
    const raised =
      valOf(child(properties, "vertAlign")) ??
      this.#fromStyle(
        valOf(child(properties, "rStyle")),
        (style) => valOf(child(style.run, "vertAlign")) ?? null,
      );
    const fonts = child(properties, "rFonts");
    const font = attrOf(fonts, "ascii") ?? attrOf(fonts, "hAnsi") ?? "";
    const href = place.href ?? this.#fields.findLast((each) => each.href !== null)?.href ?? null;
    let marks: ReadonlyArray<Mark> | undefined;
    const add = (text: string) => {
      if (text === "" || this.#fields.some((each) => !each.shows)) return;
      if (isHidden) {
        this.#leftOut.hiddenText ||= text.trim() !== "";
        return;
      }
      this.#characters += text.length;
      if (this.#characters > maxMarkdownFileChars) throw new DocxNotRead("too-long");
      marks ??= this.#marksOf(properties, place, href);
      into.nodes.push(this.#schema.text(text, marks));
    };
    const addSign = (code: number, signFont: string) => {
      const sign = signOf(code, signFont);
      if (sign === null) this.#leftOut.symbols += 1;
      else add(sign);
    };
    const addWords = (words: string) => {
      if (raised !== "superscript" && raised !== "subscript") {
        add(words);
        return;
      }
      const written = raisedText(words, raised);
      if (written === null && !ordinalEnd.test(words)) this.#leftOut.raised += 1;
      add(written ?? words);
    };
    const visit = (children: ReadonlyArray<XmlNode>) => {
      for (const node of children) {
        switch (node.local) {
          case "t":
            // Older files write a symbol font's signs as letters only that font has.
            for (const part of storable(node.text).split(/([\uF000-\uF0FF])/)) {
              if (/^[\uF000-\uF0FF]$/.test(part)) addSign(part.charCodeAt(0), font);
              else addWords(part);
            }
            break;
          case "tab":
          case "ptab":
            add("\t");
            break;
          case "noBreakHyphen":
            add("\u2011");
            break;
          case "sym":
            addSign(
              Number.parseInt(xmlNamespacedAttr(node, "char") ?? "", 16),
              xmlNamespacedAttr(node, "font") ?? font,
            );
            break;
          case "cr":
            into.nodes.push(this.#schema.node("hardBreak"));
            break;
          case "br": {
            const type = xmlNamespacedAttr(node, "type");
            if (type === "page") {
              if (into.nodes.length === 0) into.breakBefore = true;
              else into.breakAfter = true;
            }
            if (type !== "page" && type !== "column" && !isHidden) {
              into.nodes.push(this.#schema.node("hardBreak"));
            }
            break;
          }
          case "fldChar":
            add(formFieldText(node));
            this.#fieldMark(node);
            break;
          case "instrText": {
            const field = this.#fields.at(-1);
            if (
              field !== undefined &&
              !field.shows &&
              this.#fieldsPast === 0 &&
              field.code.length < longestFieldCode
            ) {
              field.code += node.text.slice(0, longestFieldCode);
            }
            break;
          }
          case "commentReference":
            this.#leftOut.comments += 1;
            break;
          case "footnoteReference":
          case "endnoteReference":
            this.#leftOut.notes += 1;
            break;
          case "ruby":
            visit(xmlChildren(xmlChild(node, "rubyBase") ?? node, "r").flatMap((r) => r.children));
            break;
          case "drawing":
          case "pict":
          case "object":
            if (isHidden) this.#leftOut.hiddenText = true;
            else this.#drawing(node, into);
            break;
          case "AlternateContent":
            visit(chosenOf(node));
            break;
          default:
        }
      }
    };
    visit(run.children);
  }

  /**
   * Whether the run is `name`: as it says itself, else as its own style and its
   * paragraph's say. Two that both do cancel out, as in Word: emphasis in an
   * italic quote is upright. Within a style and those it is based on the first
   * that says anything counts (ECMA-376 Part 1, 17.7.3).
   */
  #look(properties: XmlNode | undefined, place: RunPlace, name: string): boolean {
    const read = (style: Style) => switchOf(style.run, name);
    const itself = switchOf(properties, name);
    if (itself !== null) return itself;
    const ofRun = this.#fromStyle(valOf(child(properties, "rStyle")), read);
    const ofParagraph = place.plain ? null : this.#fromStyle(place.style, read);
    // The one of these that does not toggle.
    if (name === "dstrike") return ofRun ?? ofParagraph ?? false;
    return (ofRun === true) !== (ofParagraph === true);
  }

  #marksOf(
    properties: XmlNode | undefined,
    place: RunPlace,
    href: string | null,
  ): ReadonlyArray<Mark> {
    const { marks } = this.#schema;
    const fonts = child(properties, "rFonts");
    const font = fonts === undefined ? "" : (xmlNamespacedAttr(fonts, "ascii") ?? "");
    const isCode =
      codeFonts.test(font) ||
      this.#hasStyle(valOf(child(properties, "rStyle")), codeCharacterStyles);
    const isLink = href !== null && isSafeDocLinkUrl(href);
    return [
      ...(isLink ? [marks["link"]!.create({ href })] : []),
      ...(this.#look(properties, place, "b") ? [marks["bold"]!.create()] : []),
      ...(this.#look(properties, place, "i") ? [marks["italic"]!.create()] : []),
      ...(this.#look(properties, place, "strike") || this.#look(properties, place, "dstrike")
        ? [marks["strike"]!.create()]
        : []),
      ...(isCode ? [marks["code"]!.create()] : []),
      // Each in the schema's order, and code without the others where it takes none.
    ].reduce<ReadonlyArray<Mark>>((set, mark) => mark.addToSet(set), []);
  }

  #drawing(drawing: XmlNode, into: Inline) {
    if (hasDescendant(drawing, (node) => attrOf(node, "hr") === "t")) {
      into.hasRule = true;
      return;
    }
    let pictures = 0;
    let boxCount = 0;
    const visit = (node: XmlNode) => {
      if (node.local === "txbxContent") {
        boxCount += 1;
        return;
      }
      if (node.local === "blip" || node.local === "imagedata") {
        pictures += 1;
        this.#picture(node, drawing, into);
        return;
      }
      for (const each of node.local === "AlternateContent" ? chosenOf(node) : node.children) {
        visit(each);
      }
    };
    visit(drawing);
    this.#leftOut.textBoxes += boxCount;
    if (pictures === 0 && boxCount === 0) this.#leftOut.drawings += 1;
  }

  #picture(node: XmlNode, drawing: XmlNode, into: Inline) {
    const id = this.#parts.get(this.#picturePath(node) ?? "") ?? null;
    const bytes = id === null ? undefined : this.#pictures.get(id);
    const size = bytes === undefined ? null : imageSizeOf(bytes);
    if (id === null || size === null) {
      this.#leftOut.pictures += 1;
      return;
    }
    const frame = xmlChild(drawing, "inline") ?? xmlChild(drawing, "anchor");
    const across = numberOf(attrOf(child(frame, "extent"), "cx"));
    const room = this.#textWidth * emuPerTwip;
    const natural = Math.min(size.width * emuPerPixel, room);
    const isNatural =
      across === null || across <= 0 || Math.abs(across - natural) < natural / 1_000;
    into.images.push({
      kind: "image",
      attrs: {
        imageId: id,
        width: size.width,
        height: size.height,
        widthPercent: isNatural ? null : clampDocImageWidthPercent((across / room) * 100),
        align: "left",
        caption: "",
        alt: storable(attrOf(child(frame, "docPr"), "descr") ?? "")
          .trim()
          .slice(0, docImageAltMaxLength),
      },
    });
  }
}

const isList = (each: OpenQuote | OpenList): each is OpenList => each.kind === "list";
const quotesIn = (open: ReadonlyArray<OpenQuote | OpenList>) =>
  open.filter((each) => each.kind === "quote").length;
const isOpenImage = (block: Block | undefined): block is OpenImage =>
  block !== undefined && "kind" in block && block.kind === "image";

const attrOf = (node: XmlNode | undefined, name: string) =>
  node === undefined ? undefined : xmlNamespacedAttr(node, name);

const leftOf = (properties: XmlNode | undefined): number | null => {
  const indent = child(properties, "ind");
  return asIndent(numberOf(attrOf(indent, "left") ?? attrOf(indent, "start")));
};

/** The heading level a paragraph's outline gives it; 10 for body text. */
const outlineOf = (properties: XmlNode | undefined): number | null => {
  const level = numberOf(valOf(child(properties, "outlineLvl")));
  return level === null ? null : level + 1;
};

const alignOf = (properties: XmlNode | undefined): "left" | "center" | "right" | null => {
  switch (valOf(child(properties, "jc"))) {
    case "center":
      return "center";
    case "right":
    case "end":
      return "right";
    default:
      return null;
  }
};

/** One level of a list: its sign, where it starts and how far in it is. */
const levelOf = (node: XmlNode): ListLevel => {
  const format = valOf(xmlChild(node, "numFmt")) ?? "decimal";
  const sign = valOf(xmlChild(node, "lvlText")) ?? "";
  const fonts = child(xmlChild(node, "rPr"), "rFonts");
  const font = fonts === undefined ? "" : (xmlNamespacedAttr(fonts, "ascii") ?? "");
  const checked =
    checkedOf(boxes, sign) ?? (/wingdings/i.test(font) ? checkedOf(wingdingsBoxes, sign) : null);
  return {
    kind:
      format === "none"
        ? null
        : checked !== null
          ? checked
            ? "done"
            : "todo"
          : format === "bullet"
            ? "bullet"
            : "number",
    start: numberOf(valOf(xmlChild(node, "start"))) ?? 1,
    left: leftOf(xmlChild(node, "pPr")) ?? 0,
  };
};

/** The lines of nothing `docDocx.ts` puts after each table. */
const isTableGap = (properties: XmlNode | undefined) => {
  const spacing = child(properties, "spacing");
  return attrOf(spacing, "lineRule") === "exact" && attrOf(spacing, "line") === "120";
};

/** What Word shows of a choice of drawings: its first, whose fallback is for older readers. */
const chosenOf = (node: XmlNode): ReadonlyArray<XmlNode> =>
  (xmlChild(node, "Choice") ?? xmlChild(node, "Fallback"))?.children ?? [];

const textOf = (nodes: ReadonlyArray<ProseMirrorNode>) =>
  nodes
    .map((node) => (node.isText ? (node.text ?? "") : " "))
    .join("")
    .replace(/\s+/g, " ")
    .trim();

/** `text` without what no doc can hold: control characters and halves of a character. */
const storable = (text: string) =>
  // oxlint-disable-next-line no-control-regex -- they are what is taken out
  text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").toWellFormed();

/** Greek as the Symbol font has it on the letters, small ones first. */
const symbolGreek = "αβχδεφγηιϕκλμνοπθρστυϖωξψζΑΒΧΔΕΦΓΗΙϑΚΛΜΝΟΠΘΡΣΤΥςΩΞΨΖ";
/** The signs people use of the two fonts Word puts them in, by their number there. */
const symbolSigns: Readonly<Record<string, Readonly<Record<number, string>>>> = {
  symbol: {
    0xa3: "≤",
    0xa5: "∞",
    0xab: "↔",
    0xac: "←",
    0xad: "↑",
    0xae: "→",
    0xaf: "↓",
    0xb0: "°",
    0xb1: "±",
    0xb3: "≥",
    0xb4: "×",
    0xb7: "•",
    0xb8: "÷",
    0xb9: "≠",
    0xbb: "≈",
    0xbc: "…",
    0xd6: "√",
    0xdb: "⇔",
    0xdc: "⇐",
    0xde: "⇒",
    0xe5: "∑",
    ...Object.fromEntries(
      Array.from(symbolGreek, (letter, at) => [(at < 26 ? 0x61 : 0x41 - 26) + at, letter]),
    ),
    ...Object.fromEntries(
      Array.from(" 0123456789!%&()+,./:;<=>?[]_{|}", (sign) => [sign.charCodeAt(0), sign]),
    ),
    0x2d: "−",
  },
  wingdings: {
    0x20: " ",
    0x4a: "☺",
    0x4c: "☹",
    0x6c: "●",
    0x6e: "■",
    0x6f: "☐",
    0x71: "❑",
    0x76: "❖",
    0xa7: "▪",
    0xa8: "☐",
    0xab: "★",
    0xd8: "➢",
    0xdf: "←",
    0xe0: "→",
    0xe1: "↑",
    0xe2: "↓",
    0xe7: "←",
    0xe8: "→",
    0xe9: "↑",
    0xea: "↓",
    0xef: "⇦",
    0xf0: "⇨",
    0xfb: "✗",
    0xfc: "✓",
    0xfd: "☒",
    0xfe: "☑",
  },
};

/** The sign `code` of `font` as any font has it; `null` for one only that font has. */
const signOf = (code: number, font: string): string | null => {
  if (Number.isNaN(code) || code < 0x20) return null;
  const signs = symbolSigns[font.trim().toLowerCase()];
  if (signs !== undefined && (code <= 0xff || (code >= 0xf000 && code <= 0xf0ff))) {
    return signs[code & 0xff] ?? null;
  }
  return code > 0xffff || (code >= 0xd800 && code <= 0xf8ff)
    ? null
    : storable(String.fromCharCode(code));
};

/** What an old form's field shows by itself: a box, ticked or not, or the choice made. */
const formFieldText = (mark: XmlNode): string => {
  const data = xmlChild(mark, "ffData");
  const box = child(data, "checkBox");
  if (box !== undefined) {
    return (switchOf(box, "checked") ?? switchOf(box, "default") ?? false) ? "☒" : "☐";
  }
  const list = child(data, "ddList");
  if (list === undefined) return "";
  const chosen = numberOf(valOf(xmlChild(list, "result")) ?? valOf(xmlChild(list, "default"))) ?? 0;
  return storable(valOf(xmlChildren(list, "listEntry")[chosen]) ?? "");
};

const raisedSigns = {
  superscript: ["0123456789+-−=()ni", "⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁻⁼⁽⁾ⁿⁱ"],
  subscript: ["0123456789+-−=()", "₀₁₂₃₄₅₆₇₈₉₊₋₋₌₍₎"],
} as const;
/** The end of "1st", which reads the same on the line. */
const ordinalEnd = /^\s*(?:st|nd|rd|th|[aeoªº]|er|re|e?me)?\s*$/i;

/** `text` in the raised or lowered letters every font has; `null` when it has others. */
const raisedText = (text: string, how: keyof typeof raisedSigns): string | null => {
  const [plain, raised] = raisedSigns[how];
  const written = Array.from(text, (sign) => (sign === " " ? " " : raised[plain.indexOf(sign)]));
  return written.includes(undefined) ? null : written.join("");
};

const boxSign = (checked: boolean | null) => (checked === null ? "" : checked ? "☒ " : "☐ ");

/** Where a `HYPERLINK "https://…"` field goes; `null` for any other field. */
const fieldLinkOf = (code: string): string | null =>
  /^\s*HYPERLINK\s+"([^"]{1,4000})"/i.exec(code)?.[1] ?? null;

/** Takes the space off the start of a paragraph's text. */
const trimStart = (schema: Schema, nodes: Array<ProseMirrorNode>) => {
  const first = nodes[0];
  if (first === undefined || !first.isText) return;
  const text = (first.text ?? "").trimStart();
  if (text === "") nodes.shift();
  else nodes[0] = schema.text(text, first.marks);
};

const startingWithParagraph = (schema: Schema, blocks: ReadonlyArray<ProseMirrorNode>) =>
  blocks[0]?.type.name === "paragraph" ? blocks : [schema.node("paragraph"), ...blocks];

/** A table's rows, those Word wraps in something else too. */
const rowsOf = (table: XmlNode): ReadonlyArray<XmlNode> =>
  table.children.flatMap((node) =>
    node.local === "tr"
      ? [node]
      : node.local === "sdt"
        ? rowsOf(xmlChild(node, "sdtContent") ?? node)
        : node.local === "customXml" || node.local === "ins"
          ? rowsOf(node)
          : [],
  );

/** A row's cells, those Word wraps in something else too. */
const cellsOf = (nodes: ReadonlyArray<XmlNode>): ReadonlyArray<XmlNode> =>
  nodes.flatMap((node) =>
    node.local === "tc"
      ? [node]
      : node.local === "sdt"
        ? cellsOf(xmlChild(node, "sdtContent")?.children ?? [])
        : node.local === "customXml" || node.local === "ins"
          ? cellsOf(node.children)
          : [],
  );

interface GridCell {
  /** `null` where the row has no cell. */
  readonly node: XmlNode | null;
  readonly start: number;
  readonly end: number;
  readonly rows: number;
}

/** Each row's cells by column; one that goes on from above is part of that one. */
const layOutRows = (rows: ReadonlyArray<XmlNode>): ReadonlyArray<ReadonlyArray<GridCell>> => {
  interface Found {
    readonly node: XmlNode | null;
    readonly start: number;
    readonly end: number;
    readonly merge: string | null;
  }
  const found = rows.map((row) => {
    const cells: Array<Found> = [];
    let column = 0;
    const add = (node: XmlNode | null, span: number, merge: string | null) => {
      cells.push({ node, start: column, end: column + span, merge });
      column += span;
    };
    const gap = (name: string) => {
      const span = numberOf(valOf(child(xmlChild(row, "trPr"), name))) ?? 0;
      if (span > 0) add(null, Math.min(span, docTableMaxSpan + 1), null);
    };
    gap("gridBefore");
    for (const cell of cellsOf(row.children)) {
      const properties = xmlChild(cell, "tcPr");
      const span = numberOf(valOf(child(properties, "gridSpan"))) ?? 1;
      const merge = child(properties, "vMerge");
      add(
        cell,
        Math.min(Math.max(span, 1), docTableMaxSpan + 1),
        merge === undefined ? null : (valOf(merge) ?? "continue"),
      );
    }
    gap("gridAfter");
    return cells;
  });
  /** By its first column, the merged cell of the row above that this row may go on. */
  let above = new Map<number, { rows: number; readonly end: number }>();
  const heights = new Map<Found, { rows: number }>();
  const laidOut = found.map((cells) => {
    const below: typeof above = new Map();
    const coveringOf = (cell: Found) => {
      const covering = cell.merge === "continue" ? above.get(cell.start) : undefined;
      return covering?.end === cell.end && covering.rows < docTableMaxSpan ? covering : undefined;
    };
    // A doc's row has a cell of its own: one wholly part of the row above starts afresh.
    const isCovered = cells.every((cell) => coveringOf(cell) !== undefined);
    const kept = cells.filter((cell) => {
      const covering = isCovered ? undefined : coveringOf(cell);
      if (covering !== undefined) {
        covering.rows += 1;
        below.set(cell.start, covering);
        return false;
      }
      const height = { rows: 1, end: cell.end };
      heights.set(cell, height);
      if (cell.merge !== null) below.set(cell.start, height);
      return true;
    });
    above = below;
    return kept;
  });
  return laidOut.map((cells) =>
    cells.map((cell) => ({
      node: cell.node,
      start: cell.start,
      end: cell.end,
      rows: heights.get(cell)?.rows ?? 1,
    })),
  );
};

/** The table's columns in pixels, or `null` when they are all alike or not all known. */
const columnWidths = (table: XmlNode, columns: number): ReadonlyArray<number> | null => {
  const widths = xmlChildren(xmlChild(table, "tblGrid") ?? table, "gridCol").map(
    (column) => numberOf(xmlNamespacedAttr(column, "w")) ?? 0,
  );
  if (widths.length !== columns) return null;
  const [least, most] = [Math.min(...widths), Math.max(...widths)];
  if (least <= 0 || most > 100_000 || most - least < most / 50) {
    return null;
  }
  return widths.map((width) => Math.round(width / twipsPerPixel));
};

/** The part that holds the text, by the package's own list. */
const mainPartOf = async (zip: SafeZipArchive): Promise<string> => {
  const list = "_rels/.rels";
  if (!zip.entries.has(list)) throw new DocxNotRead("not-word");
  const relationships = parseSafeXml(await zip.readEntryText(list, maxXmlBytes), xmlLimits);
  const main = relationships.children.find((node) =>
    node.attrs["Type"]?.endsWith("/officeDocument"),
  );
  const path = resolveOoxmlTarget("", main?.attrs["Target"] ?? "");
  if (path === null || !zip.entries.has(path)) throw new DocxNotRead("not-word");
  return path;
};

/**
 * The Word file `bytes` as a doc. Fails with {@link DocxNotRead} or
 * `OfficeParseError` for one that is no Word file, is broken, or is over a
 * limit.
 */
export const readDocx = async (bytes: Uint8Array): Promise<ReadDocx> => {
  const zip = openSafeZip(bytes, zipLimits);
  return new DocxReader(zip, await mainPartOf(zip)).read();
};
