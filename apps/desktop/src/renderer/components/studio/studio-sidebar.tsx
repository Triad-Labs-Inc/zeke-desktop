import { unreadCountWords } from "@zeke/shared/unreadCounts";
import {
  ArchiveIcon,
  FileTextIcon,
  Loader2Icon,
  MessageSquareIcon,
  PlusIcon,
  Trash2Icon,
} from "lucide-react";
import { useState } from "react";
import type { StudioController } from "../../lib/useStudio.ts";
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

/**
 * Studio left sidebar matching Paper Iteration 2:
 * - New conversation action
 * - Chats / Files switch
 * - Recent private conversations with running/approval/interrupted indicators
 */
export function StudioSidebar({
  studio,
  pages,
}: {
  readonly studio: StudioController;
  readonly pages?: Pick<WorkspacePageController, "page" | "closeSearch">;
}) {
  const chats = studio.snapshot?.chats ?? [];
  const studioOnScreen = pages === undefined || pages.page === "studio";
  const [deleteOpen, setDeleteOpen] = useState(false);
  // Kept after closing so the dialog text stays intact during its close animation.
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
          disabled={studio.busyAction}
          onClick={() => {
            pages?.closeSearch();
            void studio.createNewChat();
          }}
          className="w-full justify-start gap-2 font-medium"
        >
          <PlusIcon aria-hidden="true" className="size-4" />
          New conversation
        </Button>

        <nav aria-label="Studio views" className="mt-1 flex flex-col gap-0.5">
          <button
            type="button"
            aria-current={studioOnScreen && studio.sidebarTab === "chats" ? "page" : undefined}
            onClick={() => {
              pages?.closeSearch();
              studio.setSidebarTab("chats");
            }}
            className={pageButtonClass}
          >
            <MessageSquareIcon aria-hidden="true" />
            <span className="truncate">Chats</span>
          </button>
          <button
            type="button"
            aria-current={studioOnScreen && studio.sidebarTab === "files" ? "page" : undefined}
            onClick={() => {
              pages?.closeSearch();
              studio.setSidebarTab("files");
            }}
            className={pageButtonClass}
          >
            <FileTextIcon aria-hidden="true" />
            <span className="truncate">Files</span>
          </button>
        </nav>
      </div>

      <div className="flex min-h-0 flex-1 flex-col">
        <div className="px-2 pt-2 pb-1.5">
          <h3 className={sectionHeadingClass}>Recent</h3>
        </div>
        {chats.length === 0 ? (
          <p className="px-2 py-2 text-[13px]/5 text-muted-foreground">
            Start a private conversation with your local coding agents.
          </p>
        ) : (
          <ul className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto [scrollbar-gutter:stable]">
            {chats.map((summary) => {
              const selected =
                studioOnScreen &&
                studio.sidebarTab === "chats" &&
                studio.selectedChatId === summary.chat.chatId;
              const isRunning = summary.activeRunStatus !== null;
              return (
                <li key={summary.chat.chatId} className="group/studio-row relative">
                  <button
                    type="button"
                    aria-current={selected ? "page" : undefined}
                    onClick={() => {
                      pages?.closeSearch();
                      studio.selectChat(summary.chat.chatId);
                    }}
                    className={cn(pageButtonClass, "pr-14")}
                  >
                    {isRunning ? (
                      <Loader2Icon
                        aria-hidden="true"
                        className="size-3.5 animate-spin text-muted-foreground"
                      />
                    ) : null}
                    <span className="min-w-0 flex-1 truncate">{summary.chat.title}</span>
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
                      disabled={studio.busyAction}
                      aria-label={`Archive ${summary.chat.title}`}
                      title="Archive conversation"
                      onClick={() => {
                        void studio.archiveChat(summary.chat.chatId);
                      }}
                      className="flex size-5 items-center justify-center rounded-xs text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50"
                    >
                      <ArchiveIcon aria-hidden="true" className="size-3" />
                    </button>
                    <button
                      type="button"
                      disabled={studio.busyAction}
                      aria-label={`Delete ${summary.chat.title}`}
                      title="Move conversation to Trash"
                      onClick={() => {
                        setConfirmDelete({
                          chatId: summary.chat.chatId,
                          title: summary.chat.title,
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
                This removes the conversation from Studio and moves its private files and saved
                versions to macOS Trash. Other conversations stay untouched.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                action={() => studio.deleteChat(confirmDelete.chatId)}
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
