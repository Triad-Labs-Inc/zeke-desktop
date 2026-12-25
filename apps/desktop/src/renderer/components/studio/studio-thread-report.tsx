import type { StudioThreadMessage } from "@zeke/shared";
import { readStudioReport, type StudioReportOutcome } from "@zeke/shared/studioThreadProgress";
import {
  CheckIcon,
  CircleDashedIcon,
  GitBranchIcon,
  GitPullRequestIcon,
  type LucideIcon,
  XCircleIcon,
} from "lucide-react";
import { memo, useMemo } from "react";
import { changedSummaryOf, isGitBackedChat } from "../../lib/studioGitReview.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import {
  openStudioThread,
  openStudioThreadChanges,
  openStudioThreadFiles,
} from "../../lib/studioThreadOpen.ts";
import { type StudioThreadNode, studioThreadForestOf } from "../../lib/studioThreadTree.ts";
import { cn } from "../../lib/utils.ts";
import type { MarkdownLocalLinkResolution } from "../file-preview/markdown-content.tsx";
import { Button } from "../ui/button.tsx";
import { StudioCardRow, studioCardClass } from "./studio-card.tsx";
import { StudioFoldedText } from "./studio-folded-text.tsx";
import { StudioOtherThread, useStudioThreadName } from "./studio-other-thread.tsx";

/** How work ended that was not finished, before anything its agent says. */
const endings: Readonly<
  Record<
    Exclude<StudioReportOutcome, "finished">,
    { readonly words: string; readonly Icon: LucideIcon; readonly className?: string }
  >
> = {
  failed: {
    words: "Failed before it was done",
    Icon: XCircleIcon,
    className: "text-pill-danger-foreground",
  },
  stopped: { words: "Stopped before it was done", Icon: CircleDashedIcon },
  settled: { words: "Settled before it was done", Icon: CircleDashedIcon },
  deleted: { words: "Deleted before it was done", Icon: CircleDashedIcon },
};

const countWords = (count: number, one: string): string =>
  `${count} ${one}${count === 1 ? "" : "s"}`;

/** What the thread worked on, as far as the window knows it, and the way there. */
const useReportedWork = (node: StudioThreadNode | undefined, reportedBranch: string | null) => {
  const chat = node?.summary.chat;
  const chatId = chat?.chatId ?? null;
  const isCoding = useStudioStore((s) => isGitBackedChat(s, chat));
  const repo = useStudioStore(
    (s) => s.codebases.find(({ codebaseId }) => codebaseId === chat?.codebaseId)?.name ?? null,
  );
  const pullRequest = useStudioStore((s) =>
    chatId === null ? null : (s.prStatuses[chatId]?.pr?.number ?? null),
  );
  const changes = useStudioStore((s) => changedSummaryOf(s, chatId));
  const libraryFiles = useStudioStore((s) => s.libraryFiles);
  const fileCount = useMemo(
    () =>
      chatId === null
        ? 0
        : libraryFiles.filter((file) => file.sourceChatId === chatId && file.deletedAt === null)
            .length,
    [libraryFiles, chatId],
  );
  // Its commits stay on their branch, also when the thread is gone.
  const branch = reportedBranch ?? chat?.worktreeBranch ?? null;
  const onBranch = {
    Icon: branch === null ? CheckIcon : GitBranchIcon,
    words: branch === null ? [] : [branch],
  };
  if (chat === undefined || chatId === null) return { ...onBranch, action: null };
  if (isCoding) {
    const what = pullRequest === null ? (branch ?? "Changes") : `Pull request ${pullRequest}`;
    return {
      Icon: pullRequest === null ? GitBranchIcon : GitPullRequestIcon,
      words: [
        repo === null ? what : `${what} in ${repo}`,
        ...(changes === null
          ? []
          : [
              `${countWords(changes.files.length, "file")} changed${changes.truncated ? " or more" : ""}`,
            ]),
      ],
      action: { label: "Review changes", open: () => openStudioThreadChanges(chatId) },
    };
  }
  return fileCount > 0
    ? {
        Icon: CheckIcon,
        words: [countWords(fileCount, "file")],
        action: {
          label: fileCount === 1 ? "Show file" : "Show files",
          open: () => openStudioThreadFiles(chatId),
        },
      }
    : { ...onBranch, action: { label: "Open", open: () => openStudioThread(chatId) } };
};

/**
 * What a thread inside this one told when its work was over: which thread, how
 * it ended, where its work is, and its words, folded when long. The reply below it is this
 * thread's own.
 */
export const StudioThreadReport = memo(function StudioThreadReport({
  report,
  onOpenLink,
  resolveLocalLink,
}: {
  readonly report: StudioThreadMessage;
  readonly onOpenLink: (url: string) => void;
  readonly resolveLocalLink: (filePath: string) => MarkdownLocalLinkResolution | null;
}) {
  const { fromChatId, fromLabel } = report;
  const name = useStudioThreadName(fromChatId, fromLabel);
  const node = useStudioStore((s) =>
    fromChatId === null ? undefined : studioThreadForestOf(s).byId.get(fromChatId),
  );
  const { outcome, branch, more } = readStudioReport(report);
  const work = useReportedWork(node, branch);
  const ending = outcome === "finished" ? null : endings[outcome];
  const Icon = ending?.Icon ?? work.Icon;
  return (
    <li
      aria-label={`Report from ${name}`}
      data-studio-thread-report=""
      className={cn(studioCardClass, "flex flex-col gap-2.5 px-4 py-3")}
    >
      <StudioCardRow
        mark={
          <Icon
            aria-hidden="true"
            className={cn(
              "size-[18px] shrink-0",
              ending === null ? "text-working" : (ending.className ?? "text-muted-foreground"),
            )}
          />
        }
        title={
          <StudioOtherThread
            chatId={fromChatId}
            label={fromLabel}
            className="text-heading font-semibold text-foreground"
          />
        }
        detail={
          <>
            {ending === null ? null : (
              <>
                <span className={ending.className}>{ending.words}</span>
                {" · "}
              </>
            )}
            {["Report by its agent", ...work.words].join(" · ")}
          </>
        }
        action={
          work.action === null ? undefined : (
            <Button
              type="button"
              variant="outline"
              aria-label={
                work.action.label === "Open" ? `Open ${name}` : `${work.action.label} of ${name}`
              }
              onClick={work.action.open}
              className="text-detail"
            >
              {work.action.label}
            </Button>
          )
        }
      />
      <StudioFoldedText
        text={report.body}
        // Only its start: the reply below is what the person came for.
        lines={3}
        what={`the report from ${name}`}
        onOpenLink={onOpenLink}
        resolveLocalLink={resolveLocalLink}
      />
      {more === null ? null : (
        <p className="flex min-w-0 text-detail whitespace-pre text-muted-foreground">
          <span className="shrink-0">The rest of its answer is in </span>
          <StudioOtherThread chatId={fromChatId} label={fromLabel} />
        </p>
      )}
    </li>
  );
});
