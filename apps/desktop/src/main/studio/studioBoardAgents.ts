import {
  applyStudioBoardOps,
  outermostBoardItems,
  type StudioBoardRunChanges,
  studioBoardItemMark,
  studioBoardRunItemIds,
  studioBoardText,
} from "@zeke/doc-format/studioBoardAgents";
import { emptyStudioBoardBody } from "@zeke/doc-format/whiteboardFile";
import type { StudioDocumentOpFailureWire, StudioDocumentPatchOp, StudioScope } from "@zeke/shared";
import { studioBoardRunShownItems } from "@zeke/shared/studioBoardRuns";
import {
  extractStudioBoardBodyFromEnvelope,
  type StudioBoardBody,
  studioBoardVersion,
} from "@zeke/shared/studioBoards";
import {
  type StudioDocumentEnvelope,
  studioMaxBoardItemsRead,
} from "@zeke/shared/studioDocumentContracts";
import { failDocOp } from "./studioDocumentValidation.ts";

/**
 * What an agent gets of a private whiteboard, and what it may change there.
 * An agent reads the board as text and changes it with `boardOps` only, on
 * the board as it is now: the revision it read decides nothing, so two
 * agents and the person never turn each other away over it. What counts is
 * each item it changes, and the title when it gives one, which must still be
 * as this chat last saw it.
 */

const guideHint =
  'Call studio_document_guide({ kind: "whiteboard" }) for the operations and working examples.';

export interface StudioBoardAgent {
  readonly scope: StudioScope;
  readonly chatId?: string | null;
}

type Edited =
  | {
      readonly ok: true;
      readonly document: StudioDocumentEnvelope;
      readonly ids: Readonly<Record<string, string>>;
    }
  | StudioDocumentOpFailureWire;

/** How many boards' views are remembered: one for each chat and board it works on. */
const maxViews = 64;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The items of `document` the open board outlines for `changes`. */
export const outlinedBoardItems = (
  document: StudioDocumentEnvelope,
  changes: StudioBoardRunChanges,
): ReadonlyArray<string> => {
  const board = extractStudioBoardBodyFromEnvelope(document);
  return board === null
    ? []
    : outermostBoardItems(board, studioBoardRunItemIds(changes)).slice(0, studioBoardRunShownItems);
};

/** The operations in `body`; a refusal for anything else an agent sent in their place. */
const boardOpsIn = (
  body: Readonly<Record<string, unknown>>,
):
  | { readonly ok: true; readonly boardOps: ReadonlyArray<unknown> }
  | StudioDocumentOpFailureWire => {
  const { boardOps, ...others } = body;
  return Array.isArray(boardOps) && Object.keys(others).length === 0
    ? { ok: true, boardOps }
    : failDocOp(
        "invalid_payload",
        `A whiteboard's body is { boardOps: [...] } and nothing else: its items are changed with operations. ${guideHint}`,
      );
};

const keyOf = ({ scope, chatId }: StudioBoardAgent, fileId: string) =>
  JSON.stringify([scope.accountId, scope.workspaceId, chatId ?? null, fileId]);

/** What a chat last saw of a board. */
interface View {
  /** `null` while it has not seen it. */
  title: string | null;
  /** How each item was. */
  readonly items: Map<string, string>;
}
const emptyView = (): View => ({ title: null, items: new Map() });
const viewOf = (title: string, body: StudioBoardBody): View => ({
  title,
  items: new Map(body.items.map((item) => [item.id, studioBoardItemMark(item)])),
});

const newerFormat = failDocOp(
  "unsupported_format",
  "A newer version of Zeke made this whiteboard. It can be read here, not changed.",
);
/** The refusal to change a board in a newer app's format; `null` for one this app writes. */
export const newerBoardRefusal = (document: StudioDocumentEnvelope) =>
  (extractStudioBoardBodyFromEnvelope(document)?.version ?? 0) > studioBoardVersion
    ? newerFormat
    : null;

/** `document` with the board as text and without its file's parts. */
const asText = (document: StudioDocumentEnvelope, body: Readonly<Record<string, unknown>>) => ({
  ...document,
  assets: [],
  body,
});

const notRead = failDocOp("invalid_payload", "This file does not read as a whiteboard.");

export const makeStudioBoardAgents = () => {
  const views = new Map<string, View>();
  const remember = (key: string, view: View) => {
    views.delete(key);
    views.set(key, view);
    const [oldest] = views.keys();
    if (views.size > maxViews && oldest !== undefined) views.delete(oldest);
  };
  return {
    /** The board as text; what it shows counts as seen. An older version is only looked at. */
    read: (
      agent: StudioBoardAgent,
      fileId: string,
      document: StudioDocumentEnvelope,
      request: {
        readonly page?: number;
        readonly itemIds?: ReadonlyArray<string>;
        readonly isLatest: boolean;
      },
    ): { readonly ok: true; readonly document: StudioDocumentEnvelope } | typeof notRead => {
      const board = extractStudioBoardBodyFromEnvelope(document);
      if (board === null) return notRead;
      const { page, itemIds, isLatest } = request;
      const { text, shownIds, missingIds, ...pages } = studioBoardText(board, {
        title: document.title,
        ...(page === undefined ? {} : { page }),
        ...(itemIds === undefined ? {} : { itemIds }),
      });
      if (isLatest) {
        const key = keyOf(agent, fileId);
        const view = views.get(key) ?? emptyView();
        view.title = document.title;
        const shown = new Set(shownIds);
        for (const item of board.items) {
          if (shown.has(item.id)) view.items.set(item.id, studioBoardItemMark(item));
        }
        remember(key, view);
      }
      return {
        ok: true,
        document: asText(document, {
          board: text,
          ...pages,
          ...(missingIds.length === 0 ? {} : { notOnTheBoard: missingIds }),
        }),
      };
    },

    /** The board a create makes: `initialBody`'s operations on an empty one. */
    create: (document: StudioDocumentEnvelope): Edited => {
      const { body = { boardOps: [] } } = document;
      const read = boardOpsIn(body);
      if (!read.ok) return read;
      if (read.boardOps.length === 0) {
        return { ok: true, document: { ...document, body: emptyStudioBoardBody }, ids: {} };
      }
      const applied = applyStudioBoardOps(emptyStudioBoardBody, read.boardOps, new Map());
      return applied.ok
        ? { ok: true, document: { ...document, body: applied.body }, ids: applied.ids }
        : failureOf(applied.problems);
    },

    /**
     * `document` with an agent's patch applied. `isCurrent` says whether the
     * version it named is the latest: it stands in for a view this process
     * does not have, as after a restart.
     */
    edit: (
      agent: StudioBoardAgent,
      fileId: string,
      document: StudioDocumentEnvelope,
      ops: ReadonlyArray<StudioDocumentPatchOp>,
      latest: {
        readonly isCurrent: boolean;
        readonly versionId: string;
        readonly versionNumber: number;
      },
    ): Edited => {
      const board = extractStudioBoardBodyFromEnvelope(document);
      if (board === null) return notRead;
      const newer = newerBoardRefusal(document);
      if (newer !== null) return newer;
      let { title } = document;
      let boardOps: ReadonlyArray<unknown> | null = null;
      for (const op of ops) {
        if (op.op === "set_title" && op.title.trim() !== "") {
          title = op.title;
        } else if (op.op === "replace_body" && boardOps === null) {
          const read = boardOpsIn(op.body);
          if (!read.ok) return read;
          ({ boardOps } = read);
        } else {
          return failDocOp(
            "invalid_payload",
            `A whiteboard's patch takes set_title and one replace_body with { boardOps: [...] }. ${guideHint}`,
          );
        }
      }
      const key = keyOf(agent, fileId);
      const view =
        views.get(key) ?? (latest.isCurrent ? viewOf(document.title, board) : emptyView());
      if (title !== document.title && view.title !== document.title) {
        const isKnown = view.title !== null;
        // Told what it is now, giving another is a choice made knowing it.
        view.title = document.title;
        remember(key, view);
        return failDocOp(
          "version_conflict",
          `Nothing was changed. set_title: ${isKnown ? "the title changed since you read it" : "you have not read the title yet"}. Now: ${JSON.stringify(document.title)}. If yours still makes sense, send it again.`,
          { versionId: latest.versionId, versionNumber: latest.versionNumber },
        );
      }
      if (boardOps === null) return { ok: true, document: { ...document, title }, ids: {} };
      const applied = applyStudioBoardOps(board, boardOps, view.items);
      if (applied.ok) {
        remember(key, view);
        return { ok: true, document: { ...document, title, body: applied.body }, ids: applied.ids };
      }
      const shown = new Set(applied.shownIds);
      if (shown.size > 0) {
        // The refusal says what these are now, so sending the operation again is a choice made knowing it.
        for (const item of board.items) {
          if (shown.has(item.id)) view.items.set(item.id, studioBoardItemMark(item));
        }
        remember(key, view);
      }
      return failureOf(applied.problems, latest);
    },

    /** An earlier state `agent` brought back: what that changed is its own doing, and no news to it. */
    restored: (
      agent: StudioBoardAgent,
      fileId: string,
      document: StudioDocumentEnvelope,
      changes: StudioBoardRunChanges,
    ): void => {
      const board = extractStudioBoardBodyFromEnvelope(document);
      if (board === null) return;
      const key = keyOf(agent, fileId);
      const view = views.get(key) ?? emptyView();
      if (changes.title !== null) view.title = document.title;
      const changed = new Set(studioBoardRunItemIds(changes));
      for (const item of board.items) {
        if (changed.has(item.id)) view.items.set(item.id, studioBoardItemMark(item));
      }
      remember(key, view);
    },

    /** What an agent is told of its own change, once it is saved: the items it is about, as they are now. */
    saved: (
      agent: StudioBoardAgent,
      fileId: string,
      document: StudioDocumentEnvelope,
      changes: StudioBoardRunChanges,
      ids: Readonly<Record<string, string>>,
      previous: StudioDocumentEnvelope | null,
    ): StudioDocumentEnvelope => {
      const board = extractStudioBoardBodyFromEnvelope(document);
      if (board === null) return asText(document, {});
      const key = keyOf(agent, fileId);
      const view = views.get(key) ?? emptyView();
      view.title = document.title;
      const before = new Map(
        previous === null
          ? []
          : (extractStudioBoardBodyFromEnvelope(previous)?.items ?? []).map((item) => [
              item.id,
              item,
            ]),
      );
      const changed = studioBoardRunItemIds(changes);
      const itemIds = changed.slice(0, studioMaxBoardItemsRead);
      const { text, shownIds } = studioBoardText(board, { title: document.title, itemIds });
      const shown = new Set(shownIds);
      const touched = new Set(changed);
      for (const item of board.items) {
        if (shown.has(item.id)) {
          view.items.set(item.id, studioBoardItemMark(item));
        } else if (touched.has(item.id)) {
          // Carried along by a frame, say: what someone did to it unseen stays unseen.
          const was = before.get(item.id);
          const isKnown = was === undefined || view.items.get(item.id) === studioBoardItemMark(was);
          if (isKnown) view.items.set(item.id, studioBoardItemMark(item));
        }
      }
      remember(key, view);
      return asText(document, {
        changed: text,
        ...(changed.length > itemIds.length
          ? { note: `${changed.length} items changed; these are the first ${itemIds.length}.` }
          : {}),
        ...(Object.keys(ids).length === 0 ? {} : { ids }),
      });
    },
  };
};

export type StudioBoardAgents = ReturnType<typeof makeStudioBoardAgents>;

const failureOf = (
  problems: Extract<ReturnType<typeof applyStudioBoardOps>, { ok: false }>["problems"],
  latest?: { readonly versionId: string; readonly versionNumber: number },
): StudioDocumentOpFailureWire => {
  const issues = problems.map(({ index, op, code, message }) => ({
    path: index === null ? "boardOps" : `boardOps[${index}]${op === null ? "" : ` (${op})`}`,
    code,
    message,
  }));
  const [first] = issues;
  const code = first?.code ?? "invalid_payload";
  const others = issues.length - 1;
  return failDocOp(
    code,
    `Nothing was changed. ${first === undefined ? "" : `${first.path}: ${first.message}`}${
      others > 0 ? ` ${others} more in validationIssues.` : ""
    }${code === "version_conflict" ? "" : ` ${guideHint}`}`,
    latest === undefined
      ? undefined
      : { versionId: latest.versionId, versionNumber: latest.versionNumber },
    others > 0 ? issues : undefined,
  );
};

/** Whether an agent's create carries a whiteboard's file in place of operations. */
export const carriesBoardFile = (request: unknown): boolean =>
  isRecord(request) && (request["initialDocument"] ?? request["initialAssets"]) !== undefined;
