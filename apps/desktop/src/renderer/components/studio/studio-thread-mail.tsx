import type { StudioRun, StudioThreadMessage, StudioThreadMessageKind } from "@zeke/shared";
import { isTerminalRunStatus, isThreadMessageFromPerson } from "@zeke/shared/studioState";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import {
  MarkdownContent,
  type MarkdownLocalLinkResolution,
} from "../file-preview/markdown-content.tsx";
import { studioCardClass } from "./studio-card.tsx";
import { StudioOtherThread } from "./studio-other-thread.tsx";
import { StudioAskedFor } from "./studio-sent-mail.tsx";
import { studioColumnClass } from "./studio-chat-layout.ts";
import { StudioThreadReport } from "./studio-thread-report.tsx";

/**
 * What a run read from other threads, above the reply. Never drawn like the
 * person's own messages: another agent wrote it, and it says so.
 */

const kindLabels: Readonly<Record<StudioThreadMessageKind, string>> = {
  brief: "Brief",
  report: "Report",
  message: "Message",
  question: "Question",
  answer: "Answer",
};

/** A run that was to read messages and never did, and left nothing worth a place in the thread. */
export const isSpentStudioWake = (
  run: StudioRun,
  messages: ReadonlyArray<StudioThreadMessage> | undefined,
  stoppedCount: number,
): boolean =>
  stoppedCount === 0 &&
  run.origin === "delegation" &&
  isTerminalRunStatus(run.status) &&
  run.status !== "completed" &&
  run.assistantMessageId === null &&
  (messages ?? []).length === 0;

export function StudioThreadMail({
  run,
  messages,
  answersShown,
  isAnswerWaiting,
  brief,
  isFirst,
  stoppedCount,
  isAfterLimit = false,
  onOpenLink,
  resolveLocalLink,
}: {
  readonly run: StudioRun;
  readonly messages: ReadonlyArray<StudioThreadMessage> | undefined;
  /** The person's answers that already show where they were asked for. */
  readonly answersShown: ReadonlySet<string>;
  /** The person answered this thread, and no run has read it yet. */
  readonly isAnswerWaiting: boolean;
  /** The thread's task, which shows above everything and not among these. */
  readonly brief: StudioThreadMessage | undefined;
  /** The thread's first run, which waits for its task alone. */
  readonly isFirst: boolean;
  /** How many went undelivered when the person stopped the run, said below it. */
  readonly stoppedCount: number;
  /** The run goes on with work a usage limit cut off, so it needs no message. */
  readonly isAfterLimit?: boolean;
  readonly onOpenLink: (url: string) => void;
  readonly resolveLocalLink: (filePath: string) => MarkdownLocalLinkResolution | null;
}) {
  if (messages === undefined || messages.length === 0) {
    if (isAfterLimit) {
      return run.startedAt === null ? null : (
        <p className="text-detail text-muted-foreground">Went on after the usage limit.</p>
      );
    }
    const isStarting = isFirst && brief !== undefined && !isTerminalRunStatus(run.status);
    return run.origin === "delegation" && stoppedCount === 0 && !isStarting ? (
      <p className="text-detail text-muted-foreground">
        {isTerminalRunStatus(run.status)
          ? "Messages from other threads were not delivered."
          : isAnswerWaiting
            ? "Your answer is on its way."
            : "Messages from other threads are waiting."}
      </p>
    ) : null;
  }
  const others = messages.filter(
    ({ id, kind, state }) =>
      !answersShown.has(id) &&
      id !== brief?.id &&
      // A cancelled report was held back on purpose: its thread was stopped along with this one.
      !(kind === "report" && state === "cancelled"),
  );
  if (others.length === 0) {
    return null;
  }
  return (
    <ul aria-label="Messages from other threads" className="flex min-w-0 flex-col gap-2">
      {others.map((message) => {
        const isFromPerson = isThreadMessageFromPerson(message);
        if (message.kind === "report" && !isFromPerson) {
          return (
            <StudioThreadReport
              key={message.id}
              report={message}
              onOpenLink={onOpenLink}
              resolveLocalLink={resolveLocalLink}
            />
          );
        }
        return (
          <li
            key={message.id}
            className={cn(
              studioCardClass,
              "flex flex-col gap-1.5 px-4 py-3 text-reading text-foreground",
            )}
          >
            <p className="text-detail wrap-anywhere text-muted-foreground">
              <span className="font-medium text-foreground">
                {isFromPerson ? (
                  "You"
                ) : (
                  <>
                    From thread “
                    <StudioOtherThread
                      chatId={message.fromChatId}
                      label={message.fromLabel}
                      isWhole
                    />
                    ”
                  </>
                )}
              </span>
              {` · ${kindLabels[message.kind]}${isFromPerson ? "" : " by another agent"}`}
            </p>
            <div className="max-h-80 overflow-y-auto">
              <MarkdownContent
                text={message.body}
                onOpenLink={onOpenLink}
                resolveLocalLink={resolveLocalLink}
                className="gap-2 text-reading"
              />
            </div>
            <StudioAskedFor message={message} />
          </li>
        );
      })}
    </ul>
  );
}

/** Under a run the person stopped: what was cancelled along with it. */
export function StudioStoppedMail({ count }: { readonly count: number }) {
  return count === 0 ? null : (
    <p className="text-detail text-muted-foreground">
      {count === 1 ? "1 message was not delivered." : `${count} messages were not delivered.`}
    </p>
  );
}

/** Messages the thread does not read until the person is there. */
export function StudioHeldMailNotice({
  count,
  onContinue,
}: {
  readonly count: number;
  readonly onContinue: () => void;
}) {
  return (
    <section
      aria-label="Messages waiting for you"
      className={cn(
        studioColumnClass,
        studioCardClass,
        "mb-2 flex items-center justify-between gap-3 px-4 py-2",
      )}
    >
      <p className="min-w-0 text-detail text-foreground">
        {count === 1
          ? "1 message from another thread is waiting for you."
          : `${count} messages from other threads are waiting for you.`}{" "}
        <span className="text-muted-foreground">
          Send a message or continue to deliver {count === 1 ? "it" : "them"}.
        </span>
      </p>
      <Button type="button" variant="outline" size="sm" onClick={onContinue}>
        Continue
      </Button>
    </section>
  );
}
