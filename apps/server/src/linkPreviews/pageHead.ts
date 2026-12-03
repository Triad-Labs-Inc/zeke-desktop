/**
 * Reading what a preview needs from the start of a page's HTML: its
 * `<head>` metadata, and nothing else. A small scanner of our own rather
 * than a DOM library (none is both small and the same in the Worker and
 * in Node's tests; Cloudflare's `HTMLRewriter` exists only in the
 * Worker). It never runs anything and never builds a tree: it walks the
 * text once, front to back, finding each `<` with `indexOf`, so its time
 * is linear in the bytes read, whatever the page holds.
 *
 * Read: the Open Graph `og:title`, `og:description`, `og:site_name`,
 * `og:image` (or `og:image:url`, `og:image:secure_url`) with
 * `og:image:width` and `og:image:height`; the Twitter card's
 * `twitter:title`, `twitter:description` and `twitter:image` (or
 * `twitter:image:src`); `<meta name="description">`; the `<title>`; and
 * `<link rel="icon">` (or `apple-touch-icon`) of a kind the server can
 * serve ({@link mayServeIcon}: not one its `type` or its address's
 * extension says is ICO or SVG). The first of each wins.
 * The scan stops at `</head>`, at `<body`, or at the end of what was read.
 * Comments, `<script>`, `<style>`, `<noscript>`, `<template>` and
 * `<textarea>` are skipped whole. Values are returned as written (raw);
 * `linkPreviews.ts` decodes and cleans them.
 */

/** What a page's head says, raw. */
export interface PageHead {
  readonly title?: string;
  readonly description?: string;
  readonly siteName?: string;
  readonly image?: string;
  readonly imageWidth?: string;
  readonly imageHeight?: string;
  readonly icon?: string;
}

/** `text` with only ASCII letters in lower case, so it keeps its length and every index. */
const asciiLower = (text: string) => {
  let out = "";
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 65 && code <= 90) {
      out += text.slice(start, index) + String.fromCharCode(code + 32);
      start = index + 1;
    }
  }
  return out + text.slice(start);
};

const isNameCharacter = (code: number) =>
  (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code === 45 || code === 58;

const isSpace = (code: number) =>
  code === 32 || code === 9 || code === 10 || code === 12 || code === 13;

/** Icon types the picture route never serves (only PNG, JPEG, GIF and WebP by their bytes). */
const unservedIconTypes = new Set(["image/x-icon", "image/vnd.microsoft.icon", "image/svg+xml"]);

/**
 * Whether an icon may be one the picture route serves: not one its
 * `type` or its address's extension says is ICO or SVG. An address that
 * says nothing (`/icon?v=2`) is tried: when its bytes are of no served
 * kind, the picture route answers the one 404 and the window falls back
 * to the site's initial.
 */
export const mayServeIcon = (href: string, type: string | undefined) => {
  if (type !== undefined && unservedIconTypes.has(type.trim().toLowerCase())) {
    return false;
  }
  const path = href.split(/[?#]/, 1)[0]!.toLowerCase();
  return !path.endsWith(".ico") && !path.endsWith(".svg");
};

/** Elements whose content is skipped whole: never metadata, possibly a script. */
const skippedElements = new Set(["script", "style", "noscript", "template", "textarea"]);

/** Which `<meta>` key fills which part of the head, in order of preference per part. */
const metaKeys: ReadonlyArray<readonly [string, keyof PageHead]> = [
  ["og:title", "title"],
  ["twitter:title", "title"],
  ["og:description", "description"],
  ["twitter:description", "description"],
  ["description", "description"],
  ["og:site_name", "siteName"],
  ["og:image", "image"],
  ["og:image:url", "image"],
  ["og:image:secure_url", "image"],
  ["twitter:image", "image"],
  ["twitter:image:src", "image"],
  ["og:image:width", "imageWidth"],
  ["og:image:height", "imageHeight"],
];

/** How preferred a key is for its part: a lower rank wins over what an earlier tag gave. */
const metaRank = new Map(metaKeys.map(([key], index) => [key, index]));
const metaPart = new Map(metaKeys);

/** A tag's attributes, read from just after its name; and where the tag ends (after `>`). */
const readAttributes = (
  html: string,
  lower: string,
  from: number,
): { readonly attributes: Map<string, string>; readonly end: number } => {
  const attributes = new Map<string, string>();
  let index = from;
  const length = html.length;
  while (index < length) {
    const code = html.charCodeAt(index);
    if (code === 62 /* > */) {
      return { attributes, end: index + 1 };
    }
    if (isSpace(code) || code === 47 /* / */) {
      index += 1;
      continue;
    }
    // A name: up to a space, `=`, `>` or `/`.
    const nameStart = index;
    while (index < length) {
      const c = html.charCodeAt(index);
      if (isSpace(c) || c === 61 || c === 62 || c === 47) {
        break;
      }
      index += 1;
    }
    const name = lower.slice(nameStart, index);
    while (index < length && isSpace(html.charCodeAt(index))) {
      index += 1;
    }
    let value = "";
    if (html.charCodeAt(index) === 61 /* = */) {
      index += 1;
      while (index < length && isSpace(html.charCodeAt(index))) {
        index += 1;
      }
      const quote = html[index];
      if (quote === '"' || quote === "'") {
        const close = html.indexOf(quote, index + 1);
        if (close < 0) {
          // An attribute never closed: the rest of the text is broken.
          return { attributes, end: length };
        }
        value = html.slice(index + 1, close);
        index = close + 1;
      } else {
        const valueStart = index;
        while (index < length) {
          const c = html.charCodeAt(index);
          if (isSpace(c) || c === 62) {
            break;
          }
          index += 1;
        }
        value = html.slice(valueStart, index);
      }
    }
    if (name !== "" && !attributes.has(name)) {
      attributes.set(name, value);
    }
  }
  return { attributes, end: length };
};

/** Reads the head of `html` (see the top of this file). */
export const readPageHead = (html: string): PageHead => {
  const lower = asciiLower(html);
  const length = html.length;
  const head: { -readonly [K in keyof PageHead]: PageHead[K] } = {};
  const ranks = new Map<keyof PageHead, number>();
  let iconRank = Number.POSITIVE_INFINITY;
  let index = 0;
  while (index < length) {
    const open = html.indexOf("<", index);
    if (open < 0) {
      break;
    }
    if (lower.startsWith("<!--", open)) {
      const close = html.indexOf("-->", open + 4);
      index = close < 0 ? length : close + 3;
      continue;
    }
    const next = html.charCodeAt(open + 1);
    if (next === 33 /* ! */ || next === 63 /* ? */) {
      const close = html.indexOf(">", open + 2);
      index = close < 0 ? length : close + 1;
      continue;
    }
    const closing = next === 47; /* / */
    const nameStart = open + (closing ? 2 : 1);
    let nameEnd = nameStart;
    while (nameEnd < length && isNameCharacter(lower.charCodeAt(nameEnd))) {
      nameEnd += 1;
    }
    if (nameEnd === nameStart) {
      index = open + 1;
      continue;
    }
    const name = lower.slice(nameStart, nameEnd);
    if (closing) {
      if (name === "head") {
        break;
      }
      const close = html.indexOf(">", nameEnd);
      index = close < 0 ? length : close + 1;
      continue;
    }
    if (name === "body") {
      break;
    }
    const { attributes, end } = readAttributes(html, lower, nameEnd);
    index = end;
    if (skippedElements.has(name) || name === "title") {
      const closeAt = lower.indexOf(`</${name}`, end);
      if (name === "title" && head.title === undefined && !ranks.has("title")) {
        head.title = html.slice(end, closeAt < 0 ? length : closeAt);
        ranks.set("title", Number.POSITIVE_INFINITY);
      }
      if (closeAt < 0) {
        break;
      }
      const close = html.indexOf(">", closeAt);
      index = close < 0 ? length : close + 1;
      continue;
    }
    if (name === "meta") {
      const key = (attributes.get("property") ?? attributes.get("name") ?? "").toLowerCase();
      const part = metaPart.get(key);
      const content = attributes.get("content");
      const rank = metaRank.get(key);
      if (
        part !== undefined &&
        rank !== undefined &&
        content !== undefined &&
        content.trim() !== ""
      ) {
        if (rank < (ranks.get(part) ?? Number.POSITIVE_INFINITY)) {
          head[part] = content;
          ranks.set(part, rank);
        }
      }
      continue;
    }
    if (name === "link") {
      const rel = (attributes.get("rel") ?? "").toLowerCase().split(/[ \t\n\f\r]+/);
      const href = attributes.get("href");
      const rank = rel.includes("icon") ? 0 : rel.includes("apple-touch-icon") ? 1 : undefined;
      if (
        rank !== undefined &&
        href !== undefined &&
        href.trim() !== "" &&
        rank < iconRank &&
        mayServeIcon(href.trim(), attributes.get("type"))
      ) {
        head.icon = href;
        iconRank = rank;
      }
    }
  }
  return head;
};

/** The `charset` parameter of a `content-type` value, or `undefined`. */
export const charsetOfContentType = (value: string | null | undefined): string | undefined => {
  if (value === null || value === undefined) {
    return undefined;
  }
  const found = /;\s*charset\s*=\s*(?:"([^"]*)"|([^;\s]+))/i.exec(value);
  const charset = found?.[1] ?? found?.[2];
  return charset === undefined || charset.trim() === "" ? undefined : charset.trim();
};

/** `bytes` as text with one character per byte: enough to find ASCII markup in any ASCII-compatible encoding. */
const byteText = (bytes: Uint8Array) => {
  let text = "";
  for (let start = 0; start < bytes.length; start += 8192) {
    text += String.fromCharCode(...bytes.subarray(start, start + 8192));
  }
  return text;
};

/** How far {@link metaCharsetOf} looks: HTML's prescan reads the first 1024 bytes. */
const prescanBytes = 1024;

/**
 * The encoding a page names for itself in its first 1024 bytes, as HTML's
 * prescan looks for it: a `<meta charset="…">`, or a
 * `<meta http-equiv="content-type" content="…; charset=…">`, comments
 * skipped; the label as written, or `undefined`. A small scan of its own,
 * so the head is parsed once, after it is decoded.
 */
export const metaCharsetOf = (bytes: Uint8Array): string | undefined => {
  const text = asciiLower(byteText(bytes.subarray(0, prescanBytes))).replace(
    /<!--[\s\S]*?(?:-->|$)/g,
    "",
  );
  for (const [tag] of text.matchAll(/<meta[\s/][^>]*>?/g)) {
    const charset = /[\s/]charset\s*=\s*["']?\s*([^"'\s;>/]+)/.exec(tag)?.[1];
    if (charset !== undefined) {
      return charset;
    }
    if (/http-equiv\s*=\s*["']?\s*content-type/.test(tag)) {
      const content = /content\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/.exec(tag);
      const inContent = charsetOfContentType(content?.[1] ?? content?.[2] ?? content?.[3]);
      if (inContent !== undefined) {
        return inContent;
      }
    }
  }
  return undefined;
};

/**
 * A decoder for `label`, or `undefined` when the runtime knows no such
 * encoding (`TextDecoder` throws a `RangeError`) or it is a UTF-16 label
 * read from the page itself, which HTML reads as UTF-8 (a page that names
 * UTF-16 in ASCII bytes is not UTF-16).
 */
const decoderFor = (label: string | undefined, fromPage: boolean) => {
  if (label === undefined) {
    return undefined;
  }
  try {
    const decoder = new TextDecoder(label);
    return fromPage && decoder.encoding.startsWith("utf-16") ? undefined : decoder;
  } catch {
    return undefined;
  }
};

/**
 * Decodes the bytes of a page's head as the page says, never throwing: a
 * byte order mark first, then the answer's `content-type` charset
 * (`headerCharset`), then the head's own `<meta charset>` or
 * `http-equiv` in its first 1024 bytes ({@link metaCharsetOf}), else
 * UTF-8. A label the runtime does not know is passed over. Bytes that do
 * not decode become U+FFFD.
 */
export const decodeHead = (bytes: Uint8Array, headerCharset?: string): string => {
  const [b0, b1, b2] = bytes;
  const bom =
    b0 === 0xef && b1 === 0xbb && b2 === 0xbf
      ? "utf-8"
      : b0 === 0xfe && b1 === 0xff
        ? "utf-16be"
        : b0 === 0xff && b1 === 0xfe
          ? "utf-16le"
          : undefined;
  const decoder =
    decoderFor(bom, false) ??
    decoderFor(headerCharset, false) ??
    decoderFor(metaCharsetOf(bytes), true) ??
    new TextDecoder("utf-8");
  try {
    return decoder.decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
};

/**
 * Reads the start of a page's body, at most `maxBytes` bytes, and stops
 * (cancelling the rest) once `</head` or `<body` has been read:
 * everything a preview needs is before it. Then decodes it
 * ({@link decodeHead}, with the answer's `content-type` charset,
 * `headerCharset`). Never holds more than `maxBytes` bytes; a page cut
 * off at the bound is read as far as it got. `signal`, aborted, cancels
 * the read.
 */
export const readHeadText = async (
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  signal?: AbortSignal,
  headerCharset?: string,
): Promise<string> => {
  const reader = body.getReader();
  // A time limit that runs out cancels the read, and the fetch's body.
  signal?.addEventListener("abort", () => void reader.cancel().catch(() => undefined), {
    once: true,
  });
  const chunks: Array<Uint8Array> = [];
  let received = 0;
  // The last bytes already read, so a marker split across chunks is found.
  let carried = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      const room = maxBytes - received;
      const chunk = value.byteLength > room ? value.subarray(0, room) : value;
      received += chunk.byteLength;
      chunks.push(chunk);
      const seen = asciiLower(carried + byteText(chunk));
      carried = seen.slice(-6);
      if (seen.includes("</head") || seen.includes("<body") || received >= maxBytes) {
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return decodeHead(bytes, headerCharset);
};
