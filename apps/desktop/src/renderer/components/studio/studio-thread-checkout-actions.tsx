import { CheckIcon, CodeIcon, GitBranchIcon, SquareTerminalIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { copyToClipboard } from "../../lib/clipboard.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { Button } from "../ui/button.tsx";
import { StudioChangesHeaderPills } from "./studio-changes-chrome.tsx";

const copiedResetMillis = 1_500;

/**
 * Escape hatches beside a coding thread's title: its isolated branch (click to
 * copy), and opening the folder it works in, in Terminal or a code editor.
 * Shown only for a thread working in an attached folder. Reads only the few
 * strings it shows, so streaming text never re-renders it.
 */
export function StudioThreadCheckoutActions() {
  const chatId = useStudioStore((s) => (s.activeView === "chats" ? s.selectedChatId : null));
  const executionMode = useStudioStore((s) => {
    if (s.activeView !== "chats" || s.selectedChatId === null) {
      return null;
    }
    const chat =
      s.chats.find((entry) => entry.chat.chatId === s.selectedChatId)?.chat ??
      s.chatPages[s.selectedChatId]?.chat;
    return chat === undefined || chat.codebaseId === null ? null : chat.executionMode;
  });
  const branch = useStudioStore((s) => {
    if (s.selectedChatId === null) {
      return null;
    }
    const chat =
      s.chats.find((entry) => entry.chat.chatId === s.selectedChatId)?.chat ??
      s.chatPages[s.selectedChatId]?.chat;
    return chat?.executionMode === "worktree" ? chat.worktreeBranch : null;
  });
  const actions = useStudioStore((s) => s.actions);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) {
      return undefined;
    }
    const timer = setTimeout(() => setCopied(false), copiedResetMillis);
    return () => clearTimeout(timer);
  }, [copied]);

  if (chatId === null || executionMode === null || executionMode === "project_only") {
    return null;
  }
  // A worktree thread has a folder only once its first message made one.
  const hasFolder = executionMode !== "worktree" || branch !== null;

  return (
    <div className="flex shrink-0 items-center gap-0.5">
      <StudioChangesHeaderPills />
      <span aria-hidden="true" className="mx-1.5 h-4 w-px bg-input first:hidden last:hidden" />
      {branch !== null ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          title={`Copy branch name ${branch}`}
          aria-label={copied ? `Copied ${branch}` : `Copy branch name ${branch}`}
          onClick={() => {
            void copyToClipboard(branch, "Could not copy a branch name").then(setCopied);
          }}
          className="max-w-56 text-muted-foreground hover:text-foreground"
        >
          {copied ? (
            <CheckIcon aria-hidden="true" className="size-3.5 shrink-0" />
          ) : (
            <GitBranchIcon aria-hidden="true" className="size-3.5 shrink-0" />
          )}
          <span className="hidden truncate font-mono text-xs font-normal @[920px]/page-header:inline">
            {branch}
          </span>
        </Button>
      ) : null}
      {hasFolder ? (
        <>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="Open in Terminal"
            title="Open in Terminal"
            onClick={() => {
              void actions.openChatInTerminal(chatId);
            }}
            className="text-muted-foreground hover:text-foreground"
          >
            <SquareTerminalIcon aria-hidden="true" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="Open in editor"
            title="Open in editor"
            onClick={() => {
              void actions.openChatInEditor(chatId);
            }}
            className="text-muted-foreground hover:text-foreground"
          >
            <CodeIcon aria-hidden="true" />
          </Button>
        </>
      ) : null}
    </div>
  );
}
