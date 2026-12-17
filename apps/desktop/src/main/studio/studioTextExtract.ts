import { studioFileKindForPath } from "@zeke/shared/studioFileUrls";
import { closeSync, createReadStream } from "node:fs";
import { openFileNoFollow } from "../../studio/fsHelpers.ts";

/**
 * Bounded, symlink-safe (`O_NOFOLLOW`) plain-text extraction for Studio
 * library files indexed into `library_file_search_fts`.
 *
 * Text-like formats (Markdown, CSV/TSV, JSON, XML, source code, plain text)
 * extract up to `studioMaxIndexChars` (256 KB) without blocking the event loop;
 * binary formats return `""` so they remain searchable by filename and path.
 */

export const studioMaxIndexChars = 256 * 1024;

const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

const isIndexableTextFile = (relativePath: string, mimeType: string): boolean => {
  const kind = studioFileKindForPath(relativePath);
  return (
    kind === "markdown" ||
    kind === "csv" ||
    kind === "code" ||
    kind === "text" ||
    mimeType.startsWith("text/") ||
    mimeType === "application/json" ||
    mimeType === "application/xml"
  );
};

const readPrefixNoFollowAsync = async (
  filePath: string,
  maxBytes: number,
): Promise<Uint8Array | null> => {
  let fd: number;
  try {
    fd = openFileNoFollow(filePath).fd;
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
  } catch {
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
): Promise<string> => {
  if (!isIndexableTextFile(relativePath, mimeType)) {
    return "";
  }
  const bytes = await readPrefixNoFollowAsync(filePath, studioMaxIndexChars);
  return bytes === null ? "" : utf8Decoder.decode(bytes).slice(0, studioMaxIndexChars);
};
