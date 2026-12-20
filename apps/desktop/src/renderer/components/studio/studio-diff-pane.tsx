import {
  type StudioChatFileDiff,
  type StudioGitChangedFile,
  studioDiffFileName,
} from "@zeke/shared/studioDiff";
import {
  CheckIcon,
  CodeIcon,
  GitBranchIcon,
  LoaderCircleIcon,
  RefreshCwIcon,
  SquareTerminalIcon,
  XIcon,
} from "lucide-react";
import { memo, type ReactNode, useCallback, useEffect, useState } from "react";
import { copyToClipboard } from "../../lib/clipboard.ts";
import { changedFilesLabel, selectGitBackedChatId } from "../../lib/studioGitReview.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control.tsx";
import { StudioDiffTable, type StudioDiffViewMode } from "./studio-diff-view.tsx";
import { StudioExpandToggle, StudioFocusBanner } from "./studio-focus-controls.tsx";
import type { StudioPreviewFocus } from "./studio-preview-pane.tsx";
import { StudioSidePane } from "./studio-side-pane.tsx";

const copiedResetMillis = 1_500;

/** `+12 −3` in mono, each side only when it has lines. */
export function StudioDiffCounts({
  additions,
  deletions,
  className,
}: {
  readonly additions: number;
  readonly deletions: number;
  readonly className?: string;
}) {
  return (
    <span
      className={cn("inline-flex shrink-0 items-center gap-1.5 font-mono tabular-nums", className)}
    >
      <span className="text-diff-add-foreground">+{additions}</span>
      <span className="text-diff-del-foreground">−{deletions}</span>
    </span>
  );
}

const isNewFile = (file: StudioGitChangedFile): boolean =>
  file.status === "untracked" || file.status === "added";

function FileStrip({
  files,
  selectedPath,
  onSelect,
}: {
  readonly files: ReadonlyArray<StudioGitChangedFile>;
  readonly selectedPath: string | null;
  readonly onSelect: (path: string) => void;
}) {
  return (
    <div
      role="group"
      aria-label="Changed files"
      className="flex shrink-0 gap-1.5 overflow-x-auto border-b border-border px-3 py-2"
    >
      {files.map((file) => {
        const selected = file.path === selectedPath;
        return (
          <button
            key={file.path}
            type="button"
            title={file.oldPath !== null ? `${file.oldPath} → ${file.path}` : file.path}
            aria-pressed={selected}
            data-diff-file={file.path}
            onClick={() => onSelect(file.path)}
            className={cn(
              "inline-flex h-7 shrink-0 items-center gap-2 rounded-full border px-2.5 text-[12px]/4 focus-visible:outline-2 focus-visible:outline-ring",
              selected
                ? "border-border-strong bg-accent text-foreground"
                : "border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
          >
            <span className="max-w-48 truncate font-medium">{studioDiffFileName(file.path)}</span>
            {isNewFile(file) ? (
              <span className="rounded-sm bg-muted px-1 text-[10.5px]/4 font-medium text-muted-foreground">
                New
              </span>
            ) : null}
            {file.status === "deleted" ? (
              <span className="rounded-sm bg-muted px-1 text-[10.5px]/4 font-medium text-muted-foreground">
                Deleted
              </span>
            ) : null}
            {file.binary ? null : file.countPartial ? (
              <span className="font-mono text-[11px] text-muted-foreground">
                {file.additions > 0 ? `+${file.additions}+` : "Large"}
              </span>
            ) : (
              <StudioDiffCounts
                additions={file.additions}
                deletions={file.deletions}
                className="text-[11px]"
              />
            )}
          </button>
        );
      })}
    </div>
  );
}

type FileDiffState =
  | { readonly status: "ready"; readonly key: string; readonly diff: StudioChatFileDiff }
  | { readonly status: "error"; readonly key: string; readonly message: string };

function Quiet({ children }: { readonly children: ReactNode }) {
  return (
    <div className="flex flex-1 items-center justify-center p-8 text-center text-[13px]/5 text-muted-foreground">
      {children}
    </div>
  );
}

function FileDiffBody({
  chatId,
  file,
  inspectedAt,
  mode,
}: {
  readonly chatId: string;
  readonly file: StudioGitChangedFile;
  readonly inspectedAt: string;
  readonly mode: StudioDiffViewMode;
}) {
  const loadFileDiff = useStudioStore((s) => s.actions.loadFileDiff);
  const [attempt, setAttempt] = useState(0);
  // Each read answers for one thread, one file, one inspection, and one try; an older answer is never shown.
  const filePath = file.path;
  const key = `${chatId}\0${filePath}\0${inspectedAt}\0${attempt}`;
  const [state, setState] = useState<FileDiffState | null>(null);

  useEffect(() => {
    let cancelled = false;
    void loadFileDiff(chatId, filePath).then((result) => {
      if (!cancelled) {
        setState(
          result.ok
            ? { status: "ready", key, diff: result.data }
            : { status: "error", key, message: result.message },
        );
      }
    });
    return () => {
      cancelled = true;
    };
  }, [chatId, filePath, key, loadFileDiff]);

  if (state === null || state.key !== key) {
    return (
      <Quiet>
        <LoaderCircleIcon aria-hidden="true" className="mr-2 size-4 animate-spin" />
        Reading changes…
      </Quiet>
    );
  }
  if (state.status === "error") {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
        <p role="alert" className="text-[13px]/5 text-muted-foreground">
          {state.message}
        </p>
        <Button type="button" variant="outline" size="md" onClick={() => setAttempt((n) => n + 1)}>
          Try again
        </Button>
      </div>
    );
  }
  const { diff } = state;
  if (diff.binary) {
    return <Quiet>This is a binary file, so there are no lines to compare.</Quiet>;
  }
  if (diff.hunks.length === 0) {
    if (diff.truncated) {
      return (
        <Quiet>
          This change is too long to display inline. Open it in your editor to see it all.
        </Quiet>
      );
    }
    return (
      <Quiet>
        {diff.status === "renamed" && diff.oldPath !== null
          ? `Renamed from ${diff.oldPath}, with no line changes.`
          : "No line changes in this file."}
      </Quiet>
    );
  }
  return (
    <div className="min-h-0 flex-1 overflow-auto">
      {diff.truncated ? (
        <p
          role="status"
          className="border-b border-border bg-muted/40 px-3.5 py-2 text-[12px]/4 text-muted-foreground"
        >
          This change is long, so only its first part shows here. Open it in your editor to see it
          all.
        </p>
      ) : null}
      {diff.status === "renamed" && diff.oldPath !== null ? (
        <p className="border-b border-border px-3.5 py-2 font-mono text-[11.5px]/4 text-muted-foreground">
          {diff.oldPath} → {diff.path}
        </p>
      ) : null}
      <StudioDiffTable hunks={diff.hunks} mode={mode} label={`Changes in ${diff.path}`} />
    </div>
  );
}

function CopyBranchButton({ branch }: { readonly branch: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) {
      return undefined;
    }
    const timer = setTimeout(() => setCopied(false), copiedResetMillis);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <Button
      type="button"
      variant="ghost"
      size="md"
      aria-label={copied ? `Copied ${branch}` : `Copy branch ${branch}`}
      onClick={() => {
        void copyToClipboard(branch, "Could not copy a branch name").then(setCopied);
      }}
      className="h-7 gap-1.5 px-2 text-[12px]/4 text-muted-foreground hover:text-foreground"
    >
      {copied ? (
        <CheckIcon aria-hidden="true" className="size-3.5" />
      ) : (
        <GitBranchIcon aria-hidden="true" className="size-3.5" />
      )}
      Copy branch
    </Button>
  );
}

/**
 * The diff viewer beside a coding thread (board 03): every uncommitted change
 * in the thread's checkout, one file at a time, Unified or Split, with the
 * same divider and Expand ⌘\ as a file preview. Self-subscribed, so
 * streaming text in the chat never re-renders it.
 */
export const StudioDiffPane = memo(function StudioDiffPane({
  focus,
}: {
  readonly focus?: StudioPreviewFocus | undefined;
}) {
  const pane = useStudioStore((s) => {
    const gitChatId = selectGitBackedChatId(s);
    return gitChatId !== null && s.diffPane !== null && s.diffPane.chatId === gitChatId
      ? s.diffPane
      : null;
  });
  const chatId = pane?.chatId ?? null;
  const summary = useStudioStore((s) => (chatId !== null ? s.diffSummaries[chatId] : undefined));
  const summaryError = useStudioStore((s) =>
    chatId !== null ? s.diffSummaryErrors[chatId] : undefined,
  );
  const executionMode = useStudioStore((s) => {
    if (chatId === null) {
      return null;
    }
    const chat =
      s.chatPages[chatId]?.chat ?? s.chats.find((entry) => entry.chat.chatId === chatId)?.chat;
    return chat?.executionMode ?? null;
  });
  const actions = useStudioStore((s) => s.actions);
  const [mode, setMode] = useState<StudioDiffViewMode>("unified");
  const [refreshing, setRefreshing] = useState(false);

  const refresh = useCallback(() => {
    if (chatId === null) {
      return;
    }
    setRefreshing(true);
    void actions.refreshDiffSummary(chatId).finally(() => setRefreshing(false));
  }, [actions, chatId]);

  // A fresh read each time the viewer opens on a thread.
  useEffect(() => {
    if (chatId !== null) {
      void actions.refreshDiffSummary(chatId);
    }
  }, [actions, chatId]);

  if (pane === null || chatId === null) {
    return null;
  }

  const files = summary?.hasGitRepo === true ? summary.files : [];
  const selected = files.find((file) => file.path === pane.filePath) ?? files[0] ?? null;
  const expandToggle =
    focus !== undefined ? (
      <StudioExpandToggle expanded={focus.expanded} onToggle={focus.onToggleExpand} />
    ) : null;
  const isolation =
    summary === undefined || !summary.hasGitRepo
      ? null
      : executionMode === "worktree"
        ? `Isolated worktree · ${summary.baseBranch ?? "main"} unchanged`
        : `Main folder · ${summary.branch ?? "no branch"}`;

  return (
    <StudioSidePane
      label="Changed files"
      defaultWidthRatio={0.55}
      expanded={focus?.expanded === true}
      onToggleExpand={focus?.onToggleExpand}
      onClose={actions.closeDiffPane}
      focusBanner={
        focus !== undefined ? (
          <StudioFocusBanner
            backLabel={focus.backLabel}
            onBack={focus.onToggleExpand}
            onAskStudio={focus.onAskStudio}
          />
        ) : undefined
      }
    >
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2">
        <h2 className="text-[13px]/5 font-medium text-foreground">Changed files</h2>
        {summary !== undefined && summary.hasGitRepo && files.length > 0 ? (
          <>
            <span className="text-[12px]/4 text-muted-foreground">
              {changedFilesLabel(summary)}
            </span>
            <StudioDiffCounts
              additions={summary.totalAdditions}
              deletions={summary.totalDeletions}
              className="text-[12px]"
            />
          </>
        ) : null}
        <div className="ml-auto flex items-center gap-1">
          <SegmentedControl<StudioDiffViewMode>
            aria-label="Diff layout"
            value={mode}
            onValueChange={(next) => {
              if (next === "unified" || next === "split") {
                setMode(next);
              }
            }}
          >
            <SegmentedControlItem value="unified" className="text-[12px]">
              Unified
            </SegmentedControlItem>
            <SegmentedControlItem value="split" className="text-[12px]">
              Split
            </SegmentedControlItem>
          </SegmentedControl>
          {expandToggle}
          <Button
            type="button"
            variant="ghost"
            size="md"
            aria-label="Close changed files"
            onClick={actions.closeDiffPane}
            className="size-7 p-0 text-muted-foreground [&_svg]:size-3.5"
          >
            <XIcon aria-hidden="true" />
          </Button>
        </div>
      </div>

      {files.length > 0 ? (
        <FileStrip
          files={files}
          selectedPath={selected?.path ?? null}
          onSelect={actions.selectDiffFile}
        />
      ) : null}

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {summary !== undefined && summaryError !== undefined ? (
          <div
            role="alert"
            className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-destructive/5 px-3.5 py-1.5 text-[12px]/4 text-destructive"
          >
            <span className="truncate">{summaryError}</span>
            <Button
              type="button"
              variant="ghost"
              size="md"
              onClick={refresh}
              className="h-6 px-2 text-[11.5px]"
            >
              Try again
            </Button>
          </div>
        ) : null}
        {summary === undefined ? (
          summaryError !== undefined ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
              <p role="alert" className="text-[13px]/5 text-muted-foreground">
                {summaryError}
              </p>
              <Button type="button" variant="outline" size="md" onClick={refresh}>
                Try again
              </Button>
            </div>
          ) : (
            <Quiet>
              <LoaderCircleIcon aria-hidden="true" className="mr-2 size-4 animate-spin" />
              Reading changes…
            </Quiet>
          )
        ) : !summary.hasGitRepo ? (
          <Quiet>This thread doesn't work in a Git checkout, so there's nothing to compare.</Quiet>
        ) : selected === null ? (
          <Quiet>No uncommitted changes. Everything here is committed.</Quiet>
        ) : (
          <FileDiffBody
            key={`${chatId}\0${selected.path}`}
            chatId={chatId}
            file={selected}
            inspectedAt={summary.inspectedAt}
            mode={mode}
          />
        )}
        {summary?.truncated === true || summary?.countsPartial === true ? (
          <p className="shrink-0 border-t border-border px-3.5 py-1.5 text-[11.5px]/4 text-muted-foreground">
            {summary.truncated
              ? `Many files changed, so only the first ${files.length} are listed.`
              : "Some new files are large, so line counts are partial."}
          </p>
        ) : null}
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-1 border-t border-border px-3 py-1.5">
        {isolation !== null ? (
          <span className="mr-auto truncate font-mono text-[11.5px]/4 text-muted-foreground">
            {isolation}
          </span>
        ) : (
          <span className="mr-auto" />
        )}
        {summary?.branch !== null && summary?.branch !== undefined ? (
          <CopyBranchButton branch={summary.branch} />
        ) : null}
        <Button
          type="button"
          variant="ghost"
          size="md"
          onClick={() => void actions.openChatInEditor(chatId)}
          className="h-7 gap-1.5 px-2 text-[12px]/4 text-muted-foreground hover:text-foreground"
        >
          <CodeIcon aria-hidden="true" className="size-3.5" />
          Open in Editor
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="md"
          onClick={() => void actions.openChatInTerminal(chatId)}
          className="h-7 gap-1.5 px-2 text-[12px]/4 text-muted-foreground hover:text-foreground"
        >
          <SquareTerminalIcon aria-hidden="true" className="size-3.5" />
          Open in Terminal
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="md"
          disabled={refreshing}
          onClick={refresh}
          className="h-7 gap-1.5 px-2 text-[12px]/4 text-muted-foreground hover:text-foreground"
        >
          <RefreshCwIcon
            aria-hidden="true"
            className={cn("size-3.5", refreshing && "animate-spin motion-reduce:animate-none")}
          />
          Refresh
        </Button>
      </div>
    </StudioSidePane>
  );
});
