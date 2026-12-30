import type { AnsweredBoardCard, BoardCardSource } from "@zeke/board-editor/cardAnswers";
import { keyOf } from "@zeke/board-editor/cardContents";
import type { ApiFailure, ApiResult } from "../src/lib/apiClient.ts";
import type { DocAgentRunDetailShown } from "@zeke/shared/docAgentRunsView";
import type { BoardCardState } from "../src/lib/boardCardWire.ts";
import type { Doc, DocComment, SearchHit } from "../src/lib/wire.ts";
import type { DocServicesOptions } from "../src/state/docServices.ts";
import type { DocsListSnapshot } from "../src/state/docsListController.ts";
import { fakeDocMediaApi } from "./docMediaFakes.ts";

const unused = () => Promise.reject(new Error("Not asked for here."));
const gone: ApiFailure = { kind: "refused", tag: "DocNotFound", status: 404 };
const nothing = (): void => undefined;

/** The server's answers about one whiteboard's cards and comments, and what it was asked. */
export const fakeBoardServer = () => {
  const cards = new Map<string, AnsweredBoardCard>();
  const states = new Map<string, BoardCardState>();
  let comments: ReadonlyArray<DocComment> = [];
  let hits: ReadonlyArray<SearchHit> = [];
  let agentRuns: ReadonlyArray<DocAgentRunDetailShown> = [];
  let undoneTo: DocAgentRunDetailShown | null = null;
  let failure: ApiFailure | null = null;
  let gate: Promise<void> | null = null;
  const asked: Array<string> = [];
  const created: Array<unknown> = [];
  const media = fakeDocMediaApi();

  /** Read when it is asked, and answered once the gate is open, as a slow network does. */
  const answer = async <A>(what: string, read: () => A | null): Promise<ApiResult<A>> => {
    asked.push(what);
    const failed = failure;
    const value = read();
    await gate;
    if (failed !== null) return { ok: false, error: failed };
    return value === null ? { ok: false, error: gone } : { ok: true, value };
  };
  const api: DocServicesOptions["api"] = {
    ...media.api,
    checkDocLive: unused,
    createDoc: unused,
    deleteDoc: unused,
    renameDoc: unused,
    getDocDetails: unused,
    shareDoc: unused,
    unshareDoc: unused,
    setDocPublicLink: unused,
    searchDocShareSlackPeople: unused,
    listDocAgentRuns: () => answer("agentRuns", () => ({ runs: agentRuns.map(({ run }) => run) })),
    getDocAgentRun: (_token, _workspaceId, _docId, runId) =>
      answer(`agentRun ${runId}`, () => agentRuns.find(({ run }) => run.id === runId) ?? null),
    undoDocAgentRun: (_token, _workspaceId, _docId, runId) =>
      answer(`undo ${runId}`, () => {
        if (undoneTo !== null) agentRuns = [undoneTo];
        return undoneTo;
      }),
    listDocVersions: unused,
    getDocVersion: unused,
    copyDocVersion: unused,
    listDocComments: () =>
      answer("comments", () => ({ _tag: "DocCommentList" as const, comments })),
    createDocComment: (_token, _workspaceId, _docId, comment) =>
      answer("comment", () => {
        created.push(comment);
        const made = commentOf(created.length, { body: comment.body, quote: comment.quote });
        comments = [...comments, made];
        return made;
      }),
    replyToDocComment: unused,
    setDocCommentResolved: unused,
    searchWorkspace: (_token, _workspaceId, search) =>
      answer(`search ${search?.tab ?? ""}`, () => ({
        _tag: "SearchResults" as const,
        tab: search?.tab ?? "messages",
        hits: hits.filter((hit) => (hit["_tag"] === "SearchDocHit") === (search?.tab === "docs")),
        nextCursor: null,
      })),
    whiteboardCards: (_token, _workspaceId, sources) =>
      answer(`cards ${String(sources.length)}`, () =>
        sources.map((source) => cards.get(keyOf(source)) ?? { _tag: "WhiteboardCardLocked" }),
      ),
    whiteboardCardState: (_token, _workspaceId, _kind, docId) =>
      answer(`state ${docId}`, () => states.get(docId) ?? null),
  };
  return {
    api,
    asked,
    created,
    cards,
    states,
    media,
    set: (source: BoardCardSource, card: AnsweredBoardCard | null) => {
      if (card === null) cards.delete(keyOf(source));
      else cards.set(keyOf(source), card);
    },
    setComments: (next: ReadonlyArray<DocComment>) => {
      comments = next;
    },
    /** What agents changed on the board, and what an Undo makes of it. */
    setAgentRuns: (
      next: ReadonlyArray<DocAgentRunDetailShown>,
      afterUndo: DocAgentRunDetailShown | null = null,
    ) => {
      agentRuns = next;
      undoneTo = afterUndo;
    },
    setHits: (next: ReadonlyArray<SearchHit>) => {
      hits = next;
    },
    /** Every request fails with this; `null` for a server that answers. */
    fail: (next: ApiFailure | null) => {
      failure = next;
    },
    /** Answers wait until the returned is called. */
    hold: () => {
      let open = nothing;
      gate = new Promise((resolve) => {
        open = resolve;
      });
      return () => {
        gate = null;
        open();
      };
    },
  };
};

export type FakeBoardServer = ReturnType<typeof fakeBoardServer>;

export const commentIdOf = (index: number) =>
  `cccccccc-cccc-4ccc-8ccc-${String(index).padStart(12, "0")}`;

export const commentOf = (index: number, over: Partial<DocComment> = {}): DocComment => ({
  _tag: "DocComment",
  id: commentIdOf(index),
  docId: "00000000-0000-4000-8000-000000000001",
  authorId: "bram",
  authorName: "Bram",
  authorImage: null,
  body: "Is this still true?",
  quote: "",
  targetBlockId: null,
  mentionedUserIds: [],
  createdAt: `2026-12-01T10:0${String(index % 10)}:00.000Z`,
  resolvedAt: null,
  resolvedByUserId: null,
  resolvedByName: null,
  replies: [],
  ...over,
});

/** The workspace's docs, as the server or the phone's copy lists them. */
export const fakeDocsList = () => {
  let snapshot: DocsListSnapshot = {
    status: "loading",
    fromCache: false,
    docs: [],
    folders: [],
    unsentDocIds: [],
    problem: null,
    creating: false,
  };
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    list: (docs: ReadonlyArray<Doc>, over: Partial<DocsListSnapshot> = {}) => {
      snapshot = { ...snapshot, status: "ready", problem: null, fromCache: false, docs, ...over };
      for (const listener of listeners) listener();
    },
  };
};

export { pngBytes as validPng } from "./docMediaFakes.ts";
