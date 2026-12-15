/**
 * Coalesces high-frequency assistant `TextDelta` chunks per run (`32 ms` or
 * `16 KiB` UTF-8 bytes) so IPC and SQLite WAL traffic stay smooth under heavy
 * token streaming.
 *
 * Splits oversized single deltas cleanly on UTF-16 code-point boundaries so no
 * single emitted `TextDelta` exceeds `maxBytes`.
 *
 * Callers MUST call `flush(runId)` immediately before emitting any ordering
 * boundary (`ApprovalRequested`, `ActivityEvent`, `PlanUpdated`, `RunTerminal`).
 */

export const defaultCoalesceMillis = 32;
export const defaultCoalesceMaxBytes = 16 * 1024;

interface PendingBuffer {
  chunks: Array<string>;
  bytes: number;
  timer: ReturnType<typeof setTimeout> | undefined;
}

export interface TextCoalescer {
  readonly push: (runId: string, delta: string) => void;
  readonly flush: (runId: string) => void;
  readonly flushAll: () => void;
  readonly clear: (runId: string) => void;
  readonly clearAll: () => void;
}

/** Splits `text` into valid UTF-8 pieces each `<= maxBytes` (at least 1 code point). */
const splitUtf8Chunks = (text: string, maxBytes: number): ReadonlyArray<string> => {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return [text];
  }
  const pieces: Array<string> = [];
  let current = "";
  let currentBytes = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (current.length > 0 && currentBytes + chBytes > maxBytes) {
      pieces.push(current);
      current = ch;
      currentBytes = chBytes;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current.length > 0) {
    pieces.push(current);
  }
  return pieces;
};

export const createTextCoalescer = (options: {
  readonly maxMillis?: number;
  readonly maxBytes?: number;
  readonly onFlush: (runId: string, combinedDelta: string) => void;
}): TextCoalescer => {
  const maxMillis = options.maxMillis ?? defaultCoalesceMillis;
  const maxBytes = Math.max(4, options.maxBytes ?? defaultCoalesceMaxBytes);
  const buffers = new Map<string, PendingBuffer>();

  const flush = (runId: string) => {
    const entry = buffers.get(runId);
    if (entry === undefined) {
      return;
    }
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    buffers.delete(runId);
    if (entry.chunks.length === 0) {
      return;
    }
    options.onFlush(runId, entry.chunks.join(""));
  };

  const push = (runId: string, delta: string) => {
    if (delta.length === 0) {
      return;
    }
    const parts = splitUtf8Chunks(delta, maxBytes);
    for (const part of parts) {
      const partBytes = Buffer.byteLength(part, "utf8");
      let entry = buffers.get(runId);
      if (entry !== undefined && entry.bytes + partBytes > maxBytes) {
        flush(runId);
        entry = undefined;
      }
      if (entry === undefined) {
        entry = { chunks: [], bytes: 0, timer: undefined };
        buffers.set(runId, entry);
      }
      entry.chunks.push(part);
      entry.bytes += partBytes;

      if (entry.bytes >= maxBytes) {
        flush(runId);
      } else if (entry.timer === undefined) {
        entry.timer = setTimeout(() => {
          flush(runId);
        }, maxMillis);
      }
    }
  };

  const flushAll = () => {
    for (const runId of Array.from(buffers.keys())) {
      flush(runId);
    }
  };

  const clear = (runId: string) => {
    const entry = buffers.get(runId);
    if (entry === undefined) {
      return;
    }
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
    }
    buffers.delete(runId);
  };

  const clearAll = () => {
    for (const runId of Array.from(buffers.keys())) {
      clear(runId);
    }
  };

  return { push, flush, flushAll, clear, clearAll };
};
