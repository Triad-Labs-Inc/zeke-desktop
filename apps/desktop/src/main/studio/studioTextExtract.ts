import { checkStudioBoardBody, studioBoardTexts } from "@zeke/doc-format/whiteboardFile";
import { isStudioBoardPath } from "@zeke/shared/studioBoards";
import { isStudioDocPath, studioDocBodyOf } from "@zeke/shared/studioDocs";
import { studioFileKindForPath } from "@zeke/shared/studioFileUrls";
import { closeSync, createReadStream } from "node:fs";
import path from "node:path";
import { openFileNoFollow } from "../../studio/fsHelpers.ts";
import { readPrivateDocSnapshot } from "./studioDocYjs.ts";
import { extractPdfTextBounded } from "./studioPdfText.ts";

/**
 * Bounded, symlink-safe (`O_NOFOLLOW`) plain-text extraction for Studio
 * library files indexed into `library_file_search_fts`.
 *
 * - Text-like formats (Markdown, CSV/TSV, JSON, XML, SVG source, source code,
 *   plain text) extract up to `studioMaxIndexChars` (256 KB) without blocking
 *   the event loop.
 * - PDFs extract bounded content-stream text via pure-TS `extractPdfTextBounded`
 *   (strictly off-thread when invoked via `studioIndexWorker.ts`, never
 *   importing `pdfjs-dist`).
 * - Private docs (`.doc.json`) extract their title and block text, off-thread
 *   too, never the base64 state they store. Private whiteboards
 *   (`.board.json`) extract their title and items' text, never what a card
 *   shows.
 * - Other binary formats return `""` so they remain searchable by filename and path.
 */

export const studioMaxIndexChars = 256 * 1024;
const maxRichSourceBytes = 32 * 1024 * 1024;

const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

const isNativeTextPath = (relativePath: string): boolean =>
  isStudioDocPath(relativePath) || isStudioBoardPath(relativePath);

export const isRichOffThreadIndexableFile = (relativePath: string, mimeType: string): boolean => {
  const ext = path.extname(relativePath).toLowerCase();
  return ext === ".pdf" || mimeType === "application/pdf" || isNativeTextPath(relativePath);
};

const docTextsOf = (value: unknown): ReadonlyArray<string> => {
  const body = studioDocBodyOf(value);
  return (body === null ? null : readPrivateDocSnapshot(body.snapshot))?.blockTexts ?? [];
};

const boardTextsOf = (body: unknown, assets: unknown): ReadonlyArray<string> => {
  const declared = Array.isArray(assets)
    ? assets.map((asset: unknown) =>
        typeof asset === "object" && asset !== null ? String(Reflect.get(asset, "assetId")) : "",
      )
    : [];
  const checked = checkStudioBoardBody(body, new Set(declared));
  return checked.ok ? studioBoardTexts(checked.body) : [];
};

/**
 * A private doc's or whiteboard's searchable text: its title and the text
 * of each block or item. `""` for a file that is neither.
 */
const extractNativeText = (bytes: Uint8Array): string => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8Decoder.decode(bytes));
  } catch {
    return "";
  }
  if (typeof parsed !== "object" || parsed === null) {
    return "";
  }
  const kind: unknown = Reflect.get(parsed, "kind");
  if (kind !== "doc" && kind !== "whiteboard") {
    return "";
  }
  const title: unknown = Reflect.get(parsed, "title");
  const body: unknown = Reflect.get(parsed, "body");
  const texts =
    kind === "doc" ? docTextsOf(body) : boardTextsOf(body, Reflect.get(parsed, "assets"));
  const parts = [typeof title === "string" ? title : "", ...texts];
  return parts
    .filter((part) => part.length > 0)
    .join("\n")
    .slice(0, studioMaxIndexChars);
};

const isIndexableTextFile = (relativePath: string, mimeType: string): boolean => {
  const kind = studioFileKindForPath(relativePath);
  const ext = path.extname(relativePath).toLowerCase();
  return (
    kind === "markdown" ||
    kind === "csv" ||
    kind === "code" ||
    kind === "text" ||
    ext === ".svg" ||
    mimeType.startsWith("text/") ||
    mimeType === "application/json" ||
    mimeType === "application/xml" ||
    mimeType === "image/svg+xml"
  );
};

const readFileNoFollowAsync = async (
  filePath: string,
  maxBytes: number,
  mode: "reject_if_larger" | "truncate_prefix",
  containmentRoot?: string,
): Promise<Uint8Array | null> => {
  let fd: number;
  try {
    const opened = openFileNoFollow(
      filePath,
      containmentRoot !== undefined ? { containmentRoot } : undefined,
    );
    fd = opened.fd;
    if (mode === "reject_if_larger" && opened.stat.size > maxBytes) {
      closeSync(fd);
      return null;
    }
  } catch {
    return null;
  }

  let stream: ReturnType<typeof createReadStream>;
  try {
    stream = createReadStream("", { fd, autoClose: true, highWaterMark: 64 * 1024 });
  } catch {
    try {
      closeSync(fd);
    } catch {
      // Already closed.
    }
    return null;
  }

  const chunks: Array<Uint8Array> = [];
  let total = 0;
  try {
    for await (const chunk of stream) {
      const buf: Uint8Array =
        chunk instanceof Uint8Array ? chunk : Buffer.from(String(chunk), "utf8");
      if (mode === "reject_if_larger") {
        total += buf.byteLength;
        if (total > maxBytes) {
          stream.destroy();
          return null;
        }
        chunks.push(buf);
      } else {
        const remaining = maxBytes - total;
        if (remaining <= 0) {
          stream.destroy();
          break;
        }
        if (buf.byteLength > remaining) {
          chunks.push(buf.subarray(0, remaining));
          total += remaining;
          stream.destroy();
          break;
        }
        chunks.push(buf);
        total += buf.byteLength;
      }
    }
  } catch {
    if (mode === "reject_if_larger") {
      return null;
    }
    // Ignore stream-destroy errors once the prefix budget has been reached.
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of chunks) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
};

export const extractIndexableTextAsync = async (
  filePath: string,
  relativePath: string,
  mimeType: string,
  containmentRoot?: string,
): Promise<string> => {
  if (isRichOffThreadIndexableFile(relativePath, mimeType)) {
    const bytes = await readFileNoFollowAsync(
      filePath,
      maxRichSourceBytes,
      "reject_if_larger",
      containmentRoot,
    );
    if (bytes === null) {
      return "";
    }
    return isNativeTextPath(relativePath)
      ? extractNativeText(bytes)
      : await extractPdfTextBounded(bytes, studioMaxIndexChars);
  }
  if (!isIndexableTextFile(relativePath, mimeType)) {
    return "";
  }
  const bytes = await readFileNoFollowAsync(
    filePath,
    studioMaxIndexChars,
    "truncate_prefix",
    containmentRoot,
  );
  return bytes === null ? "" : utf8Decoder.decode(bytes).slice(0, studioMaxIndexChars);
};
