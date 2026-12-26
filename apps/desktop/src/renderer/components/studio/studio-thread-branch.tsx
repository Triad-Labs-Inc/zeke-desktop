import { CheckIcon, ChevronRightIcon } from "lucide-react";
import { memo, useLayoutEffect, useRef, useState } from "react";
import { studioThreadTitle } from "../../lib/studioProjects.ts";
import { setStudioThreadFold, useStudioThreadFold } from "../../lib/studioThreadFolds.ts";
import { type StudioThreadNode, studioThreadsInside } from "../../lib/studioThreadTree.ts";
import { cn } from "../../lib/utils.ts";
import { studioRowClass } from "./studio-sidebar-parts.tsx";
import { StudioThreadRow, type StudioThreadRowContext } from "./studio-thread-row.tsx";

/** "3 done": opens the finished threads in place, under it. */
function StudioDoneLine({
  mainId,
  title,
  count,
  open,
}: {
  readonly mainId: string;
  readonly title: string;
  readonly count: number;
  readonly open: boolean;
}) {
  return (
    <button
      type="button"
      data-studio-thread-row=""
      data-studio-done=""
      aria-expanded={open}
      aria-label={`${count} done, ${count === 1 ? "thread" : "threads"} inside ${title}`}
      onClick={() => setStudioThreadFold("done", mainId, !open)}
      className={cn(studioRowClass, "h-9 gap-2 px-[9px] text-detail")}
    >
      <CheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-connected" />
      <span className="min-w-0 flex-1 truncate">{count} done</span>
      <ChevronRightIcon
        aria-hidden="true"
        className={cn(
          "size-3.5 shrink-0 text-muted-foreground transition-transform",
          open && "rotate-90",
        )}
      />
    </button>
  );
}

/** What a branch lists inside its main thread: one array, so a row that moves is never remade. */
type BranchItem =
  | { readonly kind: "thread"; readonly node: StudioThreadNode; readonly isDone: boolean }
  | { readonly kind: "done_line"; readonly count: number };

/**
 * Keeps the keyboard's place when what had the focus goes: on the same row
 * when that is still there (its title was a field), on "3 done" when the row
 * went behind that line, else on the main thread.
 */
const useKeptFocus = (doneIds: ReadonlySet<string>) => {
  const branch = useRef<HTMLLIElement>(null);
  const focusedId = useRef<string | null>(null);
  useLayoutEffect(() => {
    const chatId = focusedId.current;
    const element = branch.current;
    const active = document.activeElement;
    if (chatId === null || element === null || (active !== null && active !== document.body)) {
      return;
    }
    focusedId.current = null;
    const row = `[data-studio-thread-item="${CSS.escape(chatId)}"] [data-studio-thread-row]`;
    const next =
      element.querySelector<HTMLElement>(row) ??
      (doneIds.has(chatId) ? element.querySelector<HTMLElement>("[data-studio-done]") : null) ??
      element.querySelector<HTMLElement>("[data-studio-thread-row]");
    next?.focus();
  });
  return {
    branch,
    /** For the item of the row with this ID. */
    holderOf: (chatId: string) => ({
      "data-studio-thread-item": chatId,
      onFocus: () => {
        focusedId.current = chatId;
      },
      onBlur: () => {
        focusedId.current = null;
      },
    }),
  };
};

/**
 * A main thread and, under it, the threads directly inside it: the ones at
 * work or waiting, then the finished ones behind one line. Deeper threads
 * have no rows; the row they are inside of speaks for them. Folded, what
 * needs the person and the open thread stay in sight, as does a row while it
 * is being renamed. It starts open while something inside is unfinished or
 * open, and while its "3 done" is. Once it shows open only the person folds
 * it: they may be reading, pointing or typing there when the last thread
 * finishes.
 */
export const StudioThreadBranch = memo(function StudioThreadBranch({
  node,
  openRowId,
  openChatId,
  renamingId,
  now,
  context,
}: {
  readonly node: StudioThreadNode;
  /** The row that stands for the open thread, when that is in this tree. */
  readonly openRowId: string | null;
  /** The open thread, while the window shows it and it is in this tree. */
  readonly openChatId: string | null;
  /** The thread being renamed, when it is in this tree. */
  readonly renamingId: string | null;
  readonly now: number;
  readonly context: StudioThreadRowContext;
}) {
  const { chatId } = node.summary.chat;
  const title = studioThreadTitle(node.summary.chat);
  const chosenOpen = useStudioThreadFold("threads", chatId);
  const doneOpen = useStudioThreadFold("done", chatId) ?? false;
  const [hasShownOpen, setHasShownOpen] = useState(false);
  const open =
    chosenOpen ?? (hasShownOpen || doneOpen || node.inside.open > 0 || openRowId !== null);
  if (open && !hasShownOpen) {
    setHasShownOpen(true);
  }
  const kept = new Set([openRowId, renamingId].filter((id) => id !== null));
  const { rows, done } = studioThreadsInside(node, { folded: !open, kept });
  const { branch, holderOf } = useKeptFocus(
    new Set(done.map((thread) => thread.summary.chat.chatId)),
  );
  const items: ReadonlyArray<BranchItem> = [
    ...rows.map((thread) => ({ kind: "thread" as const, node: thread, isDone: false })),
    ...(done.length === 0 ? [] : [{ kind: "done_line" as const, count: done.length }]),
    ...done
      .filter((thread) => doneOpen || kept.has(thread.summary.chat.chatId))
      .map((thread) => ({ kind: "thread" as const, node: thread, isDone: true })),
  ];

  return (
    <li ref={branch} data-studio-thread-branch="">
      <StudioThreadRow
        node={node}
        shape="main"
        current={openChatId === chatId ? "page" : undefined}
        strong={openChatId !== null}
        fold={node.children.length === 0 ? undefined : open}
        renaming={renamingId === chatId}
        now={now}
        context={context}
      />
      {items.length === 0 ? null : (
        <div className="flex pt-1 pb-0.5 pl-4">
          <span aria-hidden="true" className="mr-2 w-[1.5px] shrink-0 bg-sidebar-border" />
          <ul aria-label={`Threads inside ${title}`} className="flex min-w-0 flex-1 flex-col">
            {items.map((item) => {
              if (item.kind === "done_line") {
                return (
                  <li key="done-line">
                    <StudioDoneLine
                      mainId={chatId}
                      title={title}
                      count={item.count}
                      open={doneOpen}
                    />
                  </li>
                );
              }
              const id = item.node.summary.chat.chatId;
              const isHere = openChatId !== null && openRowId === id;
              return (
                <li key={`thread:${id}`} {...holderOf(id)}>
                  <StudioThreadRow
                    node={item.node}
                    shape={item.isDone ? "done" : "inside"}
                    current={isHere ? (openChatId === id ? "page" : "true") : undefined}
                    strong={isHere}
                    renaming={renamingId === id}
                    now={now}
                    context={context}
                  />
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </li>
  );
});
