import type { StudioActivityItem, StudioProvider } from "@zeke/shared";
import { isStudioThreadStateOpen } from "@zeke/shared/studioThreadProgress";
import { CheckIcon } from "lucide-react";
import { memo, type ReactNode, useEffect, useMemo, useRef } from "react";
import { studioMinuteWords, studioTimeMs } from "../../lib/studioActivityBursts.ts";
import { studioProviderLabels } from "../../lib/studioModels.ts";
import { studioTargetLabel } from "../../lib/studioModelSwitch.ts";
import { studioNeedsAnything, studioThreadTitle } from "../../lib/studioProjects.ts";
import { readStudioChangesSince } from "../../lib/studioReportedChanges.ts";
import {
  studioStartedRows,
  studioThreadPlaceWords,
  studioThreadsStartedBy,
  useMissingStudioThread,
} from "../../lib/studioStartedThreads.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { moveStudioThread } from "../../lib/studioThreadMove.ts";
import { holdStudioThreadOpen, openStudioThread } from "../../lib/studioThreadOpen.ts";
import { canStopStudioThread, studioStopThreadLabel } from "../../lib/studioThreadStop.ts";
import {
  isStudioThreadDone,
  studioThreadForestOf,
  studioThreadLine,
  type StudioThreadNode,
} from "../../lib/studioThreadTree.ts";
import { useNow } from "../../lib/useNow.ts";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import {
  studioCardDetailClass,
  studioCardTitleClass,
  studioStrongCardClass,
} from "./studio-card.tsx";
import { StudioStopButton } from "./studio-stop-button.tsx";
import { StudioNeedsYouMark } from "./studio-sidebar-parts.tsx";
import { studioLineToneClass, StudioWorkingRing } from "./studio-thread-row.tsx";

/**
 * The threads one turn started, as one card with a row for each. What a row
 * says comes from the same trees as the sidebar and the Threads pane
 * (`studioThreadTree.ts`), so they never disagree.
 */

/** ", 2 min" after "Working". It ticks by itself, so its row does not. */
function WorkingFor({ chatId }: { readonly chatId: string }) {
  const startedAt = useStudioStore((s) => {
    const run = s.activeRuns.find((item) => item.chatId === chatId);
    return run === undefined ? null : (run.startedAt ?? run.createdAt);
  });
  const now = useNow(10_000);
  const sinceMs = studioTimeMs(startedAt);
  const ms = sinceMs === null ? 0 : now - sinceMs;
  return ms < 60_000 ? null : <span data-studio-worked="">, {studioMinuteWords(ms)}</span>;
}

/** What the thread is at, needs or waits for; how long it worked once it is done. */
function RowState({ node }: { readonly node: StudioThreadNode }) {
  const { summary } = node;
  const line = studioThreadLine(node, "inside");
  if (line === null) {
    // The sidebar leaves a main thread's row quiet; here nothing else would say it.
    if (node.state === "stopped") return "Stopped";
    if (!isStudioThreadDone(node)) return null;
    return (
      <span className="tabular-nums">
        {summary.workedMs === undefined ? "Done" : `Done in ${studioMinuteWords(summary.workedMs)}`}
      </span>
    );
  }
  const isAtWork = line.tone === "working" && line.isOwn;
  return (
    <span title={line.title ?? undefined} className="tabular-nums">
      <span className={studioLineToneClass[line.tone]}>
        {line.words}
        {isAtWork ? <WorkingFor chatId={summary.chat.chatId} /> : null}
      </span>
      {line.more === null ? null : (
        <>
          {" · "}
          <span className={studioLineToneClass[line.more.tone]}>{line.more.words}</span>
        </>
      )}
    </span>
  );
}

const buttonTextClass = "text-detail";

/**
 * One line of the card. A narrow card has what can be done in a line of its
 * own under the words, in every row, whatever that row has to say.
 */
function RowFrame({
  mark,
  title,
  detail,
  state,
  buttons,
}: {
  readonly mark?: ReactNode;
  readonly title: ReactNode;
  readonly detail?: ReactNode;
  readonly state: ReactNode;
  readonly buttons?: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-2 py-3.5 @md/started:flex-row @md/started:items-center @md/started:gap-3">
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <span aria-hidden="true" className="flex w-4 shrink-0 items-center justify-center">
          {mark}
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className={cn("truncate", studioCardTitleClass)}>{title}</span>
          {detail === undefined ? null : (
            <span className={cn("truncate", studioCardDetailClass)}>{detail}</span>
          )}
        </div>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-2 pl-7 @md/started:flex-nowrap @md/started:pl-0">
        <span className="min-w-0 flex-auto text-detail text-muted-foreground @md/started:mr-1">
          {state}
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-2">{buttons}</span>
      </div>
    </div>
  );
}

/** Where the keyboard goes from a button that is gone: Tab goes on to the row's Open. */
const rowOf = (button: HTMLElement) => button.closest<HTMLElement>("[data-studio-started-thread]");

/** A thread in the list: live, with the way to stop it and to open it. */
const LiveRow = memo(function LiveRow({
  node,
  ownProvider,
}: {
  readonly node: StudioThreadNode;
  /** The agent of the turn that started it. Only another one is named. */
  readonly ownProvider: StudioProvider;
}) {
  const { summary } = node;
  const { chat } = summary;
  const { lastTarget } = chat;
  const model = useStudioStore((s) =>
    lastTarget === null ? null : studioTargetLabel(lastTarget, s.capabilities),
  );
  const place = useStudioStore((s) => studioThreadPlaceWords(chat, s.codebases));
  const busyAction = useStudioStore((s) => s.busyAction);
  const title = studioThreadTitle(chat);
  // Its report counts what it changed, and may come only once this thread's own turn is over.
  const isOver =
    node.state !== "none" && !isStudioThreadStateOpen(node.state) && node.inside.open === 0;
  const wasOver = useRef(isOver);
  useEffect(() => {
    if (isOver && !wasOver.current) readStudioChangesSince(chat, Date.now());
    wasOver.current = isOver;
  }, [isOver, chat]);
  const agent =
    lastTarget === null || model === null
      ? null
      : lastTarget.provider === ownProvider
        ? model
        : `${studioProviderLabels[lastTarget.provider]}, ${model}`;
  /** The thread of this card, for one that is on its own. */
  const cardChatId = chat.parentChatId === null ? summary.startedInChatId : undefined;
  // Nothing goes under a settled thread.
  const mayMoveHere = useStudioStore(
    (s) => cardChatId !== undefined && studioThreadForestOf(s).byId.has(cardChatId),
  );
  const detail = [agent, cardChatId === undefined ? null : "On its own", place]
    .filter((part) => part !== null)
    .join(" · ");
  return (
    <RowFrame
      mark={
        studioNeedsAnything(node.needs) ? (
          <StudioNeedsYouMark needs={node.needs} />
        ) : node.isWorking ? (
          <StudioWorkingRing />
        ) : isStudioThreadDone(node) ? (
          <CheckIcon className="size-[15px] text-working" />
        ) : null
      }
      title={<span title={title}>{title}</span>}
      detail={detail === "" ? undefined : <span title={detail}>{detail}</span>}
      state={<RowState node={node} />}
      buttons={
        <>
          {cardChatId !== undefined ? (
            mayMoveHere && (
              <Button
                type="button"
                variant="ghost"
                disabled={busyAction}
                aria-label={`Move ${title} under this thread`}
                onClick={(event) => {
                  rowOf(event.currentTarget)?.focus();
                  void moveStudioThread(chat.chatId, cardChatId);
                }}
                className={cn(buttonTextClass, "px-2 text-muted-foreground")}
              >
                Move under this thread
              </Button>
            )
          ) : canStopStudioThread(node) ? (
            <StudioStopButton
              chatId={chat.chatId}
              next={rowOf}
              aria-label={studioStopThreadLabel(node)}
              className={cn(buttonTextClass, "px-2 text-muted-foreground")}
            >
              Stop
            </StudioStopButton>
          ) : null}
          <Button
            type="button"
            variant="outline"
            aria-label={`Open ${title}`}
            data-studio-leads-to={chat.chatId}
            onClick={() => openStudioThread(chat.chatId)}
            className={buttonTextClass}
          >
            Open
          </Button>
        </>
      }
    />
  );
});

/** One that was settled or deleted. */
function MissingRow({
  chatId,
  startedAs,
}: {
  readonly chatId: string;
  /** Its title when it was started. */
  readonly startedAs: string | null;
}) {
  const found = useMissingStudioThread(chatId);
  const actions = useStudioStore((s) => s.actions);
  const busyAction = useStudioStore((s) => s.busyAction);
  const title =
    found.kind === "settled"
      ? found.title
      : startedAs === null || startedAs === ""
        ? "A thread"
        : startedAs;
  return (
    <RowFrame
      title={
        <span title={title} className="font-medium text-muted-foreground">
          {title}
        </span>
      }
      state={found.kind === "settled" ? "Settled" : found.kind === "deleted" ? "Deleted" : null}
      buttons={
        found.kind === "settled" ? (
          <Button
            type="button"
            variant="outline"
            disabled={busyAction}
            aria-label={`Reopen ${title}`}
            onClick={() => {
              holdStudioThreadOpen();
              void actions.reopenChat(chatId);
            }}
            className={buttonTextClass}
          >
            Reopen
          </Button>
        ) : undefined
      }
    />
  );
}

function StartedRow({
  chatId,
  startedAs,
  ownProvider,
}: {
  readonly chatId: string;
  readonly startedAs: string | null;
  readonly ownProvider: StudioProvider;
}) {
  const node = useStudioStore((s) => studioThreadForestOf(s).byId.get(chatId));
  return (
    <li
      data-studio-started-thread={chatId}
      tabIndex={-1}
      className="flex min-w-0 border-t border-border first:border-t-0 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring"
    >
      {node === undefined ? (
        <MissingRow chatId={chatId} startedAs={startedAs} />
      ) : (
        <LiveRow node={node} ownProvider={ownProvider} />
      )}
    </li>
  );
}

const noThreads: ReadonlyArray<string> = [];

/**
 * The card in the place of the steps that started the threads. Text that
 * streams in changes none of its props, and each row reads its own thread.
 */
export const StudioStartedThreads = memo(function StudioStartedThreads({
  chatId: startedIn,
  runId,
  ownProvider,
  items,
}: {
  readonly chatId: string;
  readonly runId: string;
  readonly ownProvider: StudioProvider;
  /** The run's steps. */
  readonly items: ReadonlyArray<StudioActivityItem>;
}) {
  const listed = useStudioStore((s) => studioThreadsStartedBy(s.chats, runId));
  const settled =
    useStudioStore((s) => s.chatPages[startedIn]?.settledThreadsByRun?.[runId]) ?? noThreads;
  const rows = useMemo(() => studioStartedRows(items, settled, listed), [items, settled, listed]);
  return rows.length === 0 ? null : (
    <ul
      aria-label="Threads started here"
      data-studio-started-threads=""
      className={cn(studioStrongCardClass, "@container/started flex flex-col px-4.5")}
    >
      {rows.map(({ chatId, title }) => (
        <StartedRow key={chatId} chatId={chatId} startedAs={title} ownProvider={ownProvider} />
      ))}
    </ul>
  );
});
