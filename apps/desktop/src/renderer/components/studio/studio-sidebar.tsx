import { unreadCountWords } from "@zeke/shared/unreadCounts";
import { ArchiveIcon, FolderIcon, MessageSquareIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";
import { studioTimeMs } from "../../lib/studioActivityBursts.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import type { WorkspacePageController } from "../../lib/useWorkspacePage.ts";
import { cn } from "../../lib/utils.ts";
import { pageButtonClass, sectionHeadingClass } from "../sidebar.tsx";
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
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { StudioClayScanner } from "./studio-clay-scanner.tsx";
import { StudioElapsedTimer } from "./studio-elapsed-timer.tsx";

/**
 * A working conversation's scanner and live timer. It reads the run from
 * `activeRuns` itself, so a run starting re-renders this row only, and the
 * once-a-second tick stays inside `StudioElapsedTimer`.
 */
function StudioSidebarRunIndicator({ chatId }: { readonly chatId: string }) {
  const startedAt = useStudioStore((s) => {
    const run = s.activeRuns.find((item) => item.chatId === chatId);
    return run === undefined ? null : (run.startedAt ?? run.createdAt);
  });
  const sinceMs = studioTimeMs(startedAt);
  return (
    <span aria-hidden="true" className="flex shrink-0 items-center gap-1.5">
      <StudioClayScanner size="sm" bars={5} />
      {sinceMs !== null ? (
        <StudioElapsedTimer sinceMs={sinceMs} className="text-[11px]/4 text-muted-foreground" />
      ) : null}
    </span>
  );
}

/**
 * Studio left sidebar using narrow Zustand selectors so streaming text deltas
 * in the active chat never re-render the sidebar.
 */
export function StudioSidebar({
  pages,
}: {
  readonly pages?: Pick<WorkspacePageController, "page" | "closeSearch">;
}) {
  const chats = useStudioStore((s) => s.chats);
  const selectedChatId = useStudioStore((s) => s.selectedChatId);
  const activeView = useStudioStore((s) => s.activeView);
  const fileCount = useStudioStore((s) => {
    let count = 0;
    for (const file of s.libraryFiles) {
      if (file.deletedAt === null) {
        count += 1;
      }
    }
    return count;
  });
  const busyAction = useStudioStore((s) => s.busyAction);
  const loadingSnapshot = useStudioStore((s) => s.loadingSnapshot);
  const snapshotLoaded = useStudioStore((s) => s.snapshotLoaded);
  const actions = useStudioStore((s) => s.actions);

  const studioOnScreen = pages === undefined || pages.page === "studio";
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<{
    readonly chatId: string;
    readonly title: string;
  } | null>(null);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex flex-col gap-1.5 px-1">
        <div className="flex items-center justify-between px-1 pb-0.5">
          <h2 className="font-display text-[15px]/5 font-bold text-sidebar-foreground">Studio</h2>
        </div>

        <Button
          type="button"
          variant="outline"
          size="md"
          disabled={busyAction}
          onClick={() => {
            pages?.closeSearch();
            actions.startNewChat();
          }}
          className="w-full justify-start gap-2 font-medium"
        >
          <PlusIcon aria-hidden="true" className="size-4" />
          New conversation
        </Button>

        <nav aria-label="Studio views" className="flex flex-col gap-0.5 pt-0.5">
          <button
            type="button"
            aria-current={studioOnScreen && activeView === "chats" ? "page" : undefined}
            onClick={() => {
              pages?.closeSearch();
              actions.setActiveView("chats");
            }}
            className={pageButtonClass}
          >
            <MessageSquareIcon aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="min-w-0 flex-1 truncate">Chats</span>
          </button>
          <button
            type="button"
            aria-current={studioOnScreen && activeView === "files" ? "page" : undefined}
            onClick={() => {
              pages?.closeSearch();
              actions.setActiveView("files");
            }}
            className={pageButtonClass}
          >
            <FolderIcon aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="min-w-0 flex-1 truncate">Files</span>
            {fileCount > 0 ? (
              <Badge variant="muted" className="shrink-0 text-[10.5px]/4">
                {fileCount}
              </Badge>
            ) : null}
          </button>
        </nav>
      </div>

      <div className="flex min-h-0 flex-1 flex-col">
        <div className="px-2 pt-1 pb-1.5">
          <h3 className={sectionHeadingClass}>Recent</h3>
        </div>
        {loadingSnapshot && !snapshotLoaded ? (
          <p className="px-2 py-2 text-[13px]/5 text-muted-foreground">Loading…</p>
        ) : chats.length === 0 ? (
          <p className="px-2 py-2 text-[13px]/5 text-muted-foreground">
            Start a private conversation. Studio manages a private folder automatically.
          </p>
        ) : (
          <ul
            aria-label="Recent Studio conversations"
            className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto [scrollbar-gutter:stable]"
          >
            {chats.map((summary) => {
              const title = summary.chat.title || "New conversation";
              const selected =
                studioOnScreen && activeView === "chats" && selectedChatId === summary.chat.chatId;
              const isWorking = summary.activeRunStatus !== null;
              return (
                <li key={summary.chat.chatId} className="group/studio-row relative">
                  <button
                    type="button"
                    aria-current={selected ? "page" : undefined}
                    onClick={() => {
                      pages?.closeSearch();
                      void actions.selectChat(summary.chat.chatId);
                    }}
                    className={cn(pageButtonClass, "pr-14")}
                  >
                    <span className="min-w-0 flex-1 truncate">{title}</span>
                    {isWorking ? <StudioSidebarRunIndicator chatId={summary.chat.chatId} /> : null}
                    {summary.pendingApprovalCount > 0 ? (
                      <>
                        <Badge variant="count" aria-hidden="true">
                          {summary.pendingApprovalCount}
                        </Badge>
                        <span className="sr-only">
                          ,{" "}
                          {unreadCountWords(
                            summary.pendingApprovalCount,
                            "pending approval",
                            "pending approvals",
                          )}
                        </span>
                      </>
                    ) : summary.hasInterruptedRun ? (
                      <>
                        <span
                          aria-hidden="true"
                          title="Interrupted — click to continue or retry"
                          className="size-1.5 shrink-0 rounded-full bg-clay"
                        />
                        <span className="sr-only">, interrupted</span>
                      </>
                    ) : null}
                  </button>
                  <div className="absolute top-1 right-1 flex items-center gap-0.5 opacity-0 transition-opacity group-hover/studio-row:opacity-100 focus-within:opacity-100">
                    <button
                      type="button"
                      disabled={busyAction}
                      aria-label={`Archive ${title}`}
                      title="Archive conversation"
                      onClick={() => {
                        void actions.archiveChat(summary.chat.chatId);
                      }}
                      className="flex size-5 items-center justify-center rounded-xs text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50"
                    >
                      <ArchiveIcon aria-hidden="true" className="size-3" />
                    </button>
                    <button
                      type="button"
                      disabled={busyAction}
                      aria-label={`Delete ${title}`}
                      title="Move conversation to Trash"
                      onClick={() => {
                        setConfirmDelete({
                          chatId: summary.chat.chatId,
                          title,
                        });
                        setDeleteOpen(true);
                      }}
                      className="flex size-5 items-center justify-center rounded-xs text-muted-foreground hover:bg-accent hover:text-destructive focus-visible:outline-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50"
                    >
                      <Trash2Icon aria-hidden="true" className="size-3" />
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
        {confirmDelete !== null ? (
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                Move &ldquo;{confirmDelete.title}&rdquo; to Trash?
              </AlertDialogTitle>
              <AlertDialogDescription>
                This removes the conversation from Studio and moves its working folder to Trash.
                Saved library files and other conversations stay untouched.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                action={() => actions.deleteChat(confirmDelete.chatId)}
              >
                Move to Trash
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        ) : null}
      </AlertDialog>
    </div>
  );
}
