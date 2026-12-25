import type { StudioProject, StudioProjectCodebase } from "@zeke/shared";
import { isManagedStudioCodebaseOrigin } from "@zeke/shared/studioState";
import { FolderCheckIcon, TriangleAlertIcon } from "lucide-react";
import { type ReactNode, useEffect, useId, useMemo, useState } from "react";
import type { StudioChatWorktreeInfo } from "../../../studioIpc.ts";
import { activeProjectIdOf } from "../../lib/studioProjects.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../ui/alert-dialog.tsx";
import { RadioGroup, RadioGroupItem } from "../ui/radio-group.tsx";

type WorktreeChoice = "keep" | "remove";

const plural = (count: number, one: string, many: string): string =>
  `${count} ${count === 1 ? one : many}`;

/** "3 uncommitted changes and 2 unpushed commits", or `null` when the worktree is clean. */
export const worktreeChangesSummary = (info: StudioChatWorktreeInfo): string | null => {
  const parts = [
    ...(info.modifiedCount > 0
      ? [plural(info.modifiedCount, "uncommitted change", "uncommitted changes")]
      : []),
    ...(info.unpushedCount > 0
      ? [plural(info.unpushedCount, "unpushed commit", "unpushed commits")]
      : []),
  ];
  return parts.length === 0 ? null : parts.join(" and ");
};

function DeleteSafeNote({ children }: { readonly children: ReactNode }) {
  return (
    <div
      role="status"
      data-delete-safe-codebases=""
      className="flex items-start gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-detail text-foreground"
    >
      <FolderCheckIcon
        aria-hidden="true"
        className="mt-0.5 size-4 shrink-0 text-muted-foreground"
      />
      <span>{children}</span>
    </div>
  );
}

const managedCodebasesSafeNote = (
  items: ReadonlyArray<StudioProjectCodebase>,
  projects: ReadonlyArray<StudioProject>,
): string | null => {
  if (items.length === 0) {
    return null;
  }
  const locationKeys = new Set<string>();
  let singleProjectName: string | null = null;
  for (const item of items) {
    const activeId = activeProjectIdOf(item.projectId, projects);
    if (activeId !== null) {
      locationKeys.add(`project:${activeId}`);
      singleProjectName = projects.find((project) => project.projectId === activeId)?.name ?? null;
    } else if (item.projectId === null) {
      locationKeys.add("personal");
    } else {
      locationKeys.add("other");
    }
  }
  let destination = "Codebases";
  if (locationKeys.size === 1) {
    if (locationKeys.has("personal")) {
      destination = "your Personal codebases";
    } else if (singleProjectName !== null) {
      destination = `${singleProjectName} codebases`;
    }
  }
  const first = items[0];
  if (items.length === 1 && first !== undefined) {
    return `“${first.name}” stays safe in ${destination}.`;
  }
  return `${items.length} codebases from this thread stay safe in ${destination}.`;
};

function DeleteWarning({ children }: { readonly children: ReactNode }) {
  return (
    <div
      role="status"
      className="flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-detail text-foreground"
    >
      <TriangleAlertIcon
        aria-hidden="true"
        className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-300"
      />
      <span>{children}</span>
    </div>
  );
}

/**
 * Confirms deleting a thread. A thread with its own worktree asks what to do
 * with the folder: keeping the branch and worktree on disk is the default;
 * removing the folder is an explicit choice. Settling never comes here.
 */
export function StudioDeleteChatDialog({
  open,
  onOpenChange,
  chat,
  onDelete,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly chat: { readonly chatId: string; readonly title: string } | null;
  readonly onDelete: (
    chatId: string,
    options: { readonly removeWorktree: boolean },
  ) => Promise<void>;
}) {
  const codebases = useStudioStore((s) => s.codebases);
  const insideCount = useStudioStore((s) =>
    chat === null
      ? 0
      : s.chats.reduce((sum, entry) => sum + (entry.chat.parentChatId === chat.chatId ? 1 : 0), 0),
  );
  const projects = useStudioStore((s) => s.projects);
  const actions = useStudioStore((s) => s.actions);
  // Both keyed by the thread they were made for, so another thread's dialog starts afresh.
  const [inspected, setInspected] = useState<{
    readonly chatId: string;
    readonly info: StudioChatWorktreeInfo | null;
  } | null>(null);
  const [chosen, setChosen] = useState<{
    readonly chatId: string;
    readonly choice: WorktreeChoice;
  } | null>(null);
  const choiceLabelId = useId();
  const chatId = chat?.chatId ?? null;
  const safeCodebasesNote = useMemo(() => {
    if (!open || chatId === null) {
      return null;
    }
    const managed = codebases.filter(
      (cb) => cb.sourceChatId === chatId && isManagedStudioCodebaseOrigin(cb.origin),
    );
    return managedCodebasesSafeNote(managed, projects);
  }, [open, chatId, codebases, projects]);

  useEffect(() => {
    if (!open || chatId === null) {
      return undefined;
    }
    let cancelled = false;
    void actions.inspectChatWorktree(chatId).then((info) => {
      if (!cancelled) {
        setInspected({ chatId, info });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [open, chatId, actions]);

  const worktree = open && inspected?.chatId === chatId ? inspected.info : null;
  const choice: WorktreeChoice = open && chosen?.chatId === chatId ? chosen.choice : "keep";
  const hasClonedRepository = worktree?.hasClonedRepository === true;
  const hasWorktree = worktree?.hasWorktree === true;
  const worktreeCount = hasWorktree ? Math.max(1, worktree?.worktreeCount ?? 1) : 0;
  const hasMultipleWorktrees = worktreeCount > 1;
  const changes = worktree !== null && hasWorktree ? worktreeChangesSummary(worktree) : null;
  const couldNotCheck = hasWorktree && worktree.couldNotCheck;
  const losesCommits = hasWorktree && worktree.hasBranchlessCommits;
  const removeWorktree = hasWorktree && choice === "remove";
  const branchNote = hasMultipleWorktrees
    ? ` Its ${worktreeCount} worktree branches stay in their repositories.`
    : worktree?.branch !== null && worktree?.branch !== undefined
      ? ` Its branch ${worktree.branch} stays in ${worktree.codebaseName ?? "the repository"}.`
      : "";

  return (
    <AlertDialog open={open && chat !== null} onOpenChange={onOpenChange}>
      {chat !== null ? (
        <AlertDialogContent className={hasWorktree ? "sm:max-w-lg" : ""}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {hasWorktree ? (
                <>Delete &ldquo;{chat.title}&rdquo;?</>
              ) : (
                <>Move &ldquo;{chat.title}&rdquo; to Trash?</>
              )}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {hasWorktree
                ? `This removes the thread from Studio.${branchNote}`
                : "This removes the thread from Studio and moves its working folder to Trash. Saved library files and other threads stay untouched."}
              {insideCount === 0
                ? null
                : insideCount === 1
                  ? " The thread inside it stays, as a main thread."
                  : ` The ${insideCount} threads inside it stay, as main threads.`}
            </AlertDialogDescription>
          </AlertDialogHeader>

          {safeCodebasesNote !== null ? <DeleteSafeNote>{safeCodebasesNote}</DeleteSafeNote> : null}

          {hasClonedRepository ? (
            <DeleteWarning>
              This thread&rsquo;s working folder has a cloned repository. Its files, with any
              changes made there, aren&rsquo;t saved in your library and move to Trash with the
              folder.
            </DeleteWarning>
          ) : null}

          {hasWorktree ? (
            <div className="flex flex-col gap-3">
              {changes !== null || losesCommits || couldNotCheck ? (
                <DeleteWarning>
                  {[
                    ...(changes !== null
                      ? [
                          hasMultipleWorktrees
                            ? `These ${worktreeCount} worktrees have ${changes}.`
                            : `This worktree has ${changes}.`,
                        ]
                      : []),
                    ...(losesCommits
                      ? ["Some commits aren't on any branch, so removing the folder loses them."]
                      : []),
                    ...(couldNotCheck
                      ? [
                          `Zeke couldn't check for ${changes === null ? "" : "other "}uncommitted changes or unpushed commits. Look in the folder before removing it.`,
                        ]
                      : []),
                  ].join(" ")}
                </DeleteWarning>
              ) : null}

              <p id={choiceLabelId} className="sr-only">
                What to do with the worktree folder
              </p>
              <RadioGroup
                aria-labelledby={choiceLabelId}
                value={choice}
                onValueChange={(value) => {
                  if (chatId !== null) {
                    setChosen({ chatId, choice: value === "remove" ? "remove" : "keep" });
                  }
                }}
              >
                <label className="flex cursor-pointer items-start gap-2.5 rounded-md border border-border px-3 py-2.5 text-detail">
                  <RadioGroupItem value="keep" className="mt-0.5" />
                  <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
                    <span>Delete thread only — keep branch &amp; worktree on disk</span>
                    <span className="text-xs text-muted-foreground">Safest</span>
                  </span>
                </label>
                <label className="flex cursor-pointer items-start gap-2.5 rounded-md border border-border px-3 py-2.5 text-detail">
                  <RadioGroupItem value="remove" className="mt-0.5" />
                  <span className="min-w-0 flex-1">
                    {hasMultipleWorktrees
                      ? `Delete thread and remove all ${worktreeCount} local worktree folders`
                      : "Delete thread and remove local worktree folder"}
                    <span className="block text-xs text-muted-foreground">
                      {hasMultipleWorktrees
                        ? "The branches stay; uncommitted changes in those folders are lost."
                        : "The branch stays; uncommitted changes in the folder are lost."}
                    </span>
                  </span>
                </label>
              </RadioGroup>

              <button
                type="button"
                onClick={() => {
                  void actions.revealChatFolder(chat.chatId);
                }}
                className="self-start text-detail text-muted-foreground underline underline-offset-2 hover:text-foreground"
              >
                Inspect changes in Finder
              </button>
            </div>
          ) : null}

          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              action={() => onDelete(chat.chatId, { removeWorktree })}
            >
              {hasWorktree ? "Delete thread" : "Move to Trash"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      ) : null}
    </AlertDialog>
  );
}
