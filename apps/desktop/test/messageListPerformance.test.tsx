// @vitest-environment jsdom
import { act, cleanup, render, screen, within } from "@testing-library/react";
import type { MessagesViewEncoded } from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { formatTime, layoutMessages } from "../src/renderer/lib/messageGroups.ts";
import { adaAccount, emptyChannels, emptyMessages, emptyView, stubZeke } from "./fakeZeke.tsx";

// The real functions, watched: every message row formats its time once
// each time it renders, so the calls count the rows that rendered.
vi.mock("../src/renderer/lib/messageGroups.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/renderer/lib/messageGroups.ts")>();
  return { ...original, formatTime: vi.fn<typeof original.formatTime>(original.formatTime) };
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const engineId = "w-engine";
const generalId = "c-general";
type MessageEncoded = NonNullable<MessagesViewEncoded["channel"]>["messages"][number];

/**
 * `count` messages from three people taking turns in runs of four, a
 * minute apart, as fresh objects each time, as every push from the main
 * process is.
 */
const manyMessages = (count: number): MessageEncoded[] =>
  Array.from({ length: count }, (_, index) => {
    const person = Math.floor(index / 4) % 3;
    return {
      id: `m-${index + 1}`,
      sequence: index + 1,
      author: {
        userId: `u-${person}`,
        name: ["Ada Lovelace", "Grace Hopper", "Alan Turing"][person]!,
      },
      isOwn: false,
      text: `Message number ${index + 1}, with **some** text and \`code\`.`,
      sentAt: new Date(Date.UTC(2026, 9, 1) + index * 60_000).toISOString(),
    };
  });

const messagesView = (messages: MessageEncoded[]): MessagesViewEncoded => ({
  ...emptyMessages,
  channel: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    channelId: generalId,
    status: "loaded",
    messages,
    hasOlder: false,
    olderStatus: "idle",
    unsent: null,
  },
});

describe("A long history", () => {
  it("lays out 5,000 messages quickly, and a push that adds one renders about one row", async () => {
    const messages = manyMessages(5_000);
    const start = performance.now();
    const layout = layoutMessages(messages, new Date("2026-11-25T12:00:00.000Z"));
    expect(layout).toHaveLength(5_000);
    expect(performance.now() - start).toBeLessThan(500);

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
            },
          ],
          selectedChannelId: generalId,
          viewedChannel: null,
          people: null,
          browse: null,
        },
      },
      messages: messagesView(manyMessages(5_000)),
    });
    render(<App />);
    const list = await screen.findByRole(
      "region",
      { name: "Messages in #general" },
      { timeout: 30_000 },
    );
    expect(within(list).getAllByRole("listitem")).toHaveLength(5_000);

    const renders = vi.mocked(formatTime);
    renders.mockClear();
    const pushStart = performance.now();
    act(() => zeke.pushMessages(messagesView(manyMessages(5_001))));
    const pushTime = performance.now() - pushStart;
    expect(within(list).getAllByRole("listitem")).toHaveLength(5_001);
    // Only the new row renders; the 5,000 others compare equal and are skipped.
    expect(renders).toHaveBeenCalledTimes(1);
    // Generous, for a slow machine: rendering all 5,000 rows again takes far longer.
    expect(pushTime).toBeLessThan(2_000);
  }, 60_000);
});
