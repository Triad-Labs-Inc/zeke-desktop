/**
 * Measures the local cache's statements on a large file, to check that
 * none of them holds the main process up long enough to notice (the cache
 * is synchronous; see `src/main/cache/cacheDatabase.ts`).
 *
 * Run it with `pnpm --filter @zeke/desktop cache-benchmark`. It builds a
 * file in a temporary folder with `--messages` messages (default
 * 1,000,000) spread over `--channels` channels (default 1,000) in
 * workspaces of 100 channels each, plus one more workspace with a single
 * channel of `--huge` messages in one run (default 1,000,000; 0 leaves it
 * out), plus one channel of `--replies` messages (default 100,000) whose
 * newest rows are mostly replies in a few long threads, then times each
 * operation the app runs, and deletes the folder. Not run in CI: building
 * the file takes a few minutes.
 *
 * It writes through the same code the app uses, a page at a time, so the
 * build time is itself a measure of saving pages.
 */
import { DateTime } from "effect";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import type { ChannelView } from "@zeke/shared";
import { messageMaxLength } from "@zeke/shared/messageText";
import { maxUnsentPerAccount } from "@zeke/shared/unsentMessages";
import { droppedChunkSize, openCacheDatabase } from "../src/main/cache/cacheDatabase.ts";
import {
  cacheFileName,
  deleteFilesMovedToDeletion,
  moveToDeletion,
  prepareCacheFile,
} from "../src/main/cache/cacheFiles.ts";
import {
  asPosition,
  beforePageStretch,
  feedPageStretch,
  type MessageStretch,
  newestPageStretch,
  type PlacedMessage,
  type PositionedThreadPage,
  threadCursorOf,
  threadPageClaim,
} from "../src/main/cache/messageRuns.ts";
import type { UnsentMessage } from "../src/main/cache/unsentMessages.ts";

const { values } = parseArgs({
  options: {
    messages: { type: "string", default: "1000000" },
    channels: { type: "string", default: "1000" },
    huge: { type: "string", default: "1000000" },
    replies: { type: "string", default: "100000" },
  },
});

/** A whole number of at least `minimum` from the command line, or the script stops. */
const wholeNumber = (name: string, value: string, minimum: number) => {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum) {
    console.error(`--${name} must be a whole number of at least ${minimum}.`);
    process.exit(1);
  }
  return parsed;
};

const totalMessages = wholeNumber("messages", values.messages, 1);
const channelCount = wholeNumber("channels", values.channels, 1);
const hugeCount = wholeNumber("huge", values.huge, 0);
const repliesCount = wholeNumber("replies", values.replies, 0);
if (channelCount > totalMessages) {
  console.error("--channels must not be more than --messages.");
  process.exit(1);
}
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

/**
 * The position of the message at `sequence`: odd and rising with it, as
 * the server gives the channel's own messages (by time, a second apart).
 */
const positionAt = (sequence: number) => asPosition(2 * sequence + 1);

const messageOf = (channelId: string, sequence: number): PlacedMessage => ({
  _tag: "Message",
  id: crypto.randomUUID(),
  channelId,
  sequence,
  position: positionAt(sequence),
  clientMessageId: crypto.randomUUID(),
  author: authors[sequence % authors.length] ?? null,
  text: textFor(sequence),
  createdAt: DateTime.makeUnsafe(1_780_000_000_000 + sequence * 1000),
  event: null,
  thread: null,
  reply: null,
  mentions: null,
  mentionsReader: false,
});

const pageOf = (channelId: string, first: number, count: number) =>
  Array.from({ length: count }, (_, index) => messageOf(channelId, first + index));

/** Messages `first` to `first + count - 1` as a feed page holds them, every one. */
const stretchOf = (channelId: string, first: number, count: number): MessageStretch =>
  feedPageStretch(
    {
      _tag: "MessagePage",
      messages: pageOf(channelId, first, count),
      latestSequence: 0,
      latestPosition: 0,
      hasMore: false,
    },
    positionAt(first - 1),
  );

const channelOf = (id: string, name: string, isGeneral: boolean): ChannelView => ({
  id,
  name,
  visibility: "public",
  isGeneral,
  isInChannel: true,
  isCreator: false,
  memberCount: 10,
  conversation: null,
});

const spreadChannelOf = (index: number) =>
  channelOf(channelIdOf(index), `channel-${index}`, index % channelsPerWorkspace === 0);

const channelsOfWorkspace = (workspace: number) =>
  Array.from(
    { length: channelsPerWorkspace },
    (_, offset) => workspace * channelsPerWorkspace + offset,
  )
    .filter((index) => index < channelCount)
    .map(spreadChannelOf);

/** Times `work` `runs` times; answers the median and the slowest, in milliseconds. */
const time = (runs: number, work: (run: number) => void) => {
  const durations: Array<number> = [];
  for (let run = 0; run < runs; run += 1) {
    const start = performance.now();
    work(run);
    durations.push(performance.now() - start);
  }
  return durations;
};

const results: Array<{
  operation: string;
  median: number;
  p95: number;
  slowest: number;
  runs: number;
}> = [];
const report = (operation: string, durations: ReadonlyArray<number>) => {
  const sorted = durations.toSorted((left, right) => left - right);
  results.push({
    operation,
    runs: sorted.length,
    median: sorted[Math.floor(sorted.length / 2)] ?? 0,
    p95: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0,
    slowest: sorted.at(-1) ?? 0,
  });
};
const record = (operation: string, runs: number, work: (run: number) => void) =>
  report(operation, time(runs, work));

const folder = mkdtempSync(path.join(tmpdir(), "zeke-cache-benchmark-"));
const fileName = cacheFileName("benchmark-account");
try {
  const filePath = prepareCacheFile(folder, fileName);
  let database = openCacheDatabase(filePath);
  const workspaceCount = Math.ceil(channelCount / channelsPerWorkspace);
  // The huge channel's workspace comes after the others.
  const hugeWorkspaceId = workspaceIdOf(workspaceCount);
  const hugeChannelId = idOf(3, 0);
  const allWorkspaces = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      id: workspaceIdOf(index),
      name: `Workspace ${index}`,
      role: "member" as const,
    }));
  database.replaceWorkspaces([
    ...allWorkspaces(workspaceCount),
    ...(hugeCount > 0 ? [{ id: hugeWorkspaceId, name: "Huge", role: "member" as const }] : []),
  ]);
  for (let workspace = 0; workspace < workspaceCount; workspace += 1) {
    database.replaceChannels(workspaceIdOf(workspace), channelsOfWorkspace(workspace), []);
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
        stretchOf(channelId, first, Math.min(pageSize, perChannel - first + 1)),
      );
    }
  }
  console.log(`Built in ${((performance.now() - buildStart) / 1000).toFixed(1)} s.`);

  if (hugeCount > 0) {
    console.log(`Building one channel of ${hugeCount.toLocaleString("en")} messages in one run…`);
    database.replaceChannels(hugeWorkspaceId, [channelOf(hugeChannelId, "huge", true)], []);
    const hugeStart = performance.now();
    // Saved a page at a time, as scrolling or catching up would, so the
    // last pages are saved onto a run of nearly the whole channel.
    const lastPages: Array<number> = [];
    for (let first = 1; first <= hugeCount; first += pageSize) {
      const start = performance.now();
      database.saveMessages(
        hugeWorkspaceId,
        hugeChannelId,
        stretchOf(hugeChannelId, first, Math.min(pageSize, hugeCount - first + 1)),
      );
      if (first > hugeCount - 100 * pageSize) {
        lastPages.push(performance.now() - start);
      }
    }
    console.log(`Built in ${((performance.now() - hugeStart) / 1000).toFixed(1)} s.`);
    report(
      `huge channel: save a page of ${pageSize} onto the run (the last 100 pages of the build)`,
      lastPages,
    );
  }
  console.log(`File ${(statSync(filePath).size / 1024 / 1024).toFixed(0)} MiB.`);

  // Start-up: the first statement after opening also reads the schema.
  database.close();
  record("open the file (start-up), and read the workspaces", 5, () => {
    database = openCacheDatabase(filePath);
    database.workspaces();
    database.close();
  });
  database = openCacheDatabase(filePath);

  const workspaceOfChannel = (channel: number) =>
    workspaceIdOf(Math.floor(channel / channelsPerWorkspace));
  const randomChannel = (run: number) => (run * 7919) % channelCount;

  record("read the workspaces", 50, () => database.workspaces());
  record("read one workspace's channels (100)", 50, (run) =>
    database.channels(workspaceIdOf(run % workspaceCount)),
  );
  record("read a channel's newest page (50)", 200, (run) => {
    const channel = randomChannel(run);
    database.newestMessages(workspaceOfChannel(channel), channelIdOf(channel), 50);
  });
  record("read an older page (50, mid-channel)", 200, (run) => {
    const channel = randomChannel(run);
    database.messagesBefore(
      workspaceOfChannel(channel),
      channelIdOf(channel),
      positionAt(Math.floor(perChannel / 2)),
      50,
    );
  });
  // Each channel's newest saved sequence, so each page starts right after it.
  const newestSaved = new Map<number, number>();
  record("save a page that continues the run (50)", 100, (run) => {
    const channel = randomChannel(run);
    const channelId = channelIdOf(channel);
    const after = newestSaved.get(channel) ?? perChannel;
    newestSaved.set(channel, after + 50);
    database.saveMessages(
      workspaceOfChannel(channel),
      channelId,
      stretchOf(channelId, after + 1, 50),
    );
  });
  record("save a page that overlaps the run (100, all known)", 100, (run) => {
    const channel = randomChannel(run);
    const channelId = channelIdOf(channel);
    database.saveMessages(workspaceOfChannel(channel), channelId, stretchOf(channelId, 101, 100));
  });

  if (hugeCount > 0) {
    let hugeNewest = hugeCount;
    record("huge channel: read the newest page (50)", 200, () =>
      database.newestMessages(hugeWorkspaceId, hugeChannelId, 50),
    );
    record("huge channel: read an older page (50, mid-run)", 200, (run) =>
      database.messagesBefore(
        hugeWorkspaceId,
        hugeChannelId,
        positionAt(Math.floor(hugeCount / 2) - run * 50),
        50,
      ),
    );
    record("huge channel: save a page that continues the run (50)", 100, () => {
      database.saveMessages(
        hugeWorkspaceId,
        hugeChannelId,
        stretchOf(hugeChannelId, hugeNewest + 1, 50),
      );
      hugeNewest += 50;
    });
    record("huge channel: save a page that overlaps the run (100, all known)", 100, (run) =>
      database.saveMessages(
        hugeWorkspaceId,
        hugeChannelId,
        stretchOf(hugeChannelId, 1 + run * 100, 100),
      ),
    );
    // The statement the two indexed lookups replaced, through a second
    // connection, for comparison only: the app never runs it.
    const raw = new DatabaseSync(filePath);
    const runId = raw
      .prepare("SELECT run_id AS runId FROM channels WHERE channel_id = ?")
      .get(hugeChannelId)?.["runId"];
    const minMax = raw.prepare(
      "SELECT min(sequence) AS first, max(sequence) AS last FROM messages WHERE run_id = ?",
    );
    record("huge channel, for comparison: min() and max() in one query (not used)", 20, () =>
      minMax.get(runId ?? null),
    );
    raw.close();
  }

  if (repliesCount > 0) {
    // A channel whose first thousand messages are written messages, and
    // whose newest ones are replies in five long threads, one in fifty of
    // them also sent to the channel: the newest page of its main list
    // lies far back among the replies.
    const threadsWorkspaceId = workspaceIdOf(workspaceCount + 1);
    const threadsChannelId = idOf(4, 0);
    database.replaceWorkspaces([
      ...database.workspaces(),
      { id: threadsWorkspaceId, name: "Threads", role: "member" },
    ]);
    database.replaceChannels(
      threadsWorkspaceId,
      [channelOf(threadsChannelId, "threads", true)],
      [],
    );
    const parentCount = Math.min(1000, repliesCount);
    const parents = Array.from({ length: parentCount }, (_, index) =>
      messageOf(threadsChannelId, index + 1),
    );
    const threadParents = parents.slice(-5);
    const counts = new Map<string, number>();
    const replyOf = (sequence: number): PlacedMessage => {
      const parent = threadParents[sequence % threadParents.length] ?? parents[0]!;
      const replyCount = (counts.get(parent.id) ?? 0) + 1;
      counts.set(parent.id, replyCount);
      const base = messageOf(threadsChannelId, sequence);
      return {
        ...base,
        reply: {
          parentMessageId: parent.id,
          parentSequence: parent.sequence,
          parentExcerpt: parent.text.slice(0, 80),
          parentExcerptCut: parent.text.length > 80,
          alsoInChannel: sequence % 50 === 0,
          thread: {
            replyCount,
            lastReplyAt: base.createdAt,
            lastReplySequence: sequence,
            recentRepliers: [],
            following: false,
            lastSeenSequence: 0,
          },
        },
      };
    };
    const all = [
      ...parents,
      ...Array.from({ length: repliesCount - parentCount }, (_, index) =>
        replyOf(parentCount + 1 + index),
      ),
    ];
    console.log(
      `Building one channel of ${repliesCount.toLocaleString("en")} messages, mostly replies…`,
    );
    for (let first = 0; first < all.length; first += pageSize) {
      const messages = all.slice(first, first + pageSize);
      database.saveMessages(
        threadsWorkspaceId,
        threadsChannelId,
        feedPageStretch(
          { _tag: "MessagePage", messages, latestSequence: 0, latestPosition: 0, hasMore: false },
          positionAt(first),
        ),
      );
    }
    const latest = all.length;
    const longest = threadParents[0]!;
    const repliesOfLongest = all.filter((entry) => entry.reply?.parentMessageId === longest.id);
    record("replies channel: read the newest main-list page (50), past the replies", 200, () =>
      database.newestMessages(threadsWorkspaceId, threadsChannelId, 50),
    );
    record("replies channel: read an older main-list page (50)", 200, (run) =>
      database.messagesBefore(
        threadsWorkspaceId,
        threadsChannelId,
        positionAt(parentCount - run),
        50,
      ),
    );
    // The thread was never opened: knowing it from the start takes a page
    // that reaches back to the parent.
    const threadPage = (
      replies: ReadonlyArray<PlacedMessage>,
      hasMore: boolean,
    ): PositionedThreadPage => ({
      _tag: "ThreadPage",
      parent: longest,
      replies,
      latestSequence: latest,
      latestPosition: positionAt(latest),
      hasMore,
    });
    record("replies channel: save a thread's newest page (50)", 20, () =>
      database.saveThreadPage(threadsWorkspaceId, threadsChannelId, {
        parent: longest,
        replies: repliesOfLongest.slice(-50),
        claim: threadPageClaim(threadPage(repliesOfLongest.slice(-50), true), undefined),
      }),
    );
    // Then its older pages, one after the other, as scrolling up the
    // panel loads them, back to the parent.
    const olderPages: Array<number> = [];
    for (let end = repliesOfLongest.length - 50; end > 0; end -= 50) {
      const replies = repliesOfLongest.slice(Math.max(0, end - 50), end);
      const at = repliesOfLongest[end];
      const before = at === undefined ? undefined : threadCursorOf(at);
      olderPages.push(
        ...time(1, () =>
          database.saveThreadPage(threadsWorkspaceId, threadsChannelId, {
            parent: longest,
            replies,
            claim: threadPageClaim(threadPage(replies, end > 50), before),
          }),
        ),
      );
    }
    report("replies channel: save a thread's older page (50), back to the parent", olderPages);
    record("replies channel: read a thread's newest replies (50)", 200, () =>
      database.threadPage(threadsWorkspaceId, threadsChannelId, longest, undefined, 50),
    );
    record("replies channel: read a thread's older replies (50, mid-thread)", 200, (run) =>
      database.threadPage(
        threadsWorkspaceId,
        threadsChannelId,
        longest,
        threadCursorOf(repliesOfLongest[Math.floor(repliesOfLongest.length / 2) - run]!),
        50,
      ),
    );
    let newest = latest;
    record("replies channel: save a feed page of 100 replies (summaries forward)", 50, () => {
      const messages = Array.from({ length: 100 }, (_, index) => replyOf(newest + 1 + index));
      database.saveMessages(
        threadsWorkspaceId,
        threadsChannelId,
        feedPageStretch(
          { _tag: "MessagePage", messages, latestSequence: 0, latestPosition: 0, hasMore: false },
          positionAt(newest),
        ),
      );
      newest += 100;
    });
    record("replies channel: save a newest page that ends where the run ends (50)", 50, () => {
      const page = database.newestMessages(threadsWorkspaceId, threadsChannelId, 50);
      database.saveMessages(
        threadsWorkspaceId,
        threadsChannelId,
        newestPageStretch({
          _tag: "MessagePage",
          messages: page?.messages ?? [],
          latestSequence: newest,
          latestPosition: positionAt(newest),
          hasMore: true,
        }),
      );
    });
    let change = 0;
    record("replies channel: save a page of 100 changes (edits of parents)", 20, (run) => {
      const edited = parents.slice(run * 40, run * 40 + 100).map((parent) => {
        change += 1;
        return { ...parent, text: `Edited ${change}`, change };
      });
      database.saveChanges(threadsWorkspaceId, threadsChannelId, edited, {
        from: change - edited.length,
        reached: change,
      });
    });
    record(
      `replies channel: save an edit of the parent of a thread of ${repliesOfLongest.length.toLocaleString("en")} replies (excerpts)`,
      10,
      () => {
        change += 1;
        database.saveChanges(
          threadsWorkspaceId,
          threadsChannelId,
          [{ ...longest, text: `Edited ${change}`, change }],
          { from: change - 1, reached: change },
        );
      },
    );
    // `Cache.ts` truncates the write-ahead log after a write that put a
    // newer text over an older one (`takeTextOverwritten`), so the earlier
    // text leaves the files.
    record(
      "replies channel: save an edit of one message, then truncate the write-ahead log",
      20,
      (run) => {
        change += 1;
        database.saveChanges(
          threadsWorkspaceId,
          threadsChannelId,
          [{ ...parents[run]!, text: `Edited ${change}`, change }],
          { from: change - 1, reached: change },
        );
        database.takeTextOverwritten();
        database.checkpoint();
      },
    );
    record("replies channel: save an older main-list page (50)", 50, (run) => {
      const before = parentCount - run * 10;
      database.saveMessages(
        threadsWorkspaceId,
        threadsChannelId,
        beforePageStretch(
          {
            _tag: "MessagePage",
            messages: parents.slice(Math.max(0, before - 51), before - 1),
            latestSequence: newest,
            latestPosition: positionAt(newest),
            hasMore: true,
          },
          positionAt(before),
        ),
      );
    });
  }

  // The send queue at its cap for one account (`@zeke/shared/unsentMessages`), with texts of
  // the longest length: the worst the main process can wait on.
  const queueSize = maxUnsentPerAccount;
  const longText = "x".repeat(messageMaxLength);
  const unsentOf = (index: number): UnsentMessage => ({
    accountId: "benchmark-account",
    workspaceId: workspaceIdOf(0),
    channelId: channelIdOf(index % 5),
    clientMessageId: idOf(9, index),
    text: longText,
    status: "waiting",
    problem: null,
    workspaceName: "benchmark",
    channelName: "benchmark",
    reply:
      index % 2 === 0
        ? null
        : {
            parentMessageId: idOf(8, index),
            parentExcerpt: "x",
            parentExcerptCut: false,
            alsoInChannel: false,
          },
  });
  record(
    `queue: add a message (${messageMaxLength.toLocaleString("en")} characters)`,
    queueSize,
    (run) => database.saveUnsent(unsentOf(run)),
  );
  record(`queue: read it whole at start-up (${queueSize})`, 20, () =>
    database.unsentMessages("benchmark-account"),
  );
  record("queue: mark a message not sent", 100, (run) =>
    database.setUnsentStatuses([{ ...unsentOf(run), status: "not-sent", problem: "invalid" }]),
  );
  record(`queue: write it whole again (${queueSize}), after a failed write`, 5, () =>
    database.replaceUnsent(Array.from({ length: queueSize }, (_, index) => unsentOf(index))),
  );
  record("queue: take a sent message out", 100, (run) => database.deleteUnsent([idOf(9, run)]));
  record("queue: take a left channel's messages out", 5, (run) =>
    database.deleteUnsentOf(workspaceIdOf(0), channelIdOf(run)),
  );

  record(
    `save a page that replaces the run (drops ~${perChannel.toLocaleString("en")})`,
    20,
    (run) => {
      const channel = (run * 31 + 3) % channelCount;
      const channelId = channelIdOf(channel);
      database.saveMessages(
        workspaceOfChannel(channel),
        channelId,
        stretchOf(channelId, perChannel * 10, 50),
      );
    },
  );
  record(`clean-up: forget a channel (~${perChannel.toLocaleString("en")} messages)`, 10, (run) => {
    const channel = (run * 37 + 5) % channelCount;
    database.forgetChannel(workspaceOfChannel(channel), channelIdOf(channel));
  });
  record("clean-up: a channel list without one channel", 10, (run) => {
    const workspace = (run % Math.max(1, workspaceCount - 2)) + 1;
    database.replaceChannels(
      workspaceIdOf(workspace),
      channelsOfWorkspace(workspace).filter((_, index) => index !== run + 1),
      [],
    );
  });
  record(
    `clean-up: forget a workspace (~${(perChannel * channelsPerWorkspace).toLocaleString("en")} messages)`,
    1,
    () => database.forgetWorkspace(workspaceIdOf(workspaceCount - 1)),
  );
  record("clean-up: a workspace list without one workspace (and the huge one)", 1, () =>
    database.replaceWorkspaces(allWorkspaces(Math.max(0, workspaceCount - 2))),
  );

  // Everything dropped above is deleted a chunk at a time, as `Cache.ts`
  // does in the background, with a pause between chunks; then the
  // write-ahead log is truncated.
  const drainStart = performance.now();
  const chunks = time(1, () => database.deleteDroppedChunk());
  while (database.hasDroppedRuns()) {
    chunks.push(...time(1, () => database.deleteDroppedChunk()));
  }
  const drainSeconds = (performance.now() - drainStart) / 1000;
  report(
    `delete one chunk of dropped messages (${droppedChunkSize}); all ${chunks.length} chunks took ${drainSeconds.toFixed(1)} s`,
    chunks,
  );
  record("checkpoint: truncate the write-ahead log after the chunks", 1, () =>
    database.checkpoint(),
  );
  // After a small removal: a channel list without one channel, then the
  // checkpoint `Cache.ts` runs when nothing waits to be deleted.
  const checkpoints: Array<number> = [];
  for (let run = 0; run < 10; run += 1) {
    const workspace = run % Math.max(1, workspaceCount - 2);
    database.replaceChannels(
      workspaceIdOf(workspace),
      channelsOfWorkspace(workspace).filter((_, index) => index !== 50 + run),
      [],
    );
    while (database.deleteDroppedChunk()) {
      // Drained untimed: only the checkpoint is measured here.
    }
    checkpoints.push(...time(1, () => database.checkpoint()));
  }
  report("checkpoint: truncate the write-ahead log after a small clean-up", checkpoints);
  database.close();

  // Signing out moves the file to deletion at once and deletes it in a
  // background fiber (`Cache.ts`); the deletion is timed as a whole.
  record("sign-out: move the account's file to deletion", 1, () =>
    moveToDeletion(folder, fileName),
  );
  const deleteStart = performance.now();
  await deleteFilesMovedToDeletion(folder);
  report("sign-out: delete the moved file (asynchronous, not blocking)", [
    performance.now() - deleteStart,
  ]);

  console.log("");
  console.log("| Operation | Runs | Median (ms) | p95 (ms) | Slowest (ms) |");
  console.log("| --- | ---: | ---: | ---: | ---: |");
  for (const result of results) {
    console.log(
      `| ${result.operation} | ${result.runs} | ${result.median.toFixed(2)} | ${result.p95.toFixed(2)} | ${result.slowest.toFixed(2)} |`,
    );
  }
} finally {
  rmSync(folder, { recursive: true, force: true });
}
