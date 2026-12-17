import { OfficeParseError } from "./ooxmlZip.ts";

/**
 * Lightweight, zero-XXE XML parser for OOXML documents inside the sandboxed
 * `blob:` Web Worker.
 *
 * Security invariants:
 * - Immediately rejects `<!DOCTYPE` and `<!ENTITY` (zero XXE, zero billion-laughs).
 * - Enforces hard nesting depth (`maxXmlDepth = 64`) and node count
 *   (`maxXmlNodes = 250_000`) caps to prevent CPU/memory DoS.
 * - Decodes only predefined XML entities (`&amp;`, `&lt;`, `&gt;`, `&quot;`,
 *   `&apos;`) and numeric character references (`&#...;`, `&#x...;`).
 */

export interface XmlNode {
  readonly tag: string;
  readonly local: string;
  readonly attrs: Readonly<Record<string, string>>;
  readonly children: ReadonlyArray<XmlNode>;
  readonly text: string;
}

interface MutableXmlNode {
  readonly tag: string;
  readonly local: string;
  readonly attrs: Record<string, string>;
  readonly children: Array<MutableXmlNode>;
  textParts: Array<string>;
}

export const defaultMaxXmlDepth = 64;
export const defaultMaxXmlNodes = 250_000;

export interface SharedXmlNodeCounter {
  count: number;
  readonly maxNodes: number;
}

export const assertNoXmlEntitiesOrDoctype = (source: string): void => {
  if (/<!\s*(DOCTYPE|ENTITY)\b/i.test(source)) {
    throw new OfficeParseError(
      "xxe_rejected",
      "XML document contains a forbidden DOCTYPE or ENTITY declaration.",
    );
  }
};

/**
 * Allocation-free streaming validator that enforces XXE/DOCTYPE rejection,
 * per-file and workbook-wide cumulative XML node budgets, and nesting depth
 * caps on XML parts that do not need a materialized DOM tree (e.g.
 * `xl/sharedStrings.xml` and `xl/styles.xml` during pre-import inspection).
 */
export const scanSafeXmlLimits = (
  source: string,
  options?: {
    readonly maxDepth?: number;
    readonly maxNodes?: number;
    readonly sharedNodeCounter?: SharedXmlNodeCounter;
  },
): void => {
  assertNoXmlEntitiesOrDoctype(source);
  const maxDepth = options?.maxDepth ?? defaultMaxXmlDepth;
  const maxNodes = options?.maxNodes ?? defaultMaxXmlNodes;
  const sharedCounter = options?.sharedNodeCounter;

  const len = source.length;
  let pos = source.charCodeAt(0) === 0xfeff ? 1 : 0;
  let nodeCount = 0;
  let depth = 0;

  while (pos < len) {
    const lt = source.indexOf("<", pos);
    if (lt < 0) {
      break;
    }
    if (source.startsWith("<!--", lt)) {
      const end = source.indexOf("-->", lt + 4);
      if (end < 0) {
        throw new OfficeParseError("malformed_xml", "Unterminated XML comment.");
      }
      pos = end + 3;
      continue;
    }
    if (source.startsWith("<![CDATA[", lt)) {
      const end = source.indexOf("]]>", lt + 9);
      if (end < 0) {
        throw new OfficeParseError("malformed_xml", "Unterminated CDATA section.");
      }
      pos = end + 3;
      continue;
    }
    if (source.startsWith("<?", lt)) {
      const end = source.indexOf("?>", lt + 2);
      if (end < 0) {
        throw new OfficeParseError("malformed_xml", "Unterminated XML processing instruction.");
      }
      pos = end + 2;
      continue;
    }
    if (source.startsWith("</", lt)) {
      const gt = source.indexOf(">", lt + 2);
      if (gt < 0) {
        throw new OfficeParseError("malformed_xml", "Unterminated XML closing tag.");
      }
      depth = Math.max(0, depth - 1);
      pos = gt + 1;
      continue;
    }

    let i = lt + 1;
    let inQuote = 0;
    let selfClosing = false;
    while (i < len) {
      const c = source.charCodeAt(i);
      if (inQuote !== 0) {
        if (c === inQuote) {
          inQuote = 0;
        }
        i += 1;
        continue;
      }
      if (c === 34 || c === 39) {
        inQuote = c;
        i += 1;
        continue;
      }
      if (c === 62) {
        selfClosing = i > lt + 1 && source.charCodeAt(i - 1) === 47;
        i += 1;
        break;
      }
      i += 1;
    }
    if (inQuote !== 0) {
      throw new OfficeParseError("malformed_xml", "Unterminated XML attribute value.");
    }

    nodeCount += 1;
    if (nodeCount > maxNodes) {
      throw new OfficeParseError(
        "malformed_xml",
        `XML document exceeds maximum node limit (${maxNodes}).`,
      );
    }
    if (sharedCounter !== undefined) {
      sharedCounter.count += 1;
      if (sharedCounter.count > sharedCounter.maxNodes) {
        throw new OfficeParseError(
          "malformed_xml",
          `Workbook XML exceeds maximum cumulative node limit (${sharedCounter.maxNodes}).`,
        );
      }
    }
    if (!selfClosing) {
      depth += 1;
      if (depth > maxDepth) {
        throw new OfficeParseError(
          "malformed_xml",
          `XML nesting exceeds maximum depth (${maxDepth}).`,
        );
      }
    }
    pos = i;
  }
};

export const xmlLocalName = (tag: string): string => {
  const colon = tag.indexOf(":");
  return colon >= 0 ? tag.slice(colon + 1) : tag;
};

export const decodeXmlEntities = (input: string): string => {
  if (!input.includes("&")) {
    return input;
  }
  return input.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (_match, ref: string) => {
    switch (ref) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      default: {
        const codePoint = ref.startsWith("#x")
          ? Number.parseInt(ref.slice(2), 16)
          : Number.parseInt(ref.slice(1), 10);
        if (!Number.isSafeInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) {
          return "";
        }
        try {
          return String.fromCodePoint(codePoint);
        } catch {
          return "";
        }
      }
    }
  });
};

const isWhitespace = (ch: number): boolean => ch === 32 || ch === 9 || ch === 10 || ch === 13;

const finalizeNode = (node: MutableXmlNode): XmlNode => ({
  tag: node.tag,
  local: node.local,
  attrs: node.attrs,
  children: node.children.map(finalizeNode),
  text: node.textParts.length === 0 ? "" : node.textParts.join(""),
});

export const parseSafeXml = (
  source: string,
  options?: {
    readonly maxDepth?: number;
    readonly maxNodes?: number;
    readonly sharedNodeCounter?: SharedXmlNodeCounter;
  },
): XmlNode => {
  const maxDepth = options?.maxDepth ?? defaultMaxXmlDepth;
  const maxNodes = options?.maxNodes ?? defaultMaxXmlNodes;
  const sharedCounter = options?.sharedNodeCounter;

  // Reject any DOCTYPE / ENTITY declaration up front (defense against XXE & entity expansion).
  assertNoXmlEntitiesOrDoctype(source);

  const len = source.length;
  let pos = source.charCodeAt(0) === 0xfeff ? 1 : 0;
  let nodeCount = 0;
  const stack: Array<MutableXmlNode> = [];
  let root: MutableXmlNode | null = null;

  while (pos < len) {
    const lt = source.indexOf("<", pos);
    if (lt < 0) {
      if (stack.length > 0 && pos < len) {
        stack.at(-1)!.textParts.push(decodeXmlEntities(source.slice(pos)));
      }
      break;
    }

    if (lt > pos && stack.length > 0) {
      stack.at(-1)!.textParts.push(decodeXmlEntities(source.slice(pos, lt)));
    }

    if (source.startsWith("<!--", lt)) {
      const end = source.indexOf("-->", lt + 4);
      if (end < 0) {
        throw new OfficeParseError("malformed_xml", "Unterminated XML comment.");
      }
      pos = end + 3;
      continue;
    }

    if (source.startsWith("<![CDATA[", lt)) {
      const end = source.indexOf("]]>", lt + 9);
      if (end < 0) {
        throw new OfficeParseError("malformed_xml", "Unterminated CDATA section.");
      }
      if (stack.length > 0) {
        stack.at(-1)!.textParts.push(source.slice(lt + 9, end));
      }
      pos = end + 3;
      continue;
    }

    if (source.startsWith("<?", lt)) {
      const end = source.indexOf("?>", lt + 2);
      if (end < 0) {
        throw new OfficeParseError("malformed_xml", "Unterminated XML processing instruction.");
      }
      pos = end + 2;
      continue;
    }

    if (source.startsWith("</", lt)) {
      const gt = source.indexOf(">", lt + 2);
      if (gt < 0) {
        throw new OfficeParseError("malformed_xml", "Unterminated XML closing tag.");
      }
      const closeTag = source.slice(lt + 2, gt).trim();
      const top = stack.pop();
      if (top === undefined || top.tag !== closeTag) {
        throw new OfficeParseError("malformed_xml", `Mismatched XML closing tag: </${closeTag}>.`);
      }
      pos = gt + 1;
      continue;
    }

    // Parse opening tag name + attributes.
    let i = lt + 1;
    while (i < len) {
      const c = source.charCodeAt(i);
      if (isWhitespace(c) || c === 47 || c === 62) {
        break;
      }
      i += 1;
    }
    const tag = source.slice(lt + 1, i);
    if (tag.length === 0 || tag.startsWith("!")) {
      throw new OfficeParseError("malformed_xml", "Invalid XML element tag.");
    }

    const attrs: Record<string, string> = {};
    Object.setPrototypeOf(attrs, null);
    let selfClosing = false;

    while (i < len) {
      while (i < len && isWhitespace(source.charCodeAt(i))) {
        i += 1;
      }
      if (i >= len) {
        throw new OfficeParseError("malformed_xml", "Unterminated XML start tag.");
      }
      const ch = source.charCodeAt(i);
      if (ch === 62) {
        i += 1;
        break;
      }
      if (ch === 47 && source.charCodeAt(i + 1) === 62) {
        selfClosing = true;
        i += 2;
        break;
      }

      const attrStart = i;
      while (i < len) {
        const ac = source.charCodeAt(i);
        if (isWhitespace(ac) || ac === 61 || ac === 47 || ac === 62) {
          break;
        }
        i += 1;
      }
      const attrName = source.slice(attrStart, i);
      while (i < len && isWhitespace(source.charCodeAt(i))) {
        i += 1;
      }
      if (source.charCodeAt(i) !== 61) {
        throw new OfficeParseError("malformed_xml", `Malformed XML attribute on <${tag}>.`);
      }
      i += 1;
      while (i < len && isWhitespace(source.charCodeAt(i))) {
        i += 1;
      }
      const quote = source.charCodeAt(i);
      if (quote !== 34 && quote !== 39) {
        throw new OfficeParseError("malformed_xml", `Unquoted XML attribute value on <${tag}>.`);
      }
      i += 1;
      const valStart = i;
      const valEnd = source.indexOf(quote === 34 ? '"' : "'", valStart);
      if (valEnd < 0) {
        throw new OfficeParseError("malformed_xml", `Unterminated attribute value on <${tag}>.`);
      }
      attrs[attrName] = decodeXmlEntities(source.slice(valStart, valEnd));
      i = valEnd + 1;
    }

    nodeCount += 1;
    if (nodeCount > maxNodes) {
      throw new OfficeParseError(
        "malformed_xml",
        `XML document exceeds maximum node limit (${maxNodes}).`,
      );
    }
    if (sharedCounter !== undefined) {
      sharedCounter.count += 1;
      if (sharedCounter.count > sharedCounter.maxNodes) {
        throw new OfficeParseError(
          "malformed_xml",
          `Workbook XML exceeds maximum cumulative node limit (${sharedCounter.maxNodes}).`,
        );
      }
    }

    const node: MutableXmlNode = {
      tag,
      local: xmlLocalName(tag),
      attrs,
      children: [],
      textParts: [],
    };
    const parent = stack.at(-1);
    if (parent !== undefined) {
      parent.children.push(node);
    } else if (root === null) {
      root = node;
    }

    if (!selfClosing) {
      if (stack.length + 1 > maxDepth) {
        throw new OfficeParseError(
          "malformed_xml",
          `XML nesting exceeds maximum depth (${maxDepth}).`,
        );
      }
      stack.push(node);
    }

    pos = i;
  }

  if (root === null || stack.length !== 0) {
    throw new OfficeParseError("malformed_xml", "XML document is empty or has unclosed tags.");
  }
  return finalizeNode(root);
};

export const xmlChild = (node: XmlNode, localName: string): XmlNode | undefined =>
  node.children.find((c) => c.local === localName);

export const xmlChildren = (node: XmlNode, localName: string): ReadonlyArray<XmlNode> =>
  node.children.filter((c) => c.local === localName);

/**
 * Reads a namespaced OOXML relationship attribute (e.g. `r:id`, `r:embed`)
 * without being shadowed by an unprefixed `id="..."` numeric attribute on the
 * same element (such as `<p:sldId id="256" r:id="rId1"/>`).
 */
export const xmlNamespacedAttr = (node: XmlNode, localName: string): string | undefined => {
  const suffix = `:${localName}`;
  for (const [k, v] of Object.entries(node.attrs)) {
    if (k.endsWith(suffix)) {
      return v;
    }
  }
  return Object.hasOwn(node.attrs, localName) ? node.attrs[localName] : undefined;
};

export const xmlCollectText = (node: XmlNode): string => {
  const parts: Array<string> = [];
  const visit = (current: XmlNode) => {
    if (current.text.length > 0) {
      parts.push(current.text);
    }
    for (const child of current.children) {
      visit(child);
    }
  };
  visit(node);
  return parts.join("");
};

/** Resolves an OOXML relative target path inside a ZIP package safely (no `..` escape). */
export const resolveOoxmlTarget = (baseEntryPath: string, target: string): string | null => {
  if (target.length === 0 || /^[a-z]+:/i.test(target)) {
    return null;
  }
  const cleanTarget = target.replace(/^\/+/, "");
  const baseParts = target.startsWith("/") ? [] : baseEntryPath.split("/").slice(0, -1);
  for (const seg of cleanTarget.split("/")) {
    if (seg === "" || seg === ".") {
      continue;
    }
    if (seg === "..") {
      if (baseParts.length === 0) {
        return null;
      }
      baseParts.pop();
    } else {
      baseParts.push(seg);
    }
  }
  return baseParts.join("/");
};
