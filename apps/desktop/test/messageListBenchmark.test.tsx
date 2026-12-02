// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import type { MessagesViewEncoded } from "@zeke/shared";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../src/renderer/App.tsx";
import {
  adaAccount,
  emptyChannels,
  emptyMessages,
  emptyView,
  installDialogShims,
  stubZeke,
} from "./fakeZeke.tsx";

/*
 * How long the main list takes to mount 200 and 1,000 rows in jsdom, and
 * 200 rows each with three pictures or one file card: the
 * cost every channel open and every older page pays, since the list is not
 * virtualised. Not run in CI (too slow to be worth it there); run it after
 * changing what a row mounts:
 *
 *   ZEKE_LIST_BENCHMARK=1 pnpm --filter @zeke/desktop exec vitest run test/messageListBenchmark.test.tsx
 *
 * jsdom is much slower than Chromium, so only compare its numbers with
 * each other.
 */

installDialogShims();

afterEach(() => {
  cleanup();
});

const engineId = "w-engine";
const generalId = "c-general";
type MessageEncoded = NonNullable<MessagesViewEncoded["channel"]>["messages"][number];

/** Five pills, each with a few people named; the reader has two of them. */
const fivePills: MessageEncoded["reactions"] = ["👍", "🎉", "❤️", "😂", "👀"].map(
  (emoji, index) => ({
    emoji,
    count: index + 2,
    reacted: index % 2 === 0,
    people: [
      { userId: "u-1", name: "Grace Hopper" },
      { userId: "u-2", name: "Alan Turing" },
    ],
  }),
);

/** What each message of a timed list carries: nothing, three pictures, or one file. */
type FilesEach = "none" | "three pictures" | "one file";

/** The files of message `index` for `each`, which is not "none". */
const filesOf = (
  index: number,
  each: Exclude<FilesEach, "none">,
): NonNullable<MessageEncoded["files"]> => {
  if (each === "one file") {
    return [
      {
        id: `f-${index}`,
        name: `report ${index}.pdf`,
        size: 240_000,
        kind: null,
        width: null,
        height: null,
        hasPreview: false,
      },
    ];
  }
  return [1, 2, 3].map((n) => ({
    id: `f-${index}-${n}`,
    name: `photo ${index}-${n}.jpg`,
    size: 900_000,
    kind: "jpeg" as const,
    width: 1600,
    height: 1200,
    hasPreview: true,
  }));
};

/**
 * `count` messages from three people in runs of four; the first person's
 * are the reader's. The last `withPills` carry five pills each, and each
 * carries the files `each` says.
 */
const manyMessages = (count: number, withPills = 0, each: FilesEach = "none"): MessageEncoded[] =>
  Array.from({ length: count }, (_, index) => {
    const person = Math.floor(index / 4) % 3;
    return {
      id: `m-${index + 1}`,
      sequence: index + 1,
      position: index + 1,
      author: {
        userId: person === 0 ? adaAccount.id : `u-${person}`,
        name: ["Ada Lovelace", "Grace Hopper", "Alan Turing"][person]!,
      },
      isOwn: person === 0,
      text: `Message number ${index + 1}, with *some* text and \`code\`.`,
      sentAt: new Date(Date.UTC(2026, 9, 1) + index * 60_000).toISOString(),
      event: null,
      thread: null,
      reply: null,
      mentions: null,
      mentionsReader: false,
      editedAt: index % 5 === 0 ? new Date(Date.UTC(2026, 9, 2)).toISOString() : null,
      change: index % 5 === 0 ? index + 1 : 0,
      canEdit: person === 0,
      deleted: false,
      reactions: index >= count - withPills ? fivePills : [],
      ...(each === "none" ? {} : { files: filesOf(index, each) }),
    };
  });

/**
 * Mounts the list of `count` rows, the last `withPills` with five pills,
 * each with the files `each` says; the time to mount it, and the time of
 * one connection change (the main process saying it is offline, which
 * turns reacting off).
 */
async function timeMount(count: number, withPills = 0, each: FilesEach = "none") {
  const shown: MessagesViewEncoded = {
    ...emptyMessages,
    channel: {
      accountId: adaAccount.id,
      workspaceId: engineId,
      channelId: generalId,
      status: "loaded",
      messages: manyMessages(count, withPills, each),
      hasOlder: false,
      olderStatus: "idle",
      unsent: [],
      unsentReplies: [],
      thread: null,
      sendQueueStatus: "idle",
      queueFull: null,
      savedOnComputer: true,
      edits: [],
      deletes: [],
      editAvailability: "available",
      moderates: false,
      reactionFailures: [],
    },
  };
  const zeke = stubZeke({
    view: { ...emptyView, accounts: [adaAccount] },
    workspaces: {
      _tag: "WorkspacesView",
      accounts: [
        {
          accountId: adaAccount.id,
          status: "loaded",
          workspaces: [{ id: engineId, name: "Analytical Engine", role: "member" }],
        },
      ],
      selected: { accountId: adaAccount.id, workspaceId: engineId },
      notice: null,
    },
    channels: {
      ...emptyChannels,
      workspace: {
        accountId: adaAccount.id,
        workspaceId: engineId,
        status: "loaded",
        channels: [
          {
            id: generalId,
            name: "general",
            visibility: "public",
            isGeneral: true,
            isInChannel: true,
            isCreator: false,
            memberCount: 3,
            conversation: null,
          },
        ],
        selectedChannelId: generalId,
        viewedChannel: null,
        people: null,
        browse: null,
        candidates: null,
      },
    },
    messages: shown,
  });
  const started = performance.now();
  render(<App />);
  const list = await screen.findByRole("region", { name: "Messages in #general" });
  const elapsed = performance.now() - started;
  // The rows alone: a message's pictures and files are list items too.
  expect(list.querySelectorAll("[data-message-id]")).toHaveLength(count);
  const channel = shown.channel;
  if (channel === null) throw new Error("No channel");
  const changeStarted = performance.now();
  act(() => {
    zeke.pushMessages({ ...shown, channel: { ...channel, editAvailability: "offline" } });
  });
  const changed = performance.now() - changeStarted;
  cleanup();
  return { mount: elapsed, change: changed };
}

/** Times as whole milliseconds, for the log. */
const ms = (values: ReadonlyArray<number>) => values.map((value) => Math.round(value)).join(", ");

// Vitest reads `import.meta.env` from the environment; the window's types have no `process`.
describe.runIf(import.meta.env["ZEKE_LIST_BENCHMARK"] !== undefined)(
  "Mounting the main list",
  () => {
    it("times 200 and 1,000 rows, and rows with pills", { timeout: 300_000 }, async () => {
      // A first run warms up the modules and jsdom.
      await timeMount(50);
      await timeMount(50, 50);
      for (const [count, withPills] of [
        [200, 0],
        [200, 50],
        [200, 200],
        [1_000, 0],
      ] as const) {
        const runs = [
          await timeMount(count, withPills),
          await timeMount(count, withPills),
          await timeMount(count, withPills),
        ];
        console.log(
          `${count} rows, ${withPills} with 5 pills: mount ${ms(runs.map((run) => run.mount))} ms; connection change ${ms(runs.map((run) => run.change))} ms`,
        );
        expect(Math.min(...runs.map((run) => run.mount))).toBeGreaterThan(0);
      }
    });

    it("times 200 rows with files", { timeout: 120_000 }, async () => {
      // Warm up each kind of row first.
      await timeMount(50);
      await timeMount(50, 0, "three pictures");
      await timeMount(50, 0, "one file");
      for (const each of ["none", "three pictures", "one file"] as const) {
        const runs = [
          await timeMount(200, 0, each),
          await timeMount(200, 0, each),
          await timeMount(200, 0, each),
        ];
        console.log(`200 rows, ${each} each: ${ms(runs.map((run) => run.mount))} ms`);
        expect(Math.min(...runs.map((run) => run.mount))).toBeGreaterThan(0);
      }
    });
  },
);
