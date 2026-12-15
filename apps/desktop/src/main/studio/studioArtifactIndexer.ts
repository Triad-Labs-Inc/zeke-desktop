import { type StudioArtifact, type StudioArtifactVersion, type StudioScope } from "@zeke/shared";
import { studioArtifactKindForPath } from "@zeke/shared/studioFileUrls";
import { Effect, type Scope } from "effect";
import { closeSync, createReadStream } from "node:fs";
import path from "node:path";
import { parsePptxDeck } from "../../office/parsePptx.ts";
import { parseXlsxWorkbook } from "../../office/parseXlsx.ts";
import type { StudioStoreService } from "./store/StudioStore.ts";
import type { StudioDirectoriesService } from "./StudioDirectories.ts";
import { assertContainedPath, openFileNoFollow } from "./studioPathContainment.ts";
import { extractPdfTextBounded } from "./studioPdfText.ts";
import { scopeKeyOf } from "./studioProjection.ts";

/**
 * Off-thread bounded text extraction & FTS5 indexing for Studio deliverables.
 *
 * Security & responsiveness invariants:
 * - Reads only contained regular snapshot files (`assertContainedPath(..., { rejectSymlinks: true })`
 *   + `O_NOFOLLOW`), strictly bounded in both raw file size and extracted text (`256 KB`).
 * - Executes asynchronously outside the UI path in a coalesced background fiber
 *   scoped to `serviceScope` (`Effect.forkIn`), yielding between files so run
 *   completion and rendering stay smooth and teardown interrupts cleanly.
 * - Checks `isScopeOpen` synchronously immediately before `store.indexArtifactSearch`,
 *   cancels pending jobs immediately on chat deletion or scope close, and relies on
 *   `StudioStore.indexArtifactSearch`'s transactional `deleted_at IS NULL` guard so
 *   deleted chats never reappear in `artifact_search_fts`.
 */

export const studioMaxIndexChars = 256 * 1024;
const maxRichSourceBytes = 32 * 1024 * 1024;
const maxQueuedIndexJobs = 2_000;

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

interface QueuedIndexJob {
  readonly scope: StudioScope;
  readonly scopeKey: string;
  readonly artifact: StudioArtifact;
  readonly version: StudioArtifactVersion;
  readonly token: symbol;
}

export interface StudioArtifactIndexer {
  readonly enqueue: (
    scope: StudioScope,
    artifact: StudioArtifact,
    version: StudioArtifactVersion,
  ) => void;
  readonly enqueueVersions: (
    scope: StudioScope,
    entries: ReadonlyArray<{
      readonly artifact: StudioArtifact;
      readonly version: StudioArtifactVersion;
    }>,
  ) => void;
  readonly enqueueBackfill: (scope: StudioScope) => Effect.Effect<void>;
  readonly cancelChat: (scopeKey: string, chatId: string) => void;
  readonly cancelScope: (scopeKey: string) => void;
  readonly dispose: () => void;
  readonly whenIdle: () => Promise<void>;
}

const yieldTurn = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

const jobKey = (scopeKey: string, artifactId: string) => `${scopeKey}:${artifactId}`;

export const makeStudioArtifactIndexer = (deps: {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly serviceScope: Scope.Scope;
  readonly isScopeOpen: (scopeKey: string) => boolean;
  readonly runFork: (effect: Effect.Effect<void>) => void;
}): StudioArtifactIndexer => {
  const { store, directories, serviceScope, isScopeOpen, runFork } = deps;
  const queue = new Map<string, QueuedIndexJob>();
  const activeTokens = new Map<string, symbol>();
  const idleWaiters: Array<() => void> = [];
  let inFlightJob: {
    readonly key: string;
    readonly scopeKey: string;
    readonly chatId: string;
  } | null = null;
  let running = false;
  let disposed = false;

  const notifyIdleIfDone = () => {
    if (!running && queue.size === 0) {
      for (const resolve of idleWaiters.splice(0)) {
        resolve();
      }
    }
  };

  const processOne = (job: QueuedIndexJob): Effect.Effect<void> =>
    Effect.gen(function* () {
      const key = jobKey(job.scopeKey, job.artifact.artifactId);
      if (disposed || activeTokens.get(key) !== job.token || !isScopeOpen(job.scopeKey)) {
        return;
      }

      let verifiedPath: string;
      try {
        const chatPaths = directories.chatPaths(job.scope, job.artifact.chatId);
        verifiedPath = assertContainedPath(chatPaths.versionsDir, job.version.snapshotPath, {
          rejectSymlinks: true,
        });
      } catch {
        return;
      }

      const extracted = yield* Effect.promise(() =>
        extractArtifactIndexText(verifiedPath, job.artifact.relativePath, job.artifact.mimeType),
      );

      // Re-verify scope & cancellation synchronously immediately before writing to SQLite
      // so a closed scope is never re-opened on disk after sign-out or workspace switch.
      if (disposed || activeTokens.get(key) !== job.token || !isScopeOpen(job.scopeKey)) {
        return;
      }

      yield* store
        .indexArtifactSearch(job.scope, {
          artifactId: job.artifact.artifactId,
          chatId: job.artifact.chatId,
          displayName: job.artifact.displayName,
          relativePath: job.artifact.relativePath,
          content: extracted,
        })
        .pipe(Effect.ignore);
    });

  const drainQueue: Effect.Effect<void> = Effect.gen(function* () {
    while (queue.size > 0) {
      if (disposed) {
        break;
      }
      const nextEntry = queue.entries().next().value;
      if (nextEntry === undefined) {
        break;
      }
      const [key, job] = nextEntry;
      queue.delete(key);
      inFlightJob = { key, scopeKey: job.scopeKey, chatId: job.artifact.chatId };
      yield* processOne(job).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            inFlightJob = null;
            if (activeTokens.get(key) === job.token) {
              activeTokens.delete(key);
            }
          }),
        ),
      );
      if (!disposed && queue.size > 0) {
        yield* Effect.promise(yieldTurn);
      }
    }
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        running = false;
        inFlightJob = null;
        if (!disposed && queue.size > 0) {
          pump();
        } else {
          notifyIdleIfDone();
        }
      }),
    ),
  );

  const pump = () => {
    if (running || disposed || queue.size === 0) {
      notifyIdleIfDone();
      return;
    }
    running = true;
    runFork(Effect.forkIn(drainQueue, serviceScope).pipe(Effect.asVoid));
  };

  const enqueue = (
    scope: StudioScope,
    artifact: StudioArtifact,
    version: StudioArtifactVersion,
  ) => {
    if (disposed) {
      return;
    }
    const sKey = scopeKeyOf(scope);
    if (!isScopeOpen(sKey)) {
      return;
    }
    const key = jobKey(sKey, artifact.artifactId);
    const token = Symbol("studio-index-job");
    activeTokens.set(key, token);
    queue.delete(key);
    if (queue.size >= maxQueuedIndexJobs) {
      const oldestKey = queue.keys().next().value;
      if (oldestKey !== undefined) {
        queue.delete(oldestKey);
        activeTokens.delete(oldestKey);
      }
    }
    queue.set(key, { scope, scopeKey: sKey, artifact, version, token });
    pump();
  };

  const enqueueVersions = (
    scope: StudioScope,
    entries: ReadonlyArray<{
      readonly artifact: StudioArtifact;
      readonly version: StudioArtifactVersion;
    }>,
  ) => {
    for (const entry of entries) {
      enqueue(scope, entry.artifact, entry.version);
    }
  };

  const enqueueBackfill = (scope: StudioScope): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (disposed) {
        return;
      }
      const unindexed = yield* store
        .listUnindexedArtifacts(scope, 200)
        .pipe(Effect.orElseSucceed(() => [] as const));
      for (const item of unindexed) {
        enqueue(scope, item.artifact, item.latestVersion);
      }
    });

  const cancelChat = (scopeKey: string, chatId: string) => {
    for (const [key, job] of Array.from(queue.entries())) {
      if (job.scopeKey === scopeKey && job.artifact.chatId === chatId) {
        queue.delete(key);
        activeTokens.delete(key);
      }
    }
    if (
      inFlightJob !== null &&
      inFlightJob.scopeKey === scopeKey &&
      inFlightJob.chatId === chatId
    ) {
      activeTokens.delete(inFlightJob.key);
    }
  };

  const cancelScope = (scopeKey: string) => {
    for (const [key, job] of Array.from(queue.entries())) {
      if (job.scopeKey === scopeKey) {
        queue.delete(key);
        activeTokens.delete(key);
      }
    }
    for (const key of Array.from(activeTokens.keys())) {
      if (key.startsWith(`${scopeKey}:`)) {
        activeTokens.delete(key);
      }
    }
  };

  const dispose = () => {
    disposed = true;
    queue.clear();
    activeTokens.clear();
    notifyIdleIfDone();
  };

  const whenIdle = (): Promise<void> => {
    if (!running && queue.size === 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      idleWaiters.push(resolve);
    });
  };

  return {
    enqueue,
    enqueueVersions,
    enqueueBackfill,
    cancelChat,
    cancelScope,
    dispose,
    whenIdle,
  };
};
