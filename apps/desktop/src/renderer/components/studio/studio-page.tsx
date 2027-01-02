import type {
  RunnerProviderCapability,
  RunTarget,
  StudioActivityItem,
  StudioApproval,
  StudioBoardAsk,
  StudioApprovalDecision,
  StudioHandoffReceipt,
  StudioLibraryFile,
  StudioMessage,
  StudioRun,
  StudioRunStatus,
  StudioThreadMessage,
} from "@zeke/shared";
import { studioBoardJobWords } from "@zeke/shared/studioBoardJobs";
import { isStudioBoardPath } from "@zeke/shared/studioBoards";
import { isTerminalRunStatus } from "@zeke/shared/studioState";
import { tellingRunOf } from "@zeke/shared/studioThreadProgress";
import type { StudioPassageSend } from "@zeke/shared/studioPassages";
import type { StudioSpaceEdit } from "@zeke/shared/studioSpaceEdits";
import type { StudioWorkspaceSend } from "@zeke/shared/studioWorkspaceSends";
import { ArrowDownIcon, Loader2Icon } from "lucide-react";
import {
  Fragment,
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  RunnerSupervisorPhase,
  StudioChatPage,
  StudioRecoverMode,
} from "../../../studioIpc.ts";
import { splitStudioTurn, studioBurstEndMs } from "../../lib/studioActivityBursts.ts";
import {
  focusAfterStudioArrival,
  keepStudioPlace,
  restoreStudioPlace,
  type StudioConversation,
  StudioConversationContext,
  takeStudioArrival,
} from "../../lib/studioConversationPlace.ts";
import { buildRunTarget } from "../../lib/studioModels.ts";
import { computeStudioTimelineSwitches } from "../../lib/studioModelSwitch.ts";
import { isStudioOnboardingActive } from "../../lib/studioOnboarding.ts";
import { groupStudioQuestions, placeStudioQuestions } from "../../lib/studioQuestionView.ts";
import { areSameProps } from "../../lib/sameProps.ts";
import { studioRunWaitWords, useStudioRunWaitWords } from "../../lib/studioRunWaits.ts";
import { isStudioThreadSettled } from "../../lib/studioSettled.ts";
import { studioStore, useStudioStore } from "../../lib/studioStore.ts";
import { focusStudioMessageBox, studioNewThreadShortcut } from "../../lib/studioThreadStart.ts";
import type { StudioProseState } from "../../lib/useStudioReplyPace.ts";
import type { StudioStoreState } from "../../lib/studioStoreTypes.ts";
import { cn } from "../../lib/utils.ts";
import { Notice } from "../notice.tsx";
import { PageHeader } from "../page-header.tsx";
import { Button } from "../ui/button.tsx";
import { useShortcut } from "../ui/shortcuts.tsx";
import { modalDialogIsOpen } from "../../lib/modalDialog.ts";
import {
  StudioActiveBurstCard,
  StudioBurstReceipt,
  StudioLiveMark,
  StudioPlanCard,
  StudioRunFailure,
  studioBurstSpan,
  studioLiveHeadline,
  studioLiveTextClass,
  studioRunStartMs,
} from "./studio-activity-and-plan.tsx";
import { isSpentStudioWake, StudioStoppedMail, StudioThreadMail } from "./studio-thread-mail.tsx";
import { isStudioRunCutOff } from "./studio-limit-wait.tsx";
import { StudioReadThreadsLines } from "./studio-read-threads.tsx";
import { StudioSentMail } from "./studio-sent-mail.tsx";
import { StudioEditedSpaces } from "./studio-space-edit.tsx";
import { StudioSentToWorkspace } from "./studio-workspace-send.tsx";
import { StudioCopyWords } from "./studio-copy-words.tsx";
import { StudioReplyProse } from "./studio-reply-prose.tsx";
import { studioMessageParts } from "../../lib/studioQuoteParts.ts";
import { StudioPassageBar } from "./studio-passage-bar.tsx";
import { StudioQuoteCard } from "./studio-quote-card.tsx";
import { StudioSentPassages } from "./studio-send-passage.tsx";
import { StudioFoldedText } from "./studio-folded-text.tsx";
import { StudioAppApprovals } from "./studio-app-approvals.tsx";
import { StudioInterruptedBanner } from "./studio-approval-card.tsx";
import { StudioRunArtifacts } from "./studio-artifact-cards.tsx";
import { studioColumnClass, studioGutterClass } from "./studio-chat-layout.ts";
import { StudioRunCodebaseReceipts } from "./studio-codebase-receipt.tsx";
import { StudioQuestionCards } from "./studio-question-card.tsx";
import { StudioQuestionWatch } from "./studio-question-notices.tsx";
import { StudioStartedThreads } from "./studio-started-threads.tsx";
import { StudioTaskBrief } from "./studio-task-brief.tsx";
import { StudioThreadHeaderMenu } from "./studio-copy-id.tsx";
import { StudioMessageBox } from "./studio-message-box.tsx";
import { StudioMessageAttachmentChips } from "./studio-file-chips.tsx";
import { StudioElapsedTimer } from "./studio-elapsed-timer.tsx";
import { studioAskStudioShortcut, studioExpandPreviewShortcut } from "./studio-focus-controls.tsx";
import { StudioCodebasesView } from "./studio-codebases-view.tsx";
import { StudioFilesView } from "./studio-files-view.tsx";
import { StudioHandoffDialog, StudioHandoffReceiptCard } from "./studio-handoff-dialog.tsx";
import { StudioPageHeading } from "./studio-page-heading.tsx";
import { StudioThreadCheckoutActions } from "./studio-thread-checkout-actions.tsx";
import { StudioThreadFilesButton, StudioThreadFilesPane } from "./studio-thread-files-pane.tsx";
import { type StudioPreviewFocus, StudioPreviewPane } from "./studio-preview-pane.tsx";
import { StudioChangesSummaryBar, StudioUndoTurn } from "./studio-changes-chrome.tsx";
import { StudioThreadsButton, StudioWorkPane } from "./studio-work-pane.tsx";
import { StudioPrPanel } from "./studio-pr-panel.tsx";
import { useStudioDiffAutoRefresh } from "../../lib/studioGitReview.ts";
import { StudioProjectHome } from "./studio-project-home.tsx";
import { StudioFirstRunHome } from "./studio-first-run-home.tsx";
import { StudioOnboarding } from "./studio-onboarding.tsx";
import { StudioProviderSetupCard } from "./studio-provider-setup.tsx";
import type { MarkdownLocalLinkResolution } from "../file-preview/markdown-content.tsx";

const openStudioLink = (url: string) => {
  window.zeke.openMessageLink(url).catch(() => undefined);
};

const normalizeLocalLinkPath = (value: string): string =>
  value.replaceAll("\\", "/").replace(/^\.\//, "").toLowerCase();

const baseNameOf = (normalizedPath: string): string => {
  const slash = normalizedPath.lastIndexOf("/");
  return slash === -1 ? normalizedPath : normalizedPath.slice(slash + 1);
};

const autoScrollThresholdPx = 80;
/** Nothing the person scrolled: only an end that is really in view counts, short of rounding. */
const endInViewPx = 2;
/**
 * Where to start reading the open questions the conversation ends in, when
 * they are too tall for the view; else `null`.
 */
const tallQuestionsStart = (el: HTMLElement): number | null => {
  const cards = [...el.querySelectorAll<HTMLElement>("[data-studio-question]")];
  let first = cards.pop();
  if (first === undefined) {
    return null;
  }
  const topOf = (y: number) => y - el.getBoundingClientRect().top + el.scrollTop;
  const below = el.scrollHeight - topOf(first.getBoundingClientRect().bottom);
  for (let above = cards.pop(); above?.nextElementSibling === first; above = cards.pop()) {
    first = above;
  }
  // A little above it, so its own edge shows.
  const start = topOf(first.getBoundingClientRect().top) - 12;
  return below <= autoScrollThresholdPx && start < el.scrollHeight - el.clientHeight ? start : null;
};

/** Shows the end of the conversation, or the start of the tall questions it ends in. */
const scrollToEnd = (el: HTMLElement) => {
  const start = tallQuestionsStart(el);
  if (start === null) {
    el.scrollTop = el.scrollHeight;
    return;
  }
  // Whoever is filling one in stays where they are in it.
  if (document.activeElement?.parentElement?.closest("[data-studio-question]") == null) {
    el.scrollTop = start;
  }
};
const emptyLibraryFiles: ReadonlyArray<StudioLibraryFile> = [];
const emptyActivities: ReadonlyArray<StudioActivityItem> = [];
const emptyApprovals: ReadonlyArray<StudioApproval> = [];

const unusualStatusMeta = (
  activeRunStatus: StudioRunStatus | null,
  runnerPhase: RunnerSupervisorPhase,
  waitWords: string | null,
): string | undefined => {
  if (runnerPhase === "restarting") {
    return "Restarting…";
  }
  if (runnerPhase === "circuit_open") {
    return "Stopped";
  }
  if (activeRunStatus === null) {
    return undefined;
  }
  switch (activeRunStatus) {
    case "waiting_approval":
      return "Waiting for approval";
    case "cancelling":
      return "Stopping…";
    case "queued":
      return waitWords ?? "Queued";
    case "starting":
    case "running":
      return "Working…";
    default:
      return undefined;
  }
};

/** Whether a new thread would take words from the page that are saved nowhere yet. */
const hasUnsavedWords = (): boolean => {
  const field = document.activeElement;
  const isTypingElsewhere =
    (field instanceof HTMLTextAreaElement ||
      (field instanceof HTMLInputElement && !["checkbox", "radio"].includes(field.type))) &&
    field.value !== "" &&
    field.getAttribute("aria-label")?.startsWith("Message Studio") !== true;
  return isTypingElsewhere || document.querySelector("[data-studio-unsaved]") !== null;
};

/** In a narrow page a preview covers the message box, and only its own Close waits for its save. */
const isPageCovered = (): boolean =>
  document.querySelector('[data-preview-layout="compact"]') !== null;

/** The open chat's run at work or next in line. */
const activeRunOf = (s: StudioStoreState): StudioRun | undefined =>
  s.activeView !== "chats" || s.selectedChatId === null
    ? undefined
    : s.chatPages[s.selectedChatId]?.runs.find((run) => !isTerminalRunStatus(run.status));

const hasBoard = (files: ReadonlyArray<StudioLibraryFile> | undefined): boolean =>
  files?.some(({ relativePath }) => isStudioBoardPath(relativePath)) === true;

/**
 * One turn of the agent's work in the order it happened: prose and bursts of
 * steps interleaved (`splitStudioTurn`), the burst at the bottom of a running
 * turn as the live card, then approvals, a failure, and the harness's plan.
 * The threads it started are one card, where the first of them was started.
 */
function StudioTurn({
  run,
  replyId,
  content,
  streaming,
  activities,
  approvals,
  onDecideApproval,
  resolveLocalLink,
  isOnBoard,
}: {
  readonly run: StudioRun | undefined;
  /** The message with its words; the run's while it has none. */
  readonly replyId: string;
  /** Whether the turn has changed a whiteboard. */
  readonly isOnBoard: boolean;
  readonly content: string;
  readonly streaming: boolean;
  readonly activities: ReadonlyArray<StudioActivityItem>;
  readonly approvals: ReadonlyArray<StudioApproval>;
  readonly onDecideApproval: (
    runId: string,
    approvalId: string,
    decision: StudioApprovalDecision,
  ) => Promise<boolean>;
  readonly resolveLocalLink: (
    filePath: string,
    label: string,
    rawTarget: string,
  ) => MarkdownLocalLinkResolution | null;
}) {
  const segments = useMemo(() => splitStudioTurn(content, activities), [content, activities]);
  const working = run !== undefined && !isTerminalRunStatus(run.status);
  const lastSegment = segments.at(-1);
  // How the turn ended belongs to its last steps, also with a card of threads under them.
  const lastIndex = working
    ? segments.length - 1
    : segments.findLastIndex(({ kind }) => kind !== "threads");
  const startedThreads =
    run === undefined ? null : (
      <StudioStartedThreads
        key="threads"
        chatId={run.chatId}
        runId={run.runId}
        ownProvider={run.target.provider}
        items={activities}
      />
    );
  const endsInBurst = lastSegment?.kind === "burst";
  const isAtWork = run === undefined || run.status === "running" || run.status === "starting";
  /** Only the last words are still being written, and not at a stop such as an approval. */
  const proseState = (last: boolean): StudioProseState =>
    !streaming ? "done" : isAtWork && last ? "writing" : "stopped";
  // A running turn with nothing written yet, or paused on something other than
  // writing, still shows the live card, with no steps when it has none.
  const showsEmptyLiveCard =
    working &&
    !endsInBurst &&
    (lastSegment === undefined ||
      lastSegment.kind === "threads" ||
      run.status === "waiting_approval" ||
      run.status === "queued" ||
      run.status === "cancelling");
  // A finished turn with no steps still says how long it took, or that it failed.
  // Stopped and interrupted turns already say so below.
  const showsEmptyReceipt =
    run !== undefined &&
    segments.every(({ kind }) => kind !== "burst") &&
    (run.status === "completed" || run.status === "failed");

  return (
    <>
      {run !== undefined ? <StudioPlanCard run={run} /> : null}
      {showsEmptyReceipt ? (
        <StudioFinishedBurst run={run} items={emptyActivities} first last />
      ) : null}
      {segments.map((segment, index) => {
        const last = index === lastIndex;
        if (segment.kind === "threads") {
          return startedThreads;
        }
        if (segment.kind === "prose") {
          return (
            <StudioReplyProse
              key={segment.key}
              proseId={`${replyId}:${segment.key}`}
              text={segment.text}
              state={proseState(last)}
              onOpenLink={openStudioLink}
              resolveLocalLink={resolveLocalLink}
            />
          );
        }
        if (run === undefined) {
          return null;
        }
        const first = index === 0;
        if (working && last) {
          const { startMs } = studioBurstSpan({ run, items: segment.burst.items, first, last });
          return (
            <Fragment key={segment.key}>
              <StudioActiveBurstCard
                run={run}
                items={segment.burst.items}
                sinceMs={startMs ?? studioRunStartMs(run)}
                isOnBoard={isOnBoard}
              />
              <StudioReadThreadsLines items={segment.burst.items} />
            </Fragment>
          );
        }
        // Built like the live one above, so that a list the person opened stays open when it ends.
        return (
          <Fragment key={segment.key}>
            <StudioFinishedBurst run={run} items={segment.burst.items} first={first} last={last} />
            <StudioReadThreadsLines items={segment.burst.items} />
          </Fragment>
        );
      })}
      {/* No step told of them: the threads themselves still name this turn. */}
      {segments.some(({ kind }) => kind === "threads") ? null : startedThreads}
      {showsEmptyLiveCard ? (
        <StudioActiveBurstCard
          run={run}
          isOnBoard={isOnBoard}
          items={emptyActivities}
          sinceMs={
            lastSegment === undefined
              ? studioRunStartMs(run)
              : (studioBurstEndMs(activities) ?? studioRunStartMs(run))
          }
        />
      ) : null}
      <StudioAppApprovals run={run} approvals={approvals} onDecide={onDecideApproval} />
      {run !== undefined ? <StudioRunFailure run={run} /> : null}
      {run?.status === "cancelled" ? (
        <p className="text-detail text-muted-foreground">Task stopped.</p>
      ) : null}
    </>
  );
}

/** A burst of steps that is over. */
const StudioFinishedBurst = memo(function StudioFinishedBurst({
  run,
  items,
  first,
  last,
}: {
  readonly run: StudioRun;
  readonly items: ReadonlyArray<StudioActivityItem>;
  readonly first: boolean;
  readonly last: boolean;
}) {
  const { startMs, endMs } = studioBurstSpan({ run, items, first, last });
  if (items.length === 0 && run.status === "completed" && (startMs === null || endMs === null)) {
    return null;
  }
  return <StudioBurstReceipt run={run} items={items} startMs={startMs} endMs={endMs} last={last} />;
}, areSameProps);

/** "On Why new users leave · 10 stickies", under what the person asked from a whiteboard. */
function StudioBoardAskLine({
  ask: { fileId, title, about, job },
  words,
  onPreviewFile,
}: {
  readonly ask: StudioBoardAsk;
  readonly words: string;
  readonly onPreviewFile: (fileId: string) => void;
}) {
  const picked = job === null ? "" : studioBoardJobWords[job];
  const rest = [about, picked === words ? "" : picked].filter((part) => part !== "");
  return (
    <p className="mt-0.5 text-detail wrap-anywhere text-muted-foreground">
      On{" "}
      <button
        type="button"
        onClick={() => onPreviewFile(fileId)}
        className="rounded-sm text-left hover:underline focus-visible:outline-2 focus-visible:outline-ring"
      >
        {title}
      </button>
      {rest.map((part) => ` · ${part}`).join("")}
    </p>
  );
}

/**
 * One message with everything under it. A reply that streams in changes the
 * thread's page many times a second, so a row is given only what is its own, as
 * values that stay the same until that changes: the other rows are not drawn again.
 */
const StudioTimelineMessage = memo(function StudioTimelineMessage({
  message,
  run,
  hasReply,
  isFirstRun,
  isNewestRun,
  isNewestReply,
  isAfterLimit,
  hasAsked,
  switchedFrom,
  switchedTo,
  sameProviderSwitch,
  receipt,
  activities,
  approvals,
  files,
  mail,
  sentMail,
  sends,
  spaceEdits,
  passageSends,
  stoppedCount,
  answersShown,
  isAnswerWaiting,
  brief,
  capabilities,
  isBusy,
  resolveLocalLink,
  onDecideApproval,
  onStartNewChatWithFile,
  onPreviewFile,
  onOpenFilesPanel,
}: {
  readonly message: StudioMessage;
  readonly run: StudioRun | undefined;
  /** Whether the run has a reply, which then shows the run's work instead of the person's message. */
  readonly hasReply: boolean;
  readonly isFirstRun: boolean;
  readonly isNewestRun: boolean;
  readonly isNewestReply: boolean;
  /** The run goes on with work a usage limit cut off. */
  readonly isAfterLimit: boolean;
  /** Whether the run asked the person something. */
  readonly hasAsked: boolean;
  /** Both labels, where another provider takes over. */
  readonly switchedFrom: string | undefined;
  readonly switchedTo: string | undefined;
  readonly sameProviderSwitch: string | undefined;
  readonly receipt: StudioHandoffReceipt | undefined;
  readonly activities: ReadonlyArray<StudioActivityItem>;
  readonly approvals: ReadonlyArray<StudioApproval>;
  readonly files: ReadonlyArray<StudioLibraryFile> | undefined;
  /** What the run read from other threads. */
  readonly mail: ReadonlyArray<StudioThreadMessage> | undefined;
  /** What the run sent to other threads. */
  readonly sentMail: ReadonlyArray<StudioThreadMessage> | undefined;
  /** What the run sent to channels and direct messages without asking. */
  readonly sends: ReadonlyArray<StudioWorkspaceSend> | undefined;
  /** What the run changed in Spaces without asking, or could not. */
  readonly spaceEdits: ReadonlyArray<StudioSpaceEdit> | undefined;
  /** The passages of it the person sent to channels and direct messages. */
  readonly passageSends: ReadonlyArray<StudioPassageSend> | undefined;
  readonly stoppedCount: number;
  readonly answersShown: ReadonlySet<string>;
  readonly isAnswerWaiting: boolean;
  readonly brief: StudioChatPage["brief"];
  readonly capabilities: ReadonlyArray<RunnerProviderCapability>;
  readonly isBusy: boolean;
  readonly resolveLocalLink: (filePath: string) => MarkdownLocalLinkResolution | null;
  readonly onDecideApproval: (
    runId: string,
    approvalId: string,
    decision: StudioApprovalDecision,
  ) => Promise<boolean>;
  readonly onStartNewChatWithFile: (fileId: string) => Promise<unknown>;
  readonly onPreviewFile: (fileId: string) => void;
  readonly onOpenFilesPanel: () => void;
}) {
  const hasWords = message.content.trim().length > 0;
  if (message.role === "user") {
    // A run other threads' messages started has none of the person's words.
    const isTyped = run?.origin !== "delegation";
    if (
      run !== undefined &&
      !isNewestRun &&
      !hasAsked &&
      activities.length === 0 &&
      isSpentStudioWake(run, mail, stoppedCount) &&
      sentMail === undefined &&
      sends === undefined &&
      spaceEdits === undefined
    ) {
      return null;
    }
    return (
      <div
        data-studio-part={message.messageId}
        className="flex min-w-0 flex-col gap-4.5 empty:hidden"
      >
        {switchedFrom !== undefined ? (
          <div
            role="separator"
            aria-label={`Switched from ${switchedFrom} to ${switchedTo}`}
            className="flex items-center gap-3 text-xs text-muted-foreground"
          >
            <span className="h-px flex-1 bg-border" />
            <span className="min-w-0 truncate">
              {switchedFrom} → {switchedTo}
            </span>
            <span className="h-px flex-1 bg-border" />
          </div>
        ) : sameProviderSwitch !== undefined ? (
          <p className="text-center text-xs text-muted-foreground">
            Switched to {sameProviderSwitch}
          </p>
        ) : null}
        {receipt !== undefined ? (
          <StudioHandoffReceiptCard receipt={receipt} capabilities={capabilities} />
        ) : null}
        {run !== undefined ? (
          <StudioThreadMail
            run={run}
            messages={mail}
            answersShown={answersShown}
            isAnswerWaiting={isAnswerWaiting}
            brief={brief}
            isFirst={isFirstRun}
            stoppedCount={stoppedCount}
            isAfterLimit={isAfterLimit}
            onOpenLink={openStudioLink}
            resolveLocalLink={resolveLocalLink}
          />
        ) : null}
        {isTyped ? (
          <div className="group/copy flex flex-col items-end">
            <div className="max-w-[min(520px,90%)] min-w-0 rounded-2xl bg-muted px-4.5 py-3 text-reading text-foreground">
              {hasWords ? (
                <div data-studio-copied="" className="flex min-w-0 flex-col gap-3">
                  {studioMessageParts(message.content).map(({ kind, text }, index, { length }) =>
                    text.trim() === "" ? null : kind === "quote" ? (
                      <StudioQuoteCard key={index} text={text} surface="bubble" />
                    ) : (
                      <StudioFoldedText
                        key={index}
                        id={length === 1 ? message.messageId : `${message.messageId}:${index}`}
                        text={text}
                        what="your message"
                        lines={8}
                        showCopyButton
                        surface="muted"
                        onOpenLink={openStudioLink}
                        resolveLocalLink={resolveLocalLink}
                      />
                    ),
                  )}
                </div>
              ) : null}
              {message.board === undefined ? null : (
                <StudioBoardAskLine
                  ask={message.board}
                  words={message.content}
                  onPreviewFile={onPreviewFile}
                />
              )}
              <StudioMessageAttachmentChips
                attachments={message.attachments}
                disabled={isBusy}
                onStartNewChatWithFile={onStartNewChatWithFile}
                onPreviewFile={onPreviewFile}
              />
            </div>
            {hasWords ? (
              // Most of its height is the gap that is under the message anyway.
              <StudioCopyWords
                what="message"
                text={message.content}
                className="mt-1 -mr-[5px] -mb-2.5 flex-row-reverse"
              />
            ) : null}
          </div>
        ) : null}

        {run !== undefined && !hasReply ? (
          <div className="flex min-w-0 flex-col gap-2.5">
            <StudioTurn
              run={run}
              replyId={run.runId}
              isOnBoard={hasBoard(files)}
              content=""
              streaming={false}
              activities={activities}
              approvals={approvals}
              onDecideApproval={onDecideApproval}
              resolveLocalLink={resolveLocalLink}
            />
            <StudioSentMail
              messages={sentMail}
              onOpenLink={openStudioLink}
              resolveLocalLink={resolveLocalLink}
            />
            <StudioSentToWorkspace run={run} sends={sends} />
            <StudioEditedSpaces run={run} edits={spaceEdits} />
            <StudioRunArtifacts
              runId={run.runId}
              files={files}
              onOpen={onPreviewFile}
              onOpenFilesPanel={onOpenFilesPanel}
            />
            <StudioRunCodebaseReceipts chatId={run.chatId} runId={run.runId} />
            <StudioStoppedMail count={stoppedCount} />
            <StudioUndoTurn run={run} />
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <article
      aria-label="Studio response"
      data-studio-part={message.messageId}
      className="group/copy flex min-w-0 flex-col gap-2.5"
    >
      <StudioTurn
        run={run}
        replyId={message.messageId}
        isOnBoard={run !== undefined && hasBoard(files)}
        content={message.content}
        streaming={!message.finalized}
        activities={activities}
        approvals={approvals}
        onDecideApproval={onDecideApproval}
        resolveLocalLink={resolveLocalLink}
      />
      {run !== undefined ? (
        <>
          <StudioSentMail
            messages={sentMail}
            onOpenLink={openStudioLink}
            resolveLocalLink={resolveLocalLink}
          />
          <StudioSentToWorkspace run={run} sends={sends} />
          <StudioEditedSpaces run={run} edits={spaceEdits} />
          <StudioRunArtifacts
            runId={run.runId}
            files={files}
            onOpen={onPreviewFile}
            onOpenFilesPanel={onOpenFilesPanel}
          />
          <StudioRunCodebaseReceipts chatId={run.chatId} runId={run.runId} />
          <StudioStoppedMail count={stoppedCount} />
        </>
      ) : null}
      {passageSends === undefined ? null : <StudioSentPassages sends={passageSends} />}
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2.5 empty:hidden">
        {run !== undefined ? <StudioUndoTurn run={run} /> : null}
        {/* Last, so "Copied" moves nothing. */}
        {hasWords && message.finalized ? (
          <StudioCopyWords
            what="reply"
            text={message.content}
            isAlwaysShown={isNewestReply}
            className="-ml-[5px]"
          />
        ) : null}
      </div>
    </article>
  );
});

function StudioMessageTimeline({
  messages,
  runs,
  approvals,
  activitiesByRun,
  handoffReceipts,
  libraryFiles,
  filesByRun,
  threadMessagesByRun,
  stoppedMessagesByRun,
  questions,
  sentThreadMessages,
  workspaceSends,
  spaceEdits,
  passageSends,
  brief,
  capabilities,
  composerTarget,
  busyAction,
  onDecideApproval,
  onRecoverRun,
  onStartNewChatWithFile,
  onPreviewFile,
  onOpenFilesPanel,
}: {
  readonly messages: ReadonlyArray<StudioMessage>;
  readonly runs: ReadonlyArray<StudioRun>;
  readonly approvals: ReadonlyArray<StudioApproval>;
  readonly activitiesByRun: Readonly<Record<string, ReadonlyArray<StudioActivityItem>>>;
  readonly handoffReceipts: Readonly<Record<string, StudioHandoffReceipt>>;
  readonly libraryFiles: ReadonlyArray<StudioLibraryFile>;
  readonly filesByRun: Readonly<Record<string, ReadonlyArray<StudioLibraryFile>>> | undefined;
  readonly threadMessagesByRun: StudioChatPage["threadMessagesByRun"];
  readonly stoppedMessagesByRun: StudioChatPage["stoppedMessagesByRun"];
  readonly questions: StudioChatPage["questions"];
  readonly sentThreadMessages: StudioChatPage["sentThreadMessages"];
  readonly workspaceSends: StudioChatPage["workspaceSends"];
  readonly spaceEdits: StudioChatPage["spaceEdits"];
  readonly passageSends: StudioChatPage["passageSends"];
  readonly brief: StudioChatPage["brief"];
  readonly capabilities: ReadonlyArray<RunnerProviderCapability>;
  readonly composerTarget: RunTarget;
  readonly busyAction: boolean;
  readonly onDecideApproval: (
    runId: string,
    approvalId: string,
    decision: StudioApprovalDecision,
  ) => Promise<boolean>;
  readonly onRecoverRun: (chatId: string, runId: string, mode: StudioRecoverMode) => Promise<void>;
  readonly onStartNewChatWithFile: (fileId: string) => Promise<unknown>;
  readonly onPreviewFile: (fileId: string) => void;
  readonly onOpenFilesPanel: () => void;
}) {
  const runsById = useMemo(() => new Map(runs.map((run) => [run.runId, run])), [runs]);
  const hasActiveRun = useMemo(() => runs.some((run) => !isTerminalRunStatus(run.status)), [runs]);
  const switches = useMemo(
    () =>
      computeStudioTimelineSwitches({
        runs,
        messages,
        activitiesByRun,
        capabilities,
        composerTarget,
        hasActiveRun,
      }),
    [runs, messages, activitiesByRun, capabilities, composerTarget, hasActiveRun],
  );
  const approvalsByRun = useMemo(() => Map.groupBy(approvals, ({ runId }) => runId), [approvals]);
  const sentMailByRun = useMemo(
    () => Map.groupBy(sentThreadMessages ?? [], ({ fromRunId }) => fromRunId),
    [sentThreadMessages],
  );
  // One the person was asked about shows at its question.
  const sendsByRun = useMemo(
    () =>
      Map.groupBy(
        (workspaceSends ?? []).filter(({ isAsked }) => !isAsked),
        ({ runId }) => runId,
      ),
    [workspaceSends],
  );
  const spaceEditsByRun = useMemo(
    () =>
      Map.groupBy(
        (spaceEdits ?? []).filter(({ isAsked }) => !isAsked),
        ({ runId }) => runId,
      ),
    [spaceEdits],
  );
  const passageSendsByMessage = useMemo(
    () => Map.groupBy(passageSends ?? [], ({ sourceMessageId }) => sourceMessageId),
    [passageSends],
  );

  const assistantMessageRunIds = useMemo(() => {
    const set = new Set<string>();
    for (const msg of messages) {
      if (msg.role === "assistant" && msg.runId !== null) {
        set.add(msg.runId);
      }
    }
    return set;
  }, [messages]);

  const resolveLocalLink = useMemo(() => {
    const byPath = new Map<string, StudioLibraryFile>();
    const byBasename = new Map<string, StudioLibraryFile | null>();
    for (const file of libraryFiles) {
      const rel = normalizeLocalLinkPath(file.relativePath);
      const storage = normalizeLocalLinkPath(file.storagePath);
      byPath.set(rel, file);
      byPath.set(storage, file);
      const names = new Set([baseNameOf(rel), file.displayName.toLowerCase()]);
      for (const name of names) {
        if (name.length === 0) {
          continue;
        }
        const existing = byBasename.get(name);
        if (existing === undefined) {
          byBasename.set(name, file);
        } else if (existing !== null && existing.fileId !== file.fileId) {
          byBasename.set(name, null);
        }
      }
    }
    return (filePath: string): MarkdownLocalLinkResolution | null => {
      const normalized = normalizeLocalLinkPath(filePath);
      const matched = byPath.get(normalized) ?? byBasename.get(baseNameOf(normalized)) ?? null;
      if (matched === null) {
        return null;
      }
      return {
        title: matched.displayName,
        onOpen: () => onPreviewFile(matched.fileId),
      };
    };
  }, [libraryFiles, onPreviewFile]);

  const newestRun = runs.at(-1);
  /** What says how the thread is doing, in the sidebar and to the thread above as well. */
  const tellingRun = useMemo(() => tellingRunOf(runs), [runs]);
  // What only a thread that goes on can do: the next message, and picking up an interrupted task.
  const isSettled = useStudioStore((s) => isStudioThreadSettled(s, s.selectedChatId));
  const asked = useMemo(
    () => groupStudioQuestions(questions, threadMessagesByRun),
    [questions, threadMessagesByRun],
  );
  const questionPlaces = useMemo(
    () => placeStudioQuestions(asked.groups, messages),
    [asked, messages],
  );

  const newestReplyId = messages.findLast(({ role }) => role === "assistant")?.messageId;

  const drawMessage = (message: StudioMessage) => {
    const { messageId } = message;
    const run = message.runId === null ? undefined : runsById.get(message.runId);
    const runId = run?.runId ?? "";
    const handoff = switches.handoffByMessageId.get(messageId);
    return (
      <StudioTimelineMessage
        key={messageId}
        message={message}
        run={run}
        hasReply={assistantMessageRunIds.has(runId)}
        isFirstRun={run === runs[0]}
        isNewestRun={run === newestRun}
        isNewestReply={messageId === newestReplyId}
        isAfterLimit={isStudioRunCutOff(runsById.get(run?.recoveryOfRunId ?? ""))}
        hasAsked={asked.groups.has(runId)}
        switchedFrom={handoff?.fromLabel}
        switchedTo={handoff?.toLabel}
        sameProviderSwitch={switches.sameProviderSwitchByMessageId.get(messageId)}
        receipt={handoffReceipts[runId]}
        activities={activitiesByRun[runId] ?? emptyActivities}
        approvals={approvalsByRun.get(runId) ?? emptyApprovals}
        files={filesByRun?.[runId]}
        mail={threadMessagesByRun?.[runId]}
        sentMail={sentMailByRun.get(runId)}
        sends={sendsByRun.get(runId)}
        spaceEdits={spaceEditsByRun.get(runId)}
        passageSends={passageSendsByMessage.get(messageId)}
        stoppedCount={stoppedMessagesByRun?.[runId] ?? 0}
        answersShown={asked.answerIds}
        isAnswerWaiting={asked.isAnswerWaiting}
        brief={brief}
        capabilities={capabilities}
        // Only files can be pressed here, so the other messages need not know.
        isBusy={busyAction && message.attachments.length > 0}
        resolveLocalLink={resolveLocalLink}
        onDecideApproval={onDecideApproval}
        onStartNewChatWithFile={onStartNewChatWithFile}
        onPreviewFile={onPreviewFile}
        onOpenFilesPanel={onOpenFilesPanel}
      />
    );
  };

  return (
    <div className={cn(studioColumnClass, "flex flex-col gap-4.5")}>
      {brief === undefined ? null : (
        <StudioTaskBrief
          brief={brief}
          onOpenLink={openStudioLink}
          resolveLocalLink={resolveLocalLink}
        />
      )}
      {/* One list, so a run's questions stay the same elements when its reply comes in above them. */}
      {[
        ...messages.flatMap((message) => {
          const group = questionPlaces.afterMessage.get(message.messageId);
          return group === undefined
            ? [drawMessage(message)]
            : [drawMessage(message), <StudioQuestionCards key={group.key} group={group} />];
        }),
        ...questionPlaces.unplaced.map((group) => (
          <StudioQuestionCards key={group.key} group={group} />
        )),
      ]}

      {switches.pendingHandoff !== null && !isSettled ? (
        <div
          role="separator"
          aria-label={`Next message will switch from ${switches.pendingHandoff.fromLabel} to ${switches.pendingHandoff.toLabel}`}
          className="flex items-center gap-3 text-xs text-muted-foreground"
        >
          <span className="h-px flex-1 bg-border" />
          <span className="min-w-0 truncate">
            Next message switches {switches.pendingHandoff.fromLabel} →{" "}
            {switches.pendingHandoff.toLabel}
          </span>
          <span className="h-px flex-1 bg-border" />
        </div>
      ) : null}

      {tellingRun?.status === "interrupted" ? (
        <StudioInterruptedBanner
          run={tellingRun}
          busy={busyAction}
          onRecover={isSettled ? undefined : onRecoverRun}
        />
      ) : null}
    </div>
  );
}

/**
 * Scrolling conversation viewport keyed per chat so scroll anchoring,
 * `showJumpToLatest`, and `ResizeObserver` state reset cleanly on chat switch
 * without synchronous `setState` in `useEffect`.
 */
function StudioChatViewportInner({
  selectedChatId,
  page,
  chatLoading,
  loadingSnapshot,
  snapshotLoaded,
  busyAction,
  capabilities,
  composerTarget,
  coveredBySettings,
  onDecideApproval,
  onRecoverRun,
  onStartNewChatWithFile,
  onPreviewFile,
  onOpenFilesPanel,
}: {
  readonly selectedChatId: string | null;
  readonly page: StudioChatPage | undefined;
  readonly chatLoading: boolean;
  readonly loadingSnapshot: boolean;
  readonly snapshotLoaded: boolean;
  readonly busyAction: boolean;
  readonly capabilities: ReadonlyArray<RunnerProviderCapability>;
  readonly composerTarget: RunTarget;
  readonly coveredBySettings: boolean;
  readonly onDecideApproval: (
    runId: string,
    approvalId: string,
    decision: StudioApprovalDecision,
  ) => Promise<boolean>;
  readonly onRecoverRun: (chatId: string, runId: string, mode: StudioRecoverMode) => Promise<void>;
  readonly onStartNewChatWithFile: (fileId: string) => Promise<unknown>;
  readonly onPreviewFile: (fileId: string) => void;
  readonly onOpenFilesPanel: () => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);
  const lastObservedHeightRef = useRef<number | null>(null);
  const lastViewHeightRef = useRef<number | null>(null);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);

  const [conversation] = useState<StudioConversation>(() => ({
    openedAt: Date.now(),
    stopFollowing: () => {
      pinnedRef.current = false;
    },
  }));

  const lastMessageContentLength = page?.messages.at(-1)?.content.length ?? 0;
  const messageCount = page?.messages.length ?? 0;
  const approvalCount = page?.approvals.length ?? 0;
  const activityCount = useMemo(() => {
    if (page === undefined) {
      return 0;
    }
    let count = 0;
    for (const items of Object.values(page.activities)) {
      count += items.length;
    }
    return count;
  }, [page]);
  const receiptCount = page !== undefined ? Object.keys(page.handoffReceipts).length : 0;
  const scrollTrigger = `${messageCount}:${lastMessageContentLength}:${approvalCount}:${activityCount}:${receiptCount}`;

  useEffect(() => {
    const el = scrollRef.current;
    if (el !== null && pinnedRef.current && scrollTrigger.length > 0) {
      scrollToEnd(el);
    }
  }, [scrollTrigger]);

  const liveRun = page?.runs.find((run) => !isTerminalRunStatus(run.status));
  const liveRunWaitWords = useStudioRunWaitWords(liveRun);
  const liveRunActivities =
    liveRun !== undefined ? (page?.activities[liveRun.runId] ?? emptyActivities) : emptyActivities;

  /** Follows the newest text while the end is `within` so many pixels of the view. */
  const updateFollowing = useCallback((within: number) => {
    const el = scrollRef.current;
    // Hidden workspace columns under Settings measure 0px height; never unpin while hidden.
    if (el === null || el.clientHeight === 0) {
      return;
    }
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const isNearBottom = distanceFromBottom <= within;
    pinnedRef.current = isNearBottom;
    // Whoever reads the questions at the end is at the latest already.
    const endStart = isNearBottom ? null : tallQuestionsStart(el);
    const isAtLatest =
      isNearBottom || (endStart !== null && el.scrollTop >= endStart - autoScrollThresholdPx);
    setShowJumpToLatest(!isAtLatest);
  }, []);

  const showsTimeline =
    page !== undefined &&
    (page.messages.length > 0 || page.brief !== undefined) &&
    (snapshotLoaded || !loadingSnapshot);
  // Before the scroll to the end above, which is only for one that follows it.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!showsTimeline || el === null || selectedChatId === null) {
      return undefined;
    }
    const arrival = takeStudioArrival(selectedChatId);
    if (arrival !== null) {
      if (arrival.kind === "back" && restoreStudioPlace(selectedChatId, el)) {
        updateFollowing(autoScrollThresholdPx);
      }
      focusAfterStudioArrival(arrival, el);
    }
    return () => keepStudioPlace(selectedChatId, el, pinnedRef.current);
  }, [selectedChatId, showsTimeline, updateFollowing]);

  const hasMessages = messageCount > 0;
  useEffect(() => {
    const content = contentRef.current;
    if (!hasMessages || content === null || typeof ResizeObserver === "undefined") {
      return undefined;
    }
    const observer = new ResizeObserver((entries) => {
      const nextHeight =
        entries.at(-1)?.contentRect.height ?? content.getBoundingClientRect().height;
      const previousHeight = lastObservedHeightRef.current;
      lastObservedHeightRef.current = nextHeight;
      const el = scrollRef.current;
      if (
        el !== null &&
        previousHeight !== null &&
        nextHeight > previousHeight &&
        pinnedRef.current
      ) {
        scrollToEnd(el);
      } else if (previousHeight !== null && !pinnedRef.current) {
        // Closing a file list can bring the end back into view without a scroll event.
        updateFollowing(endInViewPx);
      }
    });
    observer.observe(content);
    const view = scrollRef.current;
    const viewObserver = new ResizeObserver(() => {
      // Hidden under Settings it measures 0px; it is compared again once it shows.
      if (view === null || view.clientHeight === 0) {
        return;
      }
      const lost = (lastViewHeightRef.current ?? view.clientHeight) - view.clientHeight;
      lastViewHeightRef.current = view.clientHeight;
      if (!pinnedRef.current) {
        updateFollowing(endInViewPx);
      } else if (lost > 0) {
        // A taller message box covers the end, not what was being read above it.
        view.scrollTop += lost;
      }
    });
    if (view !== null) {
      viewObserver.observe(view);
    }
    return () => {
      lastObservedHeightRef.current = null;
      lastViewHeightRef.current = null;
      observer.disconnect();
      viewObserver.disconnect();
    };
  }, [hasMessages, updateFollowing]);

  const jumpToLatest = () => {
    const el = scrollRef.current;
    pinnedRef.current = true;
    setShowJumpToLatest(false);
    if (el !== null) {
      scrollToEnd(el);
    }
  };

  return (
    <div className="@container relative flex min-h-0 min-w-0 flex-1 flex-col">
      <div
        ref={scrollRef}
        data-studio-scroll-viewport="true"
        onScroll={() => updateFollowing(autoScrollThresholdPx)}
        className={cn(
          "flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto pt-6.5 pb-6 short:py-3",
          studioGutterClass,
        )}
      >
        {loadingSnapshot && !snapshotLoaded ? (
          <div className="flex flex-1 items-center justify-center text-detail text-muted-foreground">
            <Loader2Icon aria-hidden="true" className="mr-2 size-4 animate-spin" />
            Loading Studio…
          </div>
        ) : selectedChatId !== null && chatLoading && page === undefined ? (
          <div className="flex flex-1 items-center justify-center text-detail text-muted-foreground">
            <Loader2Icon aria-hidden="true" className="mr-2 size-4 animate-spin" />
            Loading thread…
          </div>
        ) : !showsTimeline ? (
          <StudioEmptyConversation chatId={selectedChatId} coveredBySettings={coveredBySettings} />
        ) : (
          <div ref={contentRef} className="min-w-0">
            <StudioConversationContext value={conversation}>
              <StudioMessageTimeline
                messages={page.messages}
                runs={page.runs}
                approvals={page.approvals}
                activitiesByRun={page.activities}
                handoffReceipts={page.handoffReceipts}
                libraryFiles={page.libraryFiles ?? emptyLibraryFiles}
                filesByRun={page.filesByRun}
                threadMessagesByRun={page.threadMessagesByRun}
                stoppedMessagesByRun={page.stoppedMessagesByRun}
                questions={page.questions}
                sentThreadMessages={page.sentThreadMessages}
                workspaceSends={page.workspaceSends}
                spaceEdits={page.spaceEdits}
                passageSends={page.passageSends}
                brief={page.brief}
                capabilities={capabilities}
                composerTarget={composerTarget}
                busyAction={busyAction}
                onDecideApproval={onDecideApproval}
                onRecoverRun={onRecoverRun}
                onStartNewChatWithFile={onStartNewChatWithFile}
                onPreviewFile={onPreviewFile}
                onOpenFilesPanel={onOpenFilesPanel}
              />
            </StudioConversationContext>
          </div>
        )}
      </div>

      {showsTimeline && selectedChatId !== null ? (
        <StudioPassageBar chatId={selectedChatId} viewport={scrollRef} content={contentRef} />
      ) : null}

      {showJumpToLatest && liveRun !== undefined ? (
        <div className="pointer-events-none absolute right-0 bottom-3 left-0 flex short:bottom-1 justify-center px-4">
          <div
            data-studio-live-pill=""
            className="pointer-events-auto flex max-w-full min-w-0 items-center gap-2 rounded-full border border-border bg-popover py-1 pr-1 pl-3 text-xs shadow-xs"
          >
            <StudioLiveMark status={liveRun.status} />
            <span className={cn("min-w-0 truncate", studioLiveTextClass(liveRun.status))}>
              {liveRunWaitWords ??
                studioLiveHeadline(
                  liveRun.status,
                  liveRunActivities,
                  hasBoard(page?.filesByRun?.[liveRun.runId]) ? liveRun.plan : undefined,
                )}
            </span>
            <span aria-hidden="true" className="shrink-0 text-muted-foreground">
              ·
            </span>
            <StudioElapsedTimer
              sinceMs={studioRunStartMs(liveRun)}
              className="shrink-0 text-xs text-muted-foreground"
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={jumpToLatest}
              className="shrink-0 gap-1 rounded-full"
            >
              <ArrowDownIcon aria-hidden="true" className="size-3.5" />
              Jump to live
            </Button>
          </div>
        </div>
      ) : showJumpToLatest ? (
        <div className="pointer-events-none absolute right-0 bottom-3 left-0 flex short:bottom-1 justify-center">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={jumpToLatest}
            className="pointer-events-auto rounded-full shadow-xs"
          >
            <ArrowDownIcon aria-hidden="true" className="size-3.5" />
            Jump to latest
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Scrolling conversation viewport that owns the per-chat streaming subscription
 * so `text_delta` updates re-render ONLY the message list, leaving `StudioPage`,
 * `PageHeader`, and `StudioComposer` untouched.
 *
 * Preserves scroll anchor whenever the user scrolls up to read earlier messages
 * and reveals a calm "Jump to latest" button until they return to the bottom.
 */
function StudioChatViewport({ coveredBySettings }: { readonly coveredBySettings: boolean }) {
  const selectedChatId = useStudioStore((s) => s.selectedChatId);
  const page = useStudioStore((s) =>
    s.selectedChatId !== null ? s.chatPages[s.selectedChatId] : undefined,
  );
  const chatLoading = useStudioStore((s) =>
    s.selectedChatId !== null ? s.chatLoading[s.selectedChatId] === true : false,
  );
  const loadingSnapshot = useStudioStore((s) => s.loadingSnapshot);
  const snapshotLoaded = useStudioStore((s) => s.snapshotLoaded);
  const busyAction = useStudioStore((s) => s.busyAction);
  const capabilities = useStudioStore((s) => s.capabilities);
  const selectedProvider = useStudioStore((s) => s.selectedProvider);
  const selectedModel = useStudioStore((s) => s.selectedModel);
  const selectedReasoningEffort = useStudioStore((s) => s.selectedReasoningEffort);
  const selectedModelOptions = useStudioStore((s) => s.selectedModelOptions);
  const selectedPermissionMode = useStudioStore((s) => s.selectedPermissionMode);
  const actions = useStudioStore((s) => s.actions);

  const composerTarget = useMemo(
    () =>
      buildRunTarget(
        {
          provider: selectedProvider,
          model: selectedModel,
          reasoningEffort: selectedReasoningEffort,
          extra: selectedModelOptions,
        },
        selectedPermissionMode,
        capabilities,
      ),
    [
      selectedProvider,
      selectedModel,
      selectedReasoningEffort,
      selectedModelOptions,
      selectedPermissionMode,
      capabilities,
    ],
  );

  const handlePreviewFile = useCallback(
    (fileId: string) => {
      void actions.openFilePreview(fileId, null);
    },
    [actions],
  );

  const handleOpenFilesPanel = useCallback(() => {
    if (selectedChatId !== null) {
      actions.openFilesDrawer(selectedChatId);
    }
  }, [actions, selectedChatId]);

  return (
    <StudioChatViewportInner
      key={selectedChatId ?? "__new__"}
      selectedChatId={selectedChatId}
      page={page}
      chatLoading={chatLoading}
      loadingSnapshot={loadingSnapshot}
      snapshotLoaded={snapshotLoaded}
      busyAction={busyAction}
      capabilities={capabilities}
      composerTarget={composerTarget}
      coveredBySettings={coveredBySettings}
      onDecideApproval={actions.decideApproval}
      onRecoverRun={actions.recoverRun}
      onStartNewChatWithFile={actions.startNewChatWithFile}
      onPreviewFile={handlePreviewFile}
      onOpenFilesPanel={handleOpenFilesPanel}
    />
  );
}

/**
 * An empty conversation: first-run setup for a scope that never finished it,
 * else the Studio home. Self-subscribed so the choice reads a boolean.
 */
const StudioEmptyConversation = memo(function StudioEmptyConversation({
  chatId,
  coveredBySettings,
}: {
  readonly chatId: string | null;
  readonly coveredBySettings: boolean;
}) {
  const onboarding = useStudioStore(isStudioOnboardingActive);
  const isSettled = useStudioStore((s) => isStudioThreadSettled(s, chatId));
  if (isSettled) {
    return (
      <p className="m-auto text-detail text-muted-foreground">Nothing was said in this thread.</p>
    );
  }
  return onboarding ? (
    <StudioOnboarding coveredBySettings={coveredBySettings} />
  ) : (
    <StudioFirstRunHome chatId={chatId} />
  );
});

/**
 * Self-subscribed recovery slot for the selected AI, so showing/updating it
 * never couples `StudioPage` to streaming `text_delta` updates. First-run
 * setup carries its own cards, so the slot stays empty while it shows.
 */
const StudioProviderSetupSlot = memo(function StudioProviderSetupSlot() {
  const selectedProvider = useStudioStore((s) => s.selectedProvider);
  const capabilities = useStudioStore((s) => s.capabilities);
  const runnerPhase = useStudioStore((s) => s.runnerPhase);
  const onboarding = useStudioStore(isStudioOnboardingActive);
  const isSettled = useStudioStore((s) => isStudioThreadSettled(s, s.selectedChatId));
  const actions = useStudioStore((s) => s.actions);
  const cap = capabilities.find((entry) => entry.provider === selectedProvider);
  // With no answer yet there is nothing to recover; once others answered, or
  // the helper stopped, a missing AI is unavailable.
  const unanswered =
    capabilities.length === 0 && runnerPhase !== "circuit_open" && runnerPhase !== "stopped";
  if (onboarding || isSettled || cap?.status === "ready" || (cap === undefined && unanswered)) {
    return null;
  }
  return (
    <div className={cn("shrink-0 overflow-hidden pb-3", studioGutterClass)}>
      <StudioProviderSetupCard
        provider={selectedProvider}
        capability={cap}
        onAction={actions.triggerProviderAction}
      />
    </div>
  );
});

/**
 * Main private-chat page for Agentic Studio.
 * Subscribes only to narrow primitive header/error slices so streaming
 * `text_delta` updates stay isolated inside `StudioChatViewport` and never
 * re-render `StudioPage`, `PageHeader`, or `StudioComposer`.
 */
export function StudioPage({
  notices,
  coveredBySettings = false,
}: {
  readonly notices?: ReactNode;
  readonly coveredBySettings?: boolean;
}) {
  const activeView = useStudioStore((s) => s.activeView);
  const selectedChatId = useStudioStore((s) => s.selectedChatId);
  const homeProjectId = useStudioStore((s) =>
    s.activeView === "project" ? s.selectedProjectId : null,
  );
  const title = useStudioStore((s) => {
    if (s.activeView === "files") {
      return "Private files";
    }
    if (s.activeView === "codebases") {
      return "Repos";
    }
    if (s.activeView === "project") {
      return s.projects.find((p) => p.projectId === s.selectedProjectId)?.name ?? "Studio";
    }
    if (s.selectedChatId === null) {
      return "Studio";
    }
    const pageTitle = s.chatPages[s.selectedChatId]?.chat.title;
    if (pageTitle) {
      return pageTitle;
    }
    const summaryTitle = s.chats.find((c) => c.chat.chatId === s.selectedChatId)?.chat.title;
    return summaryTitle || "Studio";
  });
  const activeRunStatus = useStudioStore((s) => activeRunOf(s)?.status ?? null);
  const activeRunWaitWords = useStudioStore((s) => studioRunWaitWords(s, activeRunOf(s)));
  const chatError = useStudioStore((s) =>
    s.selectedChatId !== null ? (s.chatErrors[s.selectedChatId] ?? null) : null,
  );
  const snapshotError = useStudioStore((s) => s.snapshotError);
  const actionError = useStudioStore((s) => s.actionError);
  const notice = useStudioStore((s) => s.notice);
  const runnerPhase = useStudioStore((s) => s.runnerPhase);
  const actions = useStudioStore((s) => s.actions);

  const meta = unusualStatusMeta(activeRunStatus, runnerPhase, activeRunWaitWords);
  const errorText = actionError ?? chatError ?? snapshotError ?? notice;

  useStudioDiffAutoRefresh();
  const paneRowRef = useRef<HTMLDivElement>(null);

  // Expanded for one preview open: closing it, reopening the same file, or opening another goes back to split.
  // The diff viewer stays expanded while its files are switched, so it is keyed by its thread.
  const previewTarget = useStudioStore((s) => s.previewTarget);
  const diffPaneKey = useStudioStore((s) =>
    s.activeView === "chats" && s.diffPane !== null && s.diffPane.chatId === s.selectedChatId
      ? `diff:${s.diffPane.chatId}`
      : null,
  );
  const expandKey: object | string | null = previewTarget ?? diffPaneKey;
  const [expandedTarget, setExpandedTarget] = useState<object | string | null>(null);
  const expanded = expandKey !== null && expandedTarget === expandKey;
  const isSettled = useStudioStore((s) => isStudioThreadSettled(s, s.selectedChatId));
  const hasComposer = activeView !== "files" && activeView !== "codebases" && !isSettled;
  // Closing or replacing the pane forgets its expansion, so the next one opens beside the chat.
  const [lastExpandKey, setLastExpandKey] = useState(expandKey);
  if (lastExpandKey !== expandKey) {
    setLastExpandKey(expandKey);
    if (expandedTarget !== null) {
      setExpandedTarget(null);
    }
  }
  const toggleExpanded = useCallback(() => {
    setExpandedTarget((current) => (current !== null && current === expandKey ? null : expandKey));
  }, [expandKey]);
  const askStudio = useCallback(() => {
    setExpandedTarget(null);
    focusStudioMessageBox();
  }, []);
  useShortcut(expandKey !== null ? studioExpandPreviewShortcut : null, toggleExpanded, {
    when: () => !coveredBySettings && !modalDialogIsOpen(),
  });
  useShortcut(
    studioNewThreadShortcut,
    () => {
      setExpandedTarget(null);
      const state = studioStore.getState();
      // One that is open already keeps its words, its project and its repo.
      if (state.activeView !== "chats" || state.selectedChatId !== null) {
        actions.startNewChat();
      }
      focusStudioMessageBox();
    },
    {
      when: () => {
        const { busyAction, sending } = studioStore.getState();
        return (
          !coveredBySettings &&
          !modalDialogIsOpen() &&
          !busyAction &&
          // The message on its way opens its own thread.
          !sending &&
          !isPageCovered() &&
          !hasUnsavedWords()
        );
      },
    },
  );
  useShortcut(expanded && hasComposer ? studioAskStudioShortcut : null, askStudio, {
    when: () => !coveredBySettings && !modalDialogIsOpen(),
  });
  const focus = useMemo<StudioPreviewFocus>(
    () => ({
      expanded,
      onToggleExpand: toggleExpanded,
      backLabel:
        activeView === "files"
          ? "Back to files"
          : activeView === "codebases"
            ? "Back to repos"
            : homeProjectId !== null
              ? "Back to project"
              : "Back to thread",
      onAskStudio: hasComposer ? askStudio : undefined,
    }),
    [expanded, toggleExpanded, activeView, homeProjectId, hasComposer, askStudio],
  );

  return (
    // `ph-no-capture`: chats, diffs, tool output and files never reach session replay (`lib/analytics.ts`).
    <main className="ph-no-capture flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <PageHeader
        title={title}
        heading={<StudioPageHeading fallbackTitle={title} />}
        meta={meta}
        roomy
        action={
          <div className="-mr-2.5 ml-auto flex shrink-0 items-center gap-0.5">
            <StudioThreadsButton />
            <StudioThreadFilesButton />
            <StudioThreadCheckoutActions />
            <StudioThreadHeaderMenu />
          </div>
        }
      />
      {notices}

      {errorText !== null ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/30 px-4 py-2 text-detail sm:px-6">
          <Notice text={errorText} />
          <div className="flex items-center gap-2">
            {snapshotError !== null ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  void actions.loadSnapshot();
                }}
              >
                Retry
              </Button>
            ) : chatError !== null && selectedChatId !== null ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  void actions.loadChatPage(selectedChatId);
                }}
              >
                Retry
              </Button>
            ) : null}
            {actionError !== null ? (
              <Button type="button" variant="ghost" size="sm" onClick={actions.dismissError}>
                Dismiss
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      <div ref={paneRowRef} className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
        {/* Folded away, never unmounted, while a preview is expanded: runs keep streaming in. */}
        <div
          inert={expanded}
          data-studio-main-column={expanded ? "folded" : "open"}
          className="flex min-h-0 min-w-0 flex-1 overflow-hidden"
        >
          {activeView === "files" ? (
            <StudioFilesView />
          ) : activeView === "codebases" ? (
            <StudioCodebasesView />
          ) : homeProjectId !== null ? (
            <StudioProjectHome projectId={homeProjectId} />
          ) : (
            <div className="@container flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
              <StudioChatViewport coveredBySettings={coveredBySettings} />

              {/*
                In a low window what stands under the conversation leaves it a share of the height
                and scrolls by itself, from its end (`flex-col-reverse`): Send and Stop show first.
              */}
              <div className="contents short:flex short:max-h-3/5 short:shrink-0 short:flex-col-reverse short:overflow-y-auto short:[scrollbar-width:thin]">
                <div className="contents short:block short:shrink-0">
                  <StudioProviderSetupSlot />

                  <StudioChangesSummaryBar />

                  <StudioMessageBox />
                </div>
              </div>
            </div>
          )}
        </div>

        <StudioPreviewPane focus={focus} />
        <StudioWorkPane focus={focus} pageRef={paneRowRef} />
        <StudioPrPanel />
        <StudioThreadFilesPane />
      </div>

      <StudioQuestionWatch isCovered={coveredBySettings} />
      <StudioHandoffDialog />
    </main>
  );
}
