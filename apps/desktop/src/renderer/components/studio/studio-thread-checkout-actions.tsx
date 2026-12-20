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
    <div className="ml-auto flex shrink-0 items-center gap-1">
      <StudioChangesHeaderPills />
      {branch !== null ? (
        <Button
          type="button"
          variant="ghost"
          size="md"
          title="Copy branch name"
          aria-label={copied ? `Copied ${branch}` : `Copy branch name ${branch}`}
          onClick={() => {
            void copyToClipboard(branch, "Could not copy a branch name").then(setCopied);
          }}
          className="h-7 max-w-56 gap-1.5 rounded-full border border-border px-2.5 font-mono text-[11px]/4 text-muted-foreground hover:text-foreground"
        >
          {copied ? (
            <CheckIcon aria-hidden="true" className="size-3.5 shrink-0" />
          ) : (
            <GitBranchIcon aria-hidden="true" className="size-3.5 shrink-0" />
          )}
          <span className="truncate">{branch}</span>
        </Button>
      ) : null}
      {hasFolder ? (
        <>
          <Button
            type="button"
            variant="ghost"
            size="md"
            onClick={() => {
              void actions.openChatInTerminal(chatId);
            }}
            className="h-7 gap-1.5 px-2 text-[12px]/4 text-muted-foreground hover:text-foreground"
          >
            <SquareTerminalIcon aria-hidden="true" className="size-3.5" />
            Open in Terminal
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="md"
            aria-label="Open in editor"
            title="Open in editor"
            onClick={() => {
              void actions.openChatInEditor(chatId);
            }}
            className="h-7 px-2 text-muted-foreground hover:text-foreground"
          >
            <CodeIcon aria-hidden="true" className="size-3.5" />
          </Button>
        </>
      ) : null}
    </div>
  );
}
