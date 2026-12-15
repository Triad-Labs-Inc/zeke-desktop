import type { StudioScope } from "@zeke/shared";
import { type FSWatcher, watch } from "node:fs";
import { lstatIfExists } from "./studioPathContainment.ts";

/**
 * Bounded debounced watcher for externally opened Studio `work/` folders.
 * When a user opens an artifact externally (e.g. Excel, Keynote, Preview),
 * saves to `work/` settle into a new immutable APFS version automatically.
 * All watchers and timers are explicitly closed on chat delete, scope close,
 * or service shutdown so zero file descriptors leak.
 */

const externalSettleMillis = 750;
const maxExternalWatchers = 8;

interface ActiveWatch {
  readonly scopeKey: string;
  readonly chatId: string;
  readonly watcher: FSWatcher;
  timer: ReturnType<typeof setTimeout> | null;
}

export class StudioExternalWatcher {
  private readonly watchers = new Map<string, ActiveWatch>();

  watchChatWorkDir(
    scope: StudioScope,
    scopeKey: string,
    chatId: string,
    workDir: string,
    onSettled: (scope: StudioScope, chatId: string) => void,
  ): void {
    const key = `${scopeKey}:${chatId}`;
    const stat = lstatIfExists(workDir);
    if (
      this.watchers.has(key) ||
      stat === undefined ||
      stat.isSymbolicLink() ||
      !stat.isDirectory()
    ) {
      return;
    }
    if (this.watchers.size >= maxExternalWatchers) {
      const oldestKey = this.watchers.keys().next().value;
      if (oldestKey !== undefined) {
        this.closeByKey(oldestKey);
      }
    }
    try {
      const watcher = watch(
        workDir,
        { recursive: process.platform === "darwin", persistent: false },
        () => {
          const entry = this.watchers.get(key);
          if (entry === undefined) {
            return;
          }
          if (entry.timer !== null) {
            clearTimeout(entry.timer);
          }
          entry.timer = setTimeout(() => {
            entry.timer = null;
            onSettled(scope, chatId);
          }, externalSettleMillis);
        },
      );
      watcher.on("error", () => {
        this.closeByKey(key);
      });
      this.watchers.set(key, { scopeKey, chatId, watcher, timer: null });
    } catch {
      // Best-effort watching; users can still trigger manual rescan.
    }
  }

  closeChat(scopeKey: string, chatId: string): void {
    this.closeByKey(`${scopeKey}:${chatId}`);
  }

  closeMatchingScopes(predicate: (scopeKey: string) => boolean): void {
    for (const [key, entry] of Array.from(this.watchers.entries())) {
      if (predicate(entry.scopeKey)) {
        this.closeByKey(key);
      }
    }
  }

  closeAll(): void {
    for (const key of Array.from(this.watchers.keys())) {
      this.closeByKey(key);
    }
  }

  private closeByKey(key: string): void {
    const entry = this.watchers.get(key);
    if (entry === undefined) {
      return;
    }
    this.watchers.delete(key);
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    try {
      entry.watcher.close();
    } catch {
      // Ignore close errors.
    }
  }
}
