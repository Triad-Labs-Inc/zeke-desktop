import { studioArtifactKindForPath } from "@zeke/shared/studioFileUrls";
import { closeSync, createReadStream } from "node:fs";
import path from "node:path";
import { parsePptxDeck } from "../../office/parsePptx.ts";
import { parseXlsxWorkbook } from "../../office/parseXlsx.ts";
import { openFileNoFollow } from "./studioPathContainment.ts";
import { extractPdfTextBounded } from "./studioPdfText.ts";

/**
 * Pure bounded text extraction for Studio deliverables (`.pptx`, `.xlsx`,
 * `.pdf`, Markdown, CSV/TSV, code, and plain text up to 256 KB).
 *
 * Executed outside Electron's main thread inside `studioIndexWorker.ts`
 * (Electron `utilityProcess.fork` in Electron builds; `node:worker_threads`
 * in plain Node / Vitest) so heavy XML/ZIP/PDF parsing never blocks Electron's
 * main process event loop or IPC responsiveness.
 */

export const studioMaxIndexChars = 256 * 1024;
const maxRichSourceBytes = 32 * 1024 * 1024;

const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

const readFileNoFollowAsync = async (
  filePath: string,
  maxBytes: number,
  mode: "reject_if_larger" | "truncate_prefix",
): Promise<Uint8Array | null> => {
  let fd: number;
  try {
    const opened = openFileNoFollow(filePath);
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
    // Ignore stream destroy errors once prefix budget is met.
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of chunks) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
};

const extractXlsxIndexText = async (bytes: Uint8Array, maxChars: number): Promise<string> => {
  try {
    const workbook = await parseXlsxWorkbook(bytes, { maxCellsTotal: 50_000 });
    const parts: Array<string> = [];
    let remaining = maxChars;
    for (const sheet of workbook.sheets) {
      if (remaining <= 0) {
        break;
      }
      if (sheet.name.length > 0) {
        const piece = sheet.name.slice(0, remaining);
        parts.push(piece);
        remaining -= piece.length + 1;
      }
      for (const cell of sheet.cells) {
        if (remaining <= 0) {
          break;
        }
        const value = cell.display.trim();
        if (value.length === 0) {
          continue;
        }
        const piece = value.slice(0, remaining);
        parts.push(piece);
        remaining -= piece.length + 1;
      }
    }
    return parts.join(" ").slice(0, maxChars);
  } catch {
    return "";
  }
};

const extractPptxIndexText = async (bytes: Uint8Array, maxChars: number): Promise<string> => {
  try {
    const deck = await parsePptxDeck(bytes, { includeMedia: false });
    const parts: Array<string> = [];
    let remaining = maxChars;

    const pushText = (raw: string) => {
      if (remaining <= 0) {
        return;
      }
      const trimmed = raw.trim();
      if (trimmed.length === 0) {
        return;
      }
      const piece = trimmed.slice(0, remaining);
      parts.push(piece);
      remaining -= piece.length + 1;
    };

    for (const slide of deck.slides) {
      if (remaining <= 0) {
        break;
      }
      for (const element of slide.elements) {
        if (remaining <= 0) {
          break;
        }
        if (element.kind === "text") {
          for (const paragraph of element.paragraphs) {
            pushText(paragraph.runs.map((r) => r.text).join(""));
          }
        } else if (element.kind === "table") {
          for (const row of element.rows) {
            pushText(row.join(" "));
          }
        } else if (element.kind === "image" && element.alt.length > 0) {
          pushText(element.alt);
        }
      }
      if (slide.notes.length > 0) {
        pushText(slide.notes);
      }
    }

    return parts.join("\n").slice(0, maxChars);
  } catch {
    return "";
  }
};

/**
 * Extracts up to `studioMaxIndexChars` (256 KB) of searchable plain text from a
 * snapshotted Studio artifact (`.pptx`, `.xlsx`, `.pdf`, Markdown, CSV, code, or text).
 */
export const extractArtifactIndexText = async (
  snapshotPath: string,
  relativePath: string,
  mimeType: string,
): Promise<string> => {
  const ext = path.extname(relativePath).toLowerCase();
  const kind = studioArtifactKindForPath(relativePath);

  if (ext === ".xlsx") {
    const bytes = await readFileNoFollowAsync(snapshotPath, maxRichSourceBytes, "reject_if_larger");
    return bytes === null ? "" : await extractXlsxIndexText(bytes, studioMaxIndexChars);
  }

  if (ext === ".pptx") {
    const bytes = await readFileNoFollowAsync(snapshotPath, maxRichSourceBytes, "reject_if_larger");
    return bytes === null ? "" : await extractPptxIndexText(bytes, studioMaxIndexChars);
  }

  if (ext === ".pdf" || mimeType === "application/pdf") {
    const bytes = await readFileNoFollowAsync(snapshotPath, maxRichSourceBytes, "reject_if_larger");
    return bytes === null ? "" : await extractPdfTextBounded(bytes, studioMaxIndexChars);
  }

  if (
    kind === "markdown" ||
    kind === "csv" ||
    kind === "code" ||
    kind === "text" ||
    mimeType.startsWith("text/") ||
    mimeType === "application/json" ||
    mimeType === "application/xml"
  ) {
    const bytes = await readFileNoFollowAsync(snapshotPath, studioMaxIndexChars, "truncate_prefix");
    return bytes === null ? "" : utf8Decoder.decode(bytes).slice(0, studioMaxIndexChars);
  }

  // Binary / image files still get indexed by `displayName` + `relativePath`.
  return "";
};
