import { studioThreadTitle } from "./studioProjects.ts";
import { type StudioThreadNode, studioThreadsInside } from "./studioThreadTree.ts";

/**
 * A thread's whole tree as the rows of the Threads pane, in the order they
 * show. One flat list, so that a row which moves, finishes or gets another
 * parent stays the same row, with its focus and place. Pure, and never
 * recursive, since trees may be any depth.
 */

interface RowPlace {
  /** The same for as long as the row is about the same thread. */
  readonly key: string;
  /** The thread it is directly inside of; `null` for the main one. */
  readonly parent: { readonly chatId: string; readonly title: string } | null;
  /** 1 for the main thread, 2 for the ones directly inside it, and so on. */
  readonly level: number;
  /** Its place among the rows directly inside the same thread, from 1. */
  readonly position: number;
  readonly setSize: number;
}

export type StudioThreadPaneRow =
  | (RowPlace & {
      readonly kind: "thread";
      readonly node: StudioThreadNode;
      readonly isDone: boolean;
    })
  | (RowPlace & {
      readonly kind: "done_line";
      readonly done: ReadonlyArray<StudioThreadNode>;
      readonly isOpen: boolean;
    });

export const studioThreadRowKey = (chatId: string): string => `thread:${chatId}`;
const doneLineKey = (parentId: string): string => `done:${parentId}`;

const nothingKept: ReadonlySet<string> = new Set();

/** The thread and every one it is inside of, up to `main`. */
const pathTo = (main: StudioThreadNode, chatId: string): ReadonlySet<string> => {
  const parents = new Map<string, string>();
  const queue = [main];
  for (let node = queue.pop(); node !== undefined; node = queue.pop()) {
    for (const child of node.children) {
      parents.set(child.summary.chat.chatId, node.summary.chat.chatId);
      queue.push(child);
    }
  }
  const path = new Set<string>();
  for (let at: string | undefined = chatId; at !== undefined; at = parents.get(at)) path.add(at);
  return path;
};

/**
 * Every thread of a tree at every depth. Under each, the ones at work or
 * waiting, then the finished ones behind one line, where only the open
 * thread, or the one it is inside of, stays in sight while the line is closed.
 */
export const studioThreadPaneRows = (
  main: StudioThreadNode,
  openChatId: string,
  isDoneOpen: (chatId: string) => boolean,
): ReadonlyArray<StudioThreadPaneRow> => {
  const openPath = pathTo(main, openChatId);
  const rows: Array<StudioThreadPaneRow> = [];
  const ahead: Array<StudioThreadPaneRow> = [
    {
      kind: "thread",
      key: studioThreadRowKey(main.summary.chat.chatId),
      node: main,
      isDone: false,
      parent: null,
      level: 1,
      position: 1,
      setSize: 1,
    },
  ];
  for (let row = ahead.pop(); row !== undefined; row = ahead.pop()) {
    rows.push(row);
    if (row.kind === "done_line" || row.node.children.length === 0) continue;
    const { chat } = row.node.summary;
    const { rows: open, done } = studioThreadsInside(row.node, {
      folded: false,
      kept: nothingKept,
    });
    const isOpen = isDoneOpen(chat.chatId);
    const doneInSight = isOpen
      ? done
      : done.filter((node) => openPath.has(node.summary.chat.chatId));
    const lineCount = done.length === 0 ? 0 : 1;
    const parent = { chatId: chat.chatId, title: studioThreadTitle(chat) };
    const level = row.level + 1;
    const setSize = open.length + lineCount + doneInSight.length;
    const threadRow =
      (isDone: boolean, before: number) =>
      (node: StudioThreadNode, index: number): StudioThreadPaneRow => ({
        kind: "thread",
        key: studioThreadRowKey(node.summary.chat.chatId),
        node,
        isDone,
        parent,
        level,
        position: before + index + 1,
        setSize,
      });
    const inside: ReadonlyArray<StudioThreadPaneRow> = [
      ...open.map(threadRow(false, 0)),
      ...(lineCount === 0
        ? []
        : [
            {
              kind: "done_line" as const,
              key: doneLineKey(chat.chatId),
              done,
              isOpen,
              parent,
              level,
              position: open.length + 1,
              setSize,
            },
          ]),
      ...doneInSight.map(threadRow(true, open.length + 1)),
    ];
    ahead.push(...inside.toReversed());
  }
  return rows;
};

/**
 * Where the keyboard goes when the row it was on is no longer in sight: the
 * "3 done" line that now hides it, else the nearest row it was inside of.
 */
export const studioThreadPaneFocusAfter = (
  before: ReadonlyArray<StudioThreadPaneRow>,
  after: ReadonlyArray<StudioThreadPaneRow>,
  key: string,
): string | null => {
  const shown = new Set(after.map((row) => row.key));
  const beforeByKey = new Map(before.map((row) => [row.key, row]));
  let at: string | null = key;
  while (at !== null) {
    if (shown.has(at)) return at;
    const row = beforeByKey.get(at);
    if (row?.kind === "thread") {
      const { chatId } = row.node.summary.chat;
      const line = after.find(
        (other) =>
          other.kind === "done_line" &&
          other.done.some((node) => node.summary.chat.chatId === chatId),
      );
      if (line !== undefined) return line.key;
    }
    at = row?.parent == null ? null : studioThreadRowKey(row.parent.chatId);
  }
  return after[0]?.key ?? null;
};
