import type { UnreadViewEncoded } from "@zeke/shared";
import { describe, expect, it } from "vitest";
import {
  longThreadReplies,
  type MissionSceneFacts,
  missionSceneOf,
} from "../src/renderer/lib/missionScene.ts";
import { growStudioThreadForest } from "../src/renderer/lib/studioThreadTree.ts";
import type { FollowedThread, WorkspaceThreads } from "../src/renderer/lib/useFollowedThreads.ts";
import type { WorkspaceInbox } from "../src/renderer/lib/useInbox.ts";
import {
  asksPerson,
  fakeRun,
  type FakeThread,
  fakeThread,
  running,
} from "./studioThreadFixtures.ts";

const accountId = "a-ada";
const workspaceId = "w-engine";

type Channel = UnreadViewEncoded["workspaces"][number]["channels"][number];

const channel = (channelId: string, unreadCount: number, mentionCount = 0): Channel => ({
  channelId,
  unreadCount,
  mentionCount,
});

const unreadOf = (
  channels: ReadonlyArray<Channel>,
  muted: ReadonlyArray<string> = [],
): UnreadViewEncoded => ({
  _tag: "UnreadView",
  newLine: null,
  workspaces: [
    // The same account's other workspace never counts.
    {
      accountId,
      workspaceId: "w-other",
      channels: [channel("other", 40, 9)],
      notifySettings: [],
    },
    {
      accountId,
      workspaceId,
      channels,
      notifySettings: muted.map((channelId) => ({ channelId, setting: "nothing" as const })),
    },
  ],
});

const thread = (replyCount: number, hasNew = true, channelId = "c"): FollowedThread => ({
  channelId,
  channelKind: "channel",
  channelName: "engine",
  channelVisibility: "public",
  people: [],
  slackPeople: [],
  parentMessageId: `m-${replyCount}`,
  parentSequence: 1,
  parentAuthor: null,
  parentSlackAuthor: null,
  parentExcerpt: "Secret words",
  parentExcerptCut: false,
  parentCreatedAt: "2026-01-05T09:00:00.000Z",
  parentFileCount: 0,
  replyCount,
  lastReplyAt: "2026-01-05T09:00:00.000Z",
  lastReplySequence: 2,
  lastSeenSequence: 1,
  recentRepliers: [],
  latestReply: null,
  following: true,
  hasNew,
});

const threadsOf = (...items: ReadonlyArray<FollowedThread>): WorkspaceThreads => ({
  accountId,
  workspaceId,
  items,
  hasMore: false,
  hasUnread: items.some(({ hasNew }) => hasNew),
  unreadsOnly: false,
  status: "loaded",
  loadingMore: false,
  error: null,
});

const inboxWith = (unreadCount: number): WorkspaceInbox => ({
  accountId,
  workspaceId,
  filter: "all",
  unreadsOnly: false,
  items: [],
  unreadCount,
  hasMore: false,
  loadingMore: false,
  markingAllRead: false,
  status: "loaded",
  error: null,
});

const studioOf = (...threads: ReadonlyArray<FakeThread>) =>
  growStudioThreadForest(threads.map(fakeThread));

const approval = { activeRunStatus: "waiting_approval", pendingApprovalCount: 1 } as const;

const sceneOf = (facts: Partial<MissionSceneFacts>) =>
  missionSceneOf({
    accountId,
    workspaceId,
    unread: unreadOf([]),
    threads: threadsOf(),
    inbox: inboxWith(0),
    studio: studioOf(),
    runs: [],
    ...facts,
  });

/** With a long thread too, and channel `b` muted. */
const mentions = (...channels: ReadonlyArray<Channel>) =>
  sceneOf({ unread: unreadOf(channels, ["b"]), threads: threadsOf(thread(438)) });

describe("the scene in Mission Control", () => {
  it("names the agent that waits for a yes, before anything else", () => {
    const scene = sceneOf({
      studio: studioOf({ id: "ask", ...approval }, { id: "busy", ...running }),
      runs: [fakeRun("ask", "waiting_approval"), fakeRun("busy")],
      unread: unreadOf([channel("c", 5, 5)]),
      threads: threadsOf(thread(438)),
    });
    expect(scene).toEqual({
      kind: "waiting",
      headline: ["Claude Code needs", "a yes."],
      detail: "Honk has the ring",
      providers: ["claude-code"],
    });
  });

  it("counts the agents when several wait, not their approvals", () => {
    const scene = sceneOf({
      studio: studioOf(
        { id: "one", ...approval, pendingApprovalCount: 3 },
        { id: "two", ...approval },
      ),
    });
    expect(scene?.headline).toEqual(["2 agents need", "a yes."]);
  });

  it("says an agent asks a question, and names none it does not know", () => {
    expect(sceneOf({ studio: studioOf({ id: "ask", ...asksPerson }) })?.headline).toEqual([
      "An agent needs",
      "an answer.",
    ]);
  });

  it("does not wait on an agent that is being stopped", () => {
    const studio = studioOf({
      id: "stopping",
      activeRunStatus: "cancelling",
      pendingApprovalCount: 1,
    });
    expect(sceneOf({ studio })?.kind).toBe("working");
  });

  it("counts this workspace's unread mentions, a muted channel's too", () => {
    expect(mentions(channel("a", 4, 2), channel("b", 0, 1))).toMatchObject({
      kind: "mention",
      headline: ["Zeke heard", "your name."],
      detail: "3 mentions",
    });
    expect(mentions(channel("a", 1, 1))?.detail).toBe("1 mention");
    // The server stops counting at 100 in a channel.
    expect(mentions(channel("a", 100, 100))?.detail).toBe("99+ mentions");
  });

  it("tells the longest followed thread with news, once it is long", () => {
    expect(
      sceneOf({ threads: threadsOf(thread(120), thread(1438), thread(9000, false)) }),
    ).toMatchObject({
      kind: "replies",
      headline: ["1,438 replies.", "Honk is in there."],
      detail: null,
    });
    expect(sceneOf({ threads: threadsOf(thread(longThreadReplies)) })?.kind).toBe("replies");
    expect(sceneOf({ threads: threadsOf(thread(longThreadReplies - 1)) })?.kind).toBe("quiet");
  });

  it("leaves a long thread in a muted channel alone", () => {
    expect(
      sceneOf({ unread: unreadOf([], ["loud"]), threads: threadsOf(thread(438, true, "loud")) })
        ?.kind,
    ).toBe("quiet");
  });

  it("shows each agent at work once, and none that only waits its turn", () => {
    expect(
      sceneOf({
        studio: studioOf({ id: "a", ...running }, { id: "b", ...running }),
        runs: [fakeRun("a"), fakeRun("b")],
      }),
    ).toEqual({
      kind: "working",
      headline: ["Agents at work."],
      detail: "Byte says just one more bug",
      providers: ["claude-code"],
    });
    expect(sceneOf({ studio: studioOf({ id: "a", activeRunStatus: "queued" }) })?.kind).toBe(
      "quiet",
    );
  });

  it("says nothing needs you only when that is so", () => {
    expect(sceneOf({})).toMatchObject({
      kind: "quiet",
      headline: ["All quiet."],
      detail: "Nothing needs you.",
    });
    const nearly = (facts: Partial<MissionSceneFacts>, detail: string) =>
      expect(sceneOf(facts)).toMatchObject({ kind: "quiet", headline: ["Nearly quiet."], detail });
    nearly(
      { unread: unreadOf([channel("a", 2), channel("b", 1), channel("c", 7)], ["c"]) },
      "3 unread messages",
    );
    nearly(
      { studio: studioOf({ id: "cut", lastRunStatus: "interrupted" }) },
      "1 interrupted thread",
    );
    nearly({ inbox: inboxWith(2) }, "2 new in your Inbox");
    nearly({ threads: threadsOf(thread(5)) }, "New replies in your threads");
  });

  it("never says all is quiet while a part is not known", () => {
    expect(sceneOf({ unread: undefined })).toBeNull();
    expect(sceneOf({ unread: { _tag: "UnreadView", workspaces: [], newLine: null } })).toBeNull();
    expect(sceneOf({ threads: undefined })).toBeNull();
    expect(sceneOf({ threads: { ...threadsOf(), status: "error" } })).toBeNull();
    expect(sceneOf({ inbox: undefined })).toBeNull();
    expect(sceneOf({ studio: undefined })).toBeNull();
    // What it does know, it says.
    expect(sceneOf({ studio: undefined, unread: unreadOf([channel("a", 1, 1)]) })?.kind).toBe(
      "mention",
    );
  });
});
