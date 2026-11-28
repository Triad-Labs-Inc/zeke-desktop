/**
 * Measures the local cache's statements on a large file, to check that
 * none of them holds the main process up long enough to notice (the cache
 * is synchronous; see `src/main/cache/cacheDatabase.ts`).
 *
 * Run it with `pnpm --filter @zeke/desktop cache-benchmark`. It builds a
 * file in a temporary folder with `--messages` messages (default
 * 1,000,000) spread over workspaces of 100 channels each, then times each
 * operation the app runs, and deletes the folder. Not run in CI: building
 * the file takes a while.
 *
 * It writes through the same code the app uses, a page at a time, so the
 * build time is itself a measure of saving pages.
 */
import { DateTime } from "effect";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import type { Channel, Message } from "@zeke/shared";
import { droppedChunkSize, openCacheDatabase } from "../src/main/cache/cacheDatabase.ts";
import {
  cacheFileName,
  deleteFilesMovedAside,
  moveCacheFileAside,
  prepareCacheFile,
} from "../src/main/cache/cacheFiles.ts";

const { values } = parseArgs({
  options: {
    messages: { type: "string", default: "1000000" },
    channels: { type: "string", default: "1000" },
  },
});
const totalMessages = Number(values.messages);
const channelCount = Number(values.channels);
const channelsPerWorkspace = 100;
const perChannel = Math.floor(totalMessages / channelCount);
const pageSize = 100;

const idOf = (prefix: number, index: number) =>
  `00000000-0000-4000-${String(8000 + prefix)}-${String(index).padStart(12, "0")}`;
const workspaceIdOf = (index: number) => idOf(1, index);
const channelIdOf = (index: number) => idOf(2, index);

const authors = Array.from({ length: 50 }, (_, index) => ({
  _tag: "Person" as const,
  userId: `user${index}`,
  name: `Person ${index}`,
  image: null,
}));

/** About 200 characters, like a typical chat message. */
const textFor = (sequence: number) =>
  `Message ${sequence}: ${"the quick brown fox jumps over the lazy dog ".repeat(4)}`;

const messageOf = (channelId: string, sequence: number): Message => ({
  _tag: "Message",
  id: crypto.randomUUID(),
  channelId,
  sequence,
  clientMessageId: crypto.randomUUID(),
  author: authors[sequence % authors.length] ?? null,
  text: textFor(sequence),
  createdAt: DateTime.makeUnsafe(1_780_000_000_000 + sequence * 1000),
});

const pageOf = (channelId: string, first: number, count: number) =>
  Array.from({ length: count }, (_, index) => messageOf(channelId, first + index));

const channelOf = (index: number): Channel => ({
  _tag: "Channel",
  id: channelIdOf(index),
  name: `channel-${index}`,
  visibility: "public",
  isGeneral: index % channelsPerWorkspace === 0,
  isInChannel: true,
  isCreator: false,
  memberCount: 10,
});

const channelsOfWorkspace = (workspace: number) =>
  Array.from({ length: channelsPerWorkspace }, (_, offset) =>
    channelOf(workspace * channelsPerWorkspace + offset),
  ).filter((channel) => Number(channel.id.slice(-12)) < channelCount);

/** Times `work` `runs` times; answers the median and the slowest, in milliseconds. */
const time = (runs: number, work: (run: number) => void) => {
  const durations: Array<number> = [];
  for (let run = 0; run < runs; run += 1) {
    const start = performance.now();
    work(run);
    durations.push(performance.now() - start);
  }
  durations.sort((left, right) => left - right);
  return {
    median: durations[Math.floor(durations.length / 2)] ?? 0,
    slowest: durations.at(-1) ?? 0,
  };
};

const results: Array<{ operation: string; median: number; slowest: number; runs: number }> = [];
const record = (operation: string, runs: number, work: (run: number) => void) => {
  results.push({ operation, runs, ...time(runs, work) });
};

const folder = mkdtempSync(path.join(tmpdir(), "zeke-cache-benchmark-"));
const fileName = cacheFileName("benchmark-account");
try {
  const filePath = prepareCacheFile(folder, fileName);
  let database = openCacheDatabase(filePath);
  const workspaceCount = Math.ceil(channelCount / channelsPerWorkspace);
  database.replaceWorkspaces(
    Array.from({ length: workspaceCount }, (_, index) => ({
      id: workspaceIdOf(index),
      name: `Workspace ${index}`,
      role: "member" as const,
    })),
  );
  for (let workspace = 0; workspace < workspaceCount; workspace += 1) {
    database.replaceChannels(workspaceIdOf(workspace), channelsOfWorkspace(workspace));
  }

  console.log(
    `Building ${(perChannel * channelCount).toLocaleString("en")} messages in ${channelCount} channels…`,
  );
  const buildStart = performance.now();
  for (let channel = 0; channel < channelCount; channel += 1) {
    const workspaceId = workspaceIdOf(Math.floor(channel / channelsPerWorkspace));
    const channelId = channelIdOf(channel);
    for (let first = 1; first <= perChannel; first += pageSize) {
      database.saveMessages(
        workspaceId,
        channelId,
        pageOf(channelId, first, Math.min(pageSize, perChannel - first + 1)),
      );
    }
  }
  const buildSeconds = (performance.now() - buildStart) / 1000;
  console.log(
    `Built in ${buildSeconds.toFixed(1)} s; file ${(statSync(filePath).size / 1024 / 1024).toFixed(0)} MiB.`,
  );

  // Start-up: the first statement after opening also reads the schema.
  database.close();
  record("open the file (start-up), and read the workspaces", 5, () => {
    database = openCacheDatabase(filePath);
    database.workspaces();
    database.close();
  });
  database = openCacheDatabase(filePath);

  const middle = (channel: number) => channelIdOf(channel);
  const workspaceOfChannel = (channel: number) =>
    workspaceIdOf(Math.floor(channel / channelsPerWorkspace));
  const randomChannel = (run: number) => (run * 7919) % channelCount;

  record("read the workspaces", 50, () => database.workspaces());
  record("read one workspace's channels (100)", 50, (run) =>
    database.channels(workspaceIdOf(run % workspaceCount)),
  );
  record("read a channel's newest page (50)", 200, (run) => {
    const channel = randomChannel(run);
    database.newestMessages(workspaceOfChannel(channel), middle(channel), 50);
  });
  record("read an older page (50, mid-channel)", 200, (run) => {
    const channel = randomChannel(run);
    database.messagesBefore(
      workspaceOfChannel(channel),
      middle(channel),
      Math.floor(perChannel / 2),
      50,
    );
  });
  // Each channel's newest saved sequence, so each page starts right after it.
  const newestSaved = new Map<number, number>();
  record("save a page that continues the run (50)", 100, (run) => {
    const channel = randomChannel(run);
    const channelId = middle(channel);
    const after = newestSaved.get(channel) ?? perChannel;
    newestSaved.set(channel, after + 50);
    database.saveMessages(workspaceOfChannel(channel), channelId, pageOf(channelId, after + 1, 50));
  });
  record("save a page that overlaps the run (100, all known)", 100, (run) => {
    const channel = randomChannel(run);
    const channelId = middle(channel);
    database.saveMessages(workspaceOfChannel(channel), channelId, pageOf(channelId, 101, 100));
  });
  record(
    `save a page that replaces the run (drops ~${perChannel.toLocaleString("en")})`,
    20,
    (run) => {
      const channel = (run * 31 + 3) % channelCount;
      const channelId = middle(channel);
      database.saveMessages(
        workspaceOfChannel(channel),
        channelId,
        pageOf(channelId, perChannel * 10, 50),
      );
    },
  );
  record(`clean-up: forget a channel (~${perChannel.toLocaleString("en")} messages)`, 10, (run) => {
    const channel = (run * 37 + 5) % channelCount;
    database.forgetChannel(workspaceOfChannel(channel), middle(channel));
  });
  record("clean-up: a channel list without one channel", 10, (run) => {
    const workspace = (run % (workspaceCount - 2)) + 1;
    database.replaceChannels(
      workspaceIdOf(workspace),
      channelsOfWorkspace(workspace).filter((_, index) => index !== run + 1),
    );
  });
  record(
    `clean-up: forget a workspace (~${(perChannel * channelsPerWorkspace).toLocaleString("en")} messages)`,
    1,
    () => database.forgetWorkspace(workspaceIdOf(workspaceCount - 1)),
  );
  record("clean-up: a workspace list without one workspace", 1, () =>
    database.replaceWorkspaces(
      Array.from({ length: workspaceCount - 2 }, (_, index) => ({
        id: workspaceIdOf(index),
        name: `Workspace ${index}`,
        role: "member" as const,
      })),
    ),
  );
  // Everything dropped above is deleted a chunk at a time, as `Cache.ts`
  // does in the background, with a pause between chunks.
  let chunks = 0;
  const drainStart = performance.now();
  record(`delete one chunk of dropped messages (${droppedChunkSize})`, 1, () => {
    chunks += 1;
    database.deleteDroppedChunk();
  });
  const lastChunk = results.at(-1);
  if (lastChunk !== undefined) {
    const durations: Array<number> = [lastChunk.median];
    while (database.hasDroppedRuns()) {
      const start = performance.now();
      database.deleteDroppedChunk();
      durations.push(performance.now() - start);
      chunks += 1;
    }
    durations.sort((left, right) => left - right);
    results[results.length - 1] = {
      operation: `delete one chunk of dropped messages (${droppedChunkSize}), all ${chunks} chunks in ${((performance.now() - drainStart) / 1000).toFixed(1)} s`,
      runs: chunks,
      median: durations[Math.floor(durations.length / 2)] ?? 0,
      slowest: durations.at(-1) ?? 0,
    };
  }
  database.close();
  // Signing out moves the file aside at once and deletes it without
  // blocking (`Cache.ts`); the deletion is timed as a whole, off the main thread.
  record("sign-out: move the account's file aside", 1, () => moveCacheFileAside(folder, fileName));
  const deleteStart = performance.now();
  await deleteFilesMovedAside(folder);
  results.push({
    operation: "sign-out: delete the moved file (asynchronous, not blocking)",
    runs: 1,
    median: performance.now() - deleteStart,
    slowest: performance.now() - deleteStart,
  });

  console.log("");
  console.log("| Operation | Runs | Median (ms) | Slowest (ms) |");
  console.log("| --- | ---: | ---: | ---: |");
  for (const result of results) {
    console.log(
      `| ${result.operation} | ${result.runs} | ${result.median.toFixed(2)} | ${result.slowest.toFixed(2)} |`,
    );
  }
} finally {
  rmSync(folder, { recursive: true, force: true });
}
