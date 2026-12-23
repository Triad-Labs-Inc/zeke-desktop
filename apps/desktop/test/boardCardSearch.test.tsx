import type { BoardCardResults } from "@zeke/board-editor";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type BoardCardSearchSources,
  searchBoardCards,
  searchPauseMs,
} from "../src/renderer/lib/boardCardSearch.ts";
import type { SearchAnswer, SearchHitEncoded } from "../src/searchIpc.ts";
import { cardUuid } from "./boardCardFixtures.ts";
import { fakeDoc } from "./fakeDocs.ts";

/** What a whiteboard's "+" finds: recent things first, then the window's docs and the server's hits. */

const sources: BoardCardSearchSources = {
  docs: [
    fakeDoc("notes", "Exit interviews", { editedAt: "2026-12-01T08:00:00.000Z" }),
    fakeDoc("sheet", "Week-one retention", {
      kind: "sheets",
      editedAt: "2026-11-01T08:00:00.000Z",
    }),
    fakeDoc("deck", "Q4 business review", {
      kind: "slides",
      editedAt: "2026-12-01T09:00:00.000Z",
    }),
    fakeDoc("board", "Retention board", { kind: "whiteboard" }),
  ],
  recentDocIds: ["sheet", "board"],
  recentMessages: [
    {
      channelId: cardUuid(1),
      messageId: cardUuid(2),
      author: "Dev",
      text: "Third customer, <@maya>",
      fileCount: 0,
      place: "# support",
      isConversation: false,
    },
  ],
  viewerId: "ada",
  personOf: (id) => (id === "maya" ? "Maya" : undefined),
};

const place = {
  channelVisibility: "public",
  people: [],
  slackPeople: [],
} as const;

const messageHit = (n: number, excerpt: string): SearchHitEncoded => ({
  _tag: "SearchMessageHit",
  messageId: cardUuid(n),
  sequence: 1,
  parentMessageId: null,
  channelId: cardUuid(1),
  channelKind: "conversation",
  channelName: null,
  ...place,
  people: [
    { userId: "ada", name: "Ada", image: null, isInWorkspace: true },
    { userId: "grace", name: "Grace Hopper", image: null, isInWorkspace: true },
  ],
  author: { _tag: "Person", userId: "grace", name: "Grace Hopper", image: null },
  slackAuthor: null,
  excerpt,
  excerptCutBefore: true,
  excerptCut: false,
  createdAt: "2026-12-01T08:00:00.000Z",
  replyCount: 0,
  fileCount: 0,
  hasLink: false,
});

const docHit = (docId: string, title: string, docKind: "doc" | "whiteboard"): SearchHitEncoded => ({
  _tag: "SearchDocHit",
  docId,
  docKind,
  spaceId: null,
  title,
  ownerId: "ada",
  ownerName: "Ada",
  isOwner: true,
  isShared: false,
  role: "edit",
  sharedChannelNames: [],
  excerpt: "",
  excerptCutBefore: false,
  excerptCut: false,
  editedAt: "2026-12-01T08:00:00.000Z",
  updatedAt: "2026-12-01T08:00:00.000Z",
});

const page = (tab: "docs" | "messages", hits: ReadonlyArray<SearchHitEncoded>): SearchAnswer => ({
  status: "loaded",
  results: { _tag: "SearchResults", tab, hits, nextCursor: null },
});

const find = (
  query: string,
  search: Parameters<typeof searchBoardCards>[0] = () => Promise.resolve(page("docs", [])),
) => {
  const heard: Array<BoardCardResults> = [];
  const stop = searchBoardCards(search, sources, query, (found) => heard.push(found));
  const lines = () => heard.at(-1)!.results.map(({ title, detail }) => `${title} | ${detail}`);
  return { heard, stop, lines };
};

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('what "+" finds', () => {
  it("is what was opened and written lately, never a whiteboard, without asking the server", async () => {
    const search = vi.fn<Parameters<typeof searchBoardCards>[0]>();
    const { lines, heard } = find("", search);
    expect(lines()).toEqual([
      "Week-one retention | Sheet",
      "Q4 business review | Slides",
      "Exit interviews | Doc",
      "Dev: Third customer, @Maya | Message in # support",
    ]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(search).not.toHaveBeenCalled();
    expect(heard).toHaveLength(1);
  });

  it("narrows at once, then adds what the server finds, each once", async () => {
    const { lines, heard } = find("ret", ({ tab }) =>
      Promise.resolve(
        tab === "docs"
          ? page("docs", [
              docHit("sheet", "Week-one retention", "doc"),
              docHit("other", "Hiring", "doc"),
              docHit("b", "Retention ideas", "whiteboard"),
            ])
          : page("messages", [messageHit(3, "the **retention** call")]),
      ),
    );
    expect(lines()).toEqual(["Week-one retention | Sheet"]);
    expect(heard[0]!.isSearching).toBe(true);
    await vi.advanceTimersByTimeAsync(searchPauseMs);
    expect(lines()).toEqual([
      "Week-one retention | Sheet",
      "Hiring | Doc",
      "Grace Hopper: …the retention call | Message with Grace Hopper",
    ]);
    expect(heard.at(-1)!.isSearching).toBe(false);
  });

  it("asks once the person stops typing, and says nothing after it was stopped", async () => {
    const search = vi.fn<Parameters<typeof searchBoardCards>[0]>(() =>
      Promise.resolve(page("docs", [])),
    );
    const first = find("r", search);
    first.stop();
    const second = find("re", search);
    await vi.advanceTimersByTimeAsync(searchPauseMs - 1);
    expect(search).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    second.stop();
    await vi.advanceTimersByTimeAsync(10);
    expect(search).toHaveBeenCalledTimes(2);
    expect(first.heard).toHaveLength(1);
    expect(second.heard).toHaveLength(1);
  });

  it("keeps what is at hand when the server cannot be reached, and says so", async () => {
    const { lines, heard } = find("ret", () => Promise.reject(new Error("offline")));
    await vi.advanceTimersByTimeAsync(searchPauseMs);
    expect(lines()).toEqual(["Week-one retention | Sheet"]);
    expect(heard.at(-1)!.problem).toMatch(/could not search/);
  });
});
