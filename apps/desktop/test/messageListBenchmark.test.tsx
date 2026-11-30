// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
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
 * How long the main list takes to mount 200 and 1,000 rows in jsdom: the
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

/** `count` messages from three people in runs of four; the first person's are the reader's. */
const manyMessages = (count: number): MessageEncoded[] =>
  Array.from({ length: count }, (_, index) => {
    const person = Math.floor(index / 4) % 3;
    return {
      id: `m-${index + 1}`,
      sequence: index + 1,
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
      canDelete: person === 0,
      deleteAs: person === 0 ? ("own" as const) : null,
    };
  });

async function timeMount(count: number) {
  stubZeke({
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
    messages: {
      ...emptyMessages,
      channel: {
        accountId: adaAccount.id,
        workspaceId: engineId,
        channelId: generalId,
        status: "loaded",
        messages: manyMessages(count),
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
      },
    },
  });
  const started = performance.now();
  render(<App />);
  const list = await screen.findByRole("region", { name: "Messages in #general" });
  const elapsed = performance.now() - started;
  expect(within(list).getAllByRole("listitem")).toHaveLength(count);
  cleanup();
  return elapsed;
}

// Vitest reads `import.meta.env` from the environment; the window's types have no `process`.
describe.runIf(import.meta.env["ZEKE_LIST_BENCHMARK"] !== undefined)(
  "Mounting the main list",
  () => {
    it("times 200 and 1,000 rows", { timeout: 120_000 }, async () => {
      // A first run warms up the modules and jsdom.
      await timeMount(50);
      for (const count of [200, 1_000]) {
        const runs = [await timeMount(count), await timeMount(count), await timeMount(count)];
        console.log(`${count} rows: ${runs.map((run) => Math.round(run)).join(", ")} ms`);
        expect(Math.min(...runs)).toBeGreaterThan(0);
      }
    });
  },
);
