/**
 * Strict, zero-dependency ZIP archive reader for OOXML (`.pptx`, `.xlsx`)
 * designed to run inside a network-blocked `blob:` Web Worker.
 *
 * Security invariants:
 * - Enforces input archive size cap, entry count cap, per-entry uncompressed
 *   byte cap, and total cumulative uncompressed byte cap BEFORE returning bytes.
 * - Counts ACTUAL decompressed bytes while streaming through
 *   `DecompressionStream("deflate-raw")` with chunked backpressure, so zip bombs
 *   with forged headers abort immediately without exhausting memory.
 * - Rejects encrypted entries, unsupported compression methods, path traversal
 *   (`..`, leading `/`, NUL bytes), and duplicate entry names.
 */

export type OfficeParseErrorCode =
  | "archive_too_large"
  | "too_many_entries"
  | "uncompressed_cap"
  | "malformed_zip"
  | "malformed_xml"
  | "xxe_rejected"
  | "unsupported_format"
  | "worker_refused"
  | "worker_failed"
  | "timeout";

export class OfficeParseError extends Error {
  readonly code: OfficeParseErrorCode;
  constructor(code: OfficeParseErrorCode, message: string) {
    super(message);
    this.name = "OfficeParseError";
    this.code = code;
  }
}

/** Whether a file was refused for its size, once open or packed, rather than for being broken. */
export const isOfficeLimit = ({ code, message }: OfficeParseError) =>
  code === "archive_too_large" ||
  code === "too_many_entries" ||
  code === "uncompressed_cap" ||
  // Of its XML: too many parts, or too deep.
  (code === "malformed_xml" && message.includes("maximum"));

export interface ZipSecurityLimits {
  readonly maxArchiveBytes: number;
  readonly maxEntryCount: number;
  readonly maxEntryUncompressedBytes: number;
  readonly maxTotalUncompressedBytes: number;
}

export const defaultZipSecurityLimits: ZipSecurityLimits = {
  maxArchiveBytes: 32 * 1024 * 1024,
  maxEntryCount: 512,
  maxEntryUncompressedBytes: 16 * 1024 * 1024,
  maxTotalUncompressedBytes: 48 * 1024 * 1024,
};

export interface ZipEntryMeta {
  readonly name: string;
  readonly compressionMethod: number;
  readonly compressedSize: number;
  readonly declaredUncompressedSize: number;
  readonly localHeaderOffset: number;
}

export interface SafeZipArchive {
  readonly entries: ReadonlyMap<string, ZipEntryMeta>;
  readEntryBytes(entryName: string, maxBytes?: number): Promise<Uint8Array>;
  readEntryText(entryName: string, maxBytes?: number): Promise<string>;
}

const eocdSignature = 0x06054b50;
const centralDirSignature = 0x02014b50;
const localHeaderSignature = 0x04034b50;
const maxEocdCommentBytes = 65_535;
const deflateFeedChunkBytes = 16 * 1024;
const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

const normalizeZipPath = (raw: string): string => {
  if (raw.length === 0 || raw.includes("\0") || raw.includes("\\")) {
    throw new OfficeParseError("malformed_zip", "Archive contains an invalid entry path.");
  }
  const stripped = raw.startsWith("./") ? raw.slice(2) : raw;
  if (stripped.startsWith("/")) {
    throw new OfficeParseError("malformed_zip", "Archive contains an absolute entry path.");
  }
  const segments = stripped.split("/");
  for (const segment of segments) {
    if (segment === "..") {
      throw new OfficeParseError("malformed_zip", "Archive contains a path traversal entry.");
    }
  }
  return stripped;
};

const findEndOfCentralDirectory = (view: DataView, byteLength: number): number => {
  if (byteLength < 22) {
    throw new OfficeParseError("malformed_zip", "File is not a valid ZIP archive.");
  }
  const minOffset = Math.max(0, byteLength - 22 - maxEocdCommentBytes);
  for (let offset = byteLength - 22; offset >= minOffset; offset -= 1) {
    if (view.getUint32(offset, true) === eocdSignature) {
      const commentLength = view.getUint16(offset + 20, true);
      if (offset + 22 + commentLength === byteLength) {
        return offset;
      }
    }
  }
  throw new OfficeParseError("malformed_zip", "ZIP end-of-central-directory record not found.");
};

const inflateRawBounded = async (
  compressed: Uint8Array,
  maxBytes: number,
  onDecompressedChunk: (byteLength: number) => void,
): Promise<Uint8Array> => {
  if (typeof DecompressionStream !== "function") {
    throw new OfficeParseError(
      "unsupported_format",
      "Streaming decompression is unavailable in this environment.",
    );
  }

  let cursor = 0;
  const source = new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      if (cursor >= compressed.byteLength) {
        controller.close();
        return;
      }
      const nextEnd = Math.min(cursor + deflateFeedChunkBytes, compressed.byteLength);
      const slice = new Uint8Array(nextEnd - cursor);
      slice.set(compressed.subarray(cursor, nextEnd));
      controller.enqueue(slice);
      cursor = nextEnd;
    },
  });

  const ds = new DecompressionStream("deflate-raw");
  const reader = source.pipeThrough(ds).getReader();
  const chunks: Array<Uint8Array> = [];
  let total = 0;

  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) {
        break;
      }
      const chunk: unknown = result.value;
      if (!(chunk instanceof Uint8Array) || chunk.byteLength === 0) {
        continue;
      }
      total += chunk.byteLength;
      onDecompressedChunk(chunk.byteLength);
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new OfficeParseError(
          "uncompressed_cap",
          "Archive entry exceeds the safe decompressed preview limit.",
        );
      }
      chunks.push(chunk);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    if (error instanceof OfficeParseError) {
      throw error;
    }
    throw new OfficeParseError("malformed_zip", "Archive entry failed deflate decompression.");
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

/**
 * Opens an OOXML ZIP archive in memory and indexes its central directory under
 * strict entry-count and byte-size limits.
 */
export const openSafeZip = (
  archiveBytes: Uint8Array,
  limits: ZipSecurityLimits = defaultZipSecurityLimits,
): SafeZipArchive => {
  if (archiveBytes.byteLength > limits.maxArchiveBytes) {
    throw new OfficeParseError(
      "archive_too_large",
      "File exceeds the maximum archive size allowed for inline preview.",
    );
  }
  const view = new DataView(archiveBytes.buffer, archiveBytes.byteOffset, archiveBytes.byteLength);
  const eocdOffset = findEndOfCentralDirectory(view, archiveBytes.byteLength);
  const diskNumber = view.getUint16(eocdOffset + 4, true);
  const startDisk = view.getUint16(eocdOffset + 6, true);
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const centralDirSize = view.getUint32(eocdOffset + 12, true);
  const centralDirOffset = view.getUint32(eocdOffset + 16, true);

  if (
    diskNumber !== 0 ||
    startDisk !== 0 ||
    totalEntries === 0xffff ||
    centralDirSize === 0xffffffff ||
    centralDirOffset === 0xffffffff
  ) {
    throw new OfficeParseError(
      "unsupported_format",
      "Multi-disk and ZIP64 archives are not supported for inline preview.",
    );
  }
  if (totalEntries > limits.maxEntryCount) {
    throw new OfficeParseError(
      "too_many_entries",
      `Archive contains too many entries (limit ${limits.maxEntryCount}).`,
    );
  }
  if (centralDirOffset + centralDirSize > eocdOffset) {
    throw new OfficeParseError("malformed_zip", "ZIP central directory extends past end of file.");
  }

  const entries = new Map<string, ZipEntryMeta>();
  let pos = centralDirOffset;
  let declaredTotalUncompressed = 0;

  for (let i = 0; i < totalEntries; i += 1) {
    if (pos + 46 > centralDirOffset + centralDirSize) {
      throw new OfficeParseError("malformed_zip", "Truncated ZIP central directory header.");
    }
    if (view.getUint32(pos, true) !== centralDirSignature) {
      throw new OfficeParseError("malformed_zip", "Invalid ZIP central directory signature.");
    }
    const flags = view.getUint16(pos + 8, true);
    if ((flags & 0x01) !== 0) {
      throw new OfficeParseError(
        "unsupported_format",
        "Password-protected or encrypted archives cannot be previewed.",
      );
    }
    const compressionMethod = view.getUint16(pos + 10, true);
    const compressedSize = view.getUint32(pos + 20, true);
    const declaredUncompressedSize = view.getUint32(pos + 24, true);
    const fileNameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localHeaderOffset = view.getUint32(pos + 42, true);

    if (pos + 46 + fileNameLen + extraLen + commentLen > centralDirOffset + centralDirSize) {
      throw new OfficeParseError("malformed_zip", "ZIP entry metadata exceeds central directory.");
    }
    const rawName = utf8Decoder.decode(archiveBytes.subarray(pos + 46, pos + 46 + fileNameLen));
    const name = normalizeZipPath(rawName);
    pos += 46 + fileNameLen + extraLen + commentLen;

    if (name.endsWith("/")) {
      continue;
    }
    if (compressionMethod !== 0 && compressionMethod !== 8) {
      throw new OfficeParseError(
        "unsupported_format",
        `Unsupported ZIP compression method (${compressionMethod}).`,
      );
    }
    if (declaredUncompressedSize > limits.maxEntryUncompressedBytes) {
      throw new OfficeParseError(
        "uncompressed_cap",
        "Archive entry exceeds the safe decompressed preview limit.",
      );
    }
    declaredTotalUncompressed += declaredUncompressedSize;
    if (declaredTotalUncompressed > limits.maxTotalUncompressedBytes) {
      throw new OfficeParseError(
        "uncompressed_cap",
        "Archive total decompressed size exceeds the safe preview limit.",
      );
    }
    if (entries.has(name)) {
      throw new OfficeParseError("malformed_zip", "Archive contains duplicate entry names.");
    }
    entries.set(name, {
      name,
      compressionMethod,
      compressedSize,
      declaredUncompressedSize,
      localHeaderOffset,
    });
  }

  let actualTotalDecompressed = 0;

  const readEntryBytes = async (entryName: string, maxBytes?: number): Promise<Uint8Array> => {
    const entry = entries.get(entryName);
    if (entry === undefined) {
      throw new OfficeParseError("malformed_zip", `Missing archive entry: ${entryName}`);
    }
    const localOffset = entry.localHeaderOffset;
    if (localOffset + 30 > archiveBytes.byteLength) {
      throw new OfficeParseError("malformed_zip", "Truncated ZIP local file header.");
    }
    if (view.getUint32(localOffset, true) !== localHeaderSignature) {
      throw new OfficeParseError("malformed_zip", "Invalid ZIP local file header signature.");
    }
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > archiveBytes.byteLength) {
      throw new OfficeParseError("malformed_zip", "ZIP entry payload extends past end of file.");
    }

    const remainingBudget = limits.maxTotalUncompressedBytes - actualTotalDecompressed;
    const effectiveLimit = Math.min(
      limits.maxEntryUncompressedBytes,
      remainingBudget,
      maxBytes ?? limits.maxEntryUncompressedBytes,
    );
    if (effectiveLimit < 0) {
      throw new OfficeParseError(
        "uncompressed_cap",
        "Archive total decompressed size exceeds the safe preview limit.",
      );
    }

    const payload = archiveBytes.subarray(dataStart, dataEnd);
    let bytes: Uint8Array;
    if (entry.compressionMethod === 0) {
      if (payload.byteLength > effectiveLimit) {
        throw new OfficeParseError(
          "uncompressed_cap",
          "Archive entry exceeds the safe decompressed preview limit.",
        );
      }
      actualTotalDecompressed += payload.byteLength;
      if (actualTotalDecompressed > limits.maxTotalUncompressedBytes) {
        throw new OfficeParseError(
          "uncompressed_cap",
          "Archive total decompressed size exceeds the safe preview limit.",
        );
      }
      bytes = payload.slice();
    } else {
      // Charge every inflated chunk incrementally so aborted zip-bomb reads
      // still count toward the archive-wide decompression ceiling.
      bytes = await inflateRawBounded(payload, effectiveLimit, (chunkBytes) => {
        actualTotalDecompressed += chunkBytes;
        if (actualTotalDecompressed > limits.maxTotalUncompressedBytes) {
          throw new OfficeParseError(
            "uncompressed_cap",
            "Archive total decompressed size exceeds the safe preview limit.",
          );
        }
      });
    }
    return bytes;
  };

  const readEntryText = async (entryName: string, maxBytes?: number): Promise<string> => {
    const bytes = await readEntryBytes(entryName, maxBytes);
    return utf8Decoder.decode(bytes);
  };

  return { entries, readEntryBytes, readEntryText };
};
