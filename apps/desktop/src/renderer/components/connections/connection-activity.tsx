import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { type RefObject, useCallback, useEffect, useId, useRef, useState } from "react";
import type {
  ActivityCursor,
  ConnectionActivityEnd,
  ConnectionActivityPage,
  ConnectionActivityView,
  ConnectionSummary,
} from "../../../connectionsIpc.ts";
import {
  activityLine,
  agentWords,
  daysOf,
  outcomeWords,
  resultWords,
  timeWords,
} from "../../lib/connectionActivityWords.ts";
import { answerOf, noAnswer } from "../../lib/connectionAnswers.ts";
import { groupTitles } from "../../lib/connectionWords.ts";
import type { ConnectionsScope } from "../../lib/useConnections.ts";
import { useMounted } from "../../lib/useMounted.ts";
import { cn } from "../../lib/utils.ts";
import { ConfirmDialog, type Confirmation } from "../confirm-dialog.tsx";
import { Notice } from "../notice.tsx";
import { Button } from "../ui/button.tsx";
import { ConnectionGroup, RowsCard, RowWords } from "./connection-parts.tsx";
import { LoadingRows } from "./loading-rows.tsx";

interface Shown extends ConnectionActivityPage {
  /** When the first page was read, which "Today" goes by. */
  readonly readAt: number;
}

interface Trouble {
  readonly message: string;
  /** Reading the newest lines failed, not the older ones. */
  readonly isOfNewest: boolean;
}

/** Where the focus goes once what the person pressed may be gone. */
type Landing =
  | { readonly on: "retry" }
  /** `isOnlyIfLost`: the person did nothing, so it moves only if what had it is gone. */
  | { readonly on: "line"; readonly id: string | null; readonly isOnlyIfLost?: boolean };

const withEnds = (
  entries: ReadonlyArray<ConnectionActivityView>,
  ends: ReadonlyMap<string, ConnectionActivityEnd>,
) =>
  entries.map((entry) => {
    const end = entry.outcome === "under_way" ? ends.get(entry.activityId) : undefined;
    return end === undefined ? entry : { ...entry, outcome: end.outcome, failure: end.failure };
  });

/** Where the newest page ends among the lines shown, or -1: then those can't follow it. */
const endIn = (shown: Shown, { entries, next }: ConnectionActivityPage): number => {
  const lastId = next === null ? undefined : entries.at(-1)?.activityId;
  return shown.entries.findIndex(({ activityId }) => activityId === lastId);
};

/** The newest page as it is now, with the older lines that were shown already, if it reaches them. */
const withNewest = (shown: Shown, page: ConnectionActivityPage): Shown => {
  const { entries, next } = page;
  const reached = endIn(shown, page);
  return reached === -1
    ? { entries, next, readAt: Date.now() }
    : {
        entries: [...entries, ...shown.entries.slice(reached + 1)],
        next: shown.next,
        readAt: Date.now(),
      };
};

/** What agents did with one app in this workspace (board 8), a page at a time. */
export function ConnectionActivity({
  summary: { connectionId, name, appId },
  scope: { accountId, workspaceId },
  title,
  onOpenThread,
  onGone,
}: {
  summary: ConnectionSummary;
  scope: ConnectionsScope;
  /** The page's title, for the focus when what had it goes. */
  title: RefObject<HTMLHeadingElement | null>;
  onOpenThread: (chatId: string) => void;
  onGone: () => void;
}) {
  const [shown, setShown] = useState<Shown | undefined>(undefined);
  const [error, setError] = useState<Trouble | null>(null);
  const [isReading, setReading] = useState(false);
  const [isClearing, setClearing] = useState(false);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const retry = useRef<HTMLButtonElement>(null);
  const [landing, setLanding] = useState<Landing | null>(null);
  /** Only the last read counts, and none that began before the activity was cleared. */
  const latest = useRef(0);
  /** Main may tell of an end before it answers with the page that still has the call under way. */
  const ends = useRef(new Map<string, ConnectionActivityEnd>());
  /** Calls that ended and aren't shown, for which the newest lines are read again. */
  const [unseen, setUnseen] = useState<ReadonlyArray<string>>([]);
  const isCatchingUp = useRef(false);
  const mounted = useMounted();
  const hasCleared = useRef(false);

  const ask = useCallback(
    (before: ActivityCursor | null) =>
      answerOf(
        window.zeke.readConnectionActivity(accountId, workspaceId, connectionId, before),
        noAnswer.notLoaded,
      ),
    [accountId, workspaceId, connectionId],
  );
  const take = useCallback(
    (
      answer: Awaited<ReturnType<typeof ask>>,
      before: ActivityCursor | null,
      turn: number,
      isPressed: boolean,
    ) => {
      if (!mounted.current || latest.current !== turn) {
        return;
      }
      setReading(false);
      if (answer.status === "done") {
        const { next } = answer.value;
        const entries = withEnds(answer.value.entries, ends.current);
        setError(null);
        if (isPressed) {
          setLanding({ on: "line", id: entries[0]?.activityId ?? null });
        }
        setShown((current) =>
          before === null || current === undefined
            ? { entries, next, readAt: Date.now() }
            : { ...current, entries: [...current.entries, ...entries], next },
        );
      } else if ("message" in answer) {
        setError({ message: answer.message, isOfNewest: false });
        if (isPressed) {
          setLanding({ on: "retry" });
        }
      } else {
        onGone();
      }
    },
    [mounted, onGone],
  );
  const read = async (before: ActivityCursor | null, isPressed: boolean) => {
    const turn = ++latest.current;
    setReading(true);
    take(await ask(before), before, turn, isPressed);
  };
  // `take` follows the page's own callbacks, which are new at each render: it must not read again.
  const latestTake = useRef(take);
  const latestGone = useRef(onGone);
  useEffect(() => {
    latestTake.current = take;
    latestGone.current = onGone;
  }, [take, onGone]);
  useEffect(
    () =>
      window.zeke.onConnectionsNotice((notice) => {
        if (
          notice.kind !== "activity_ended" ||
          notice.accountId !== accountId ||
          notice.workspaceId !== workspaceId ||
          notice.end.connectionId !== connectionId
        ) {
          return;
        }
        ends.current.set(notice.end.activityId, notice.end);
        setUnseen((ids) => [...ids, notice.end.activityId]);
        setShown(
          (current) => current && { ...current, entries: withEnds(current.entries, ends.current) },
        );
      }),
    [accountId, workspaceId, connectionId],
  );
  useEffect(() => {
    const turn = ++latest.current;
    void ask(null).then((answer) => latestTake.current(answer, null, turn, false));
  }, [ask]);
  useEffect(() => {
    const isShown = (id: string) => shown?.entries.some(({ activityId }) => activityId === id);
    // One at a time, or a burst of calls would ask for each. And while older lines are on their
    // way or all are being cleared, the answer might not fit what shows by then.
    if (
      shown === undefined ||
      unseen.every(isShown) ||
      isReading ||
      isClearing ||
      isCatchingUp.current
    ) {
      return;
    }
    isCatchingUp.current = true;
    const turn = latest.current;
    void ask(null).then((answer) => {
      isCatchingUp.current = false;
      if (!mounted.current) {
        return;
      }
      if (latest.current === turn) {
        if ("message" in answer) {
          // The next call that ends has it tried again, or the person does.
          setError({ message: answer.message, isOfNewest: true });
          return;
        }
        if (answer.status !== "done") {
          latestGone.current();
          return;
        }
        // Also those that aren't in the answer, as they were cleared meanwhile.
        setUnseen((ids) => ids.filter((id) => !unseen.includes(id)));
        const page = { ...answer.value, entries: withEnds(answer.value.entries, ends.current) };
        const isReplaced = endIn(shown, page) === -1;
        setShown((current) => current && withNewest(current, page));
        setError((current) => (current?.isOfNewest === false && !isReplaced ? current : null));
        if (root.current?.contains(document.activeElement)) {
          setLanding({ on: "line", id: page.entries[0]?.activityId ?? null, isOnlyIfLost: true });
        }
      } else {
        setUnseen((ids) => [...ids]);
      }
    });
  }, [shown, unseen, isReading, isClearing, ask, mounted]);
  // Once cleared, the button that would get the focus back is gone.
  useEffect(() => {
    if (confirmation === null && hasCleared.current) {
      hasCleared.current = false;
      title.current?.focus();
    }
  }, [confirmation, title]);
  useEffect(() => {
    if (landing?.on === "retry") {
      retry.current?.focus();
    } else if (
      landing?.on === "line" &&
      !(landing.isOnlyIfLost === true && root.current?.contains(document.activeElement))
    ) {
      const lines = [...(root.current?.querySelectorAll<HTMLElement>("[data-activity]") ?? [])];
      const line = lines.find((one) => one.dataset.activity === landing.id) ?? lines.at(-1);
      (line ?? title.current)?.focus({ preventScroll: true });
    }
  }, [landing, title]);

  const clear = async (): Promise<string | null> => {
    setClearing(true);
    const answer = await answerOf(
      window.zeke.clearConnectionActivity(accountId, workspaceId, connectionId),
      noAnswer.notCleared,
    );
    if (!mounted.current) {
      return null;
    }
    setClearing(false);
    if ("message" in answer) {
      return answer.message;
    }
    if (answer.status === "done") {
      hasCleared.current = true;
      // What ended until now is gone, or in the page that is read next.
      setUnseen([]);
      // Main keeps the calls under way, and some may have ended since they were read.
      setShown((current) => ({
        entries: current?.entries.filter(({ outcome }) => outcome === "under_way") ?? [],
        next: null,
        readAt: Date.now(),
      }));
      void read(null, false);
    } else {
      onGone();
    }
    return null;
  };

  const next = shown?.next ?? null;
  const days = shown === undefined ? [] : daysOf(shown.entries, shown.readAt);
  return (
    <div ref={root} className="flex flex-col gap-7">
      {shown === undefined ? <LoadingRows isGoing={error === null} /> : null}
      {days.map((day) => (
        <ConnectionGroup key={day.title} title={day.title}>
          <RowsCard>
            <ul className="flex flex-col divide-y">
              {day.entries.map((entry) => (
                <ActivityRow
                  key={entry.activityId}
                  entry={entry}
                  app={name}
                  isListed={appId !== null}
                  onOpenThread={onOpenThread}
                />
              ))}
            </ul>
          </RowsCard>
        </ConnectionGroup>
      ))}
      {shown !== undefined && days.length === 0 ? (
        <p className="text-muted-foreground">
          Nothing yet. What agents do in {name} from this workspace shows here.
        </p>
      ) : null}
      {error === null ? null : (
        <div className="flex flex-col items-start gap-3">
          <Notice text={error.message} />
          <Button
            ref={retry}
            variant="outline"
            disabled={isReading}
            onClick={() =>
              error.isOfNewest ? setUnseen((ids) => [...ids]) : void read(next, true)
            }
          >
            Try again
          </Button>
        </div>
      )}
      {next === null || error !== null ? null : (
        <Button
          variant="link"
          size="inline"
          className="self-start"
          disabled={isReading}
          onClick={() => void read(next, true)}
        >
          Show older
        </Button>
      )}
      {shown === undefined ? null : (
        <div className="flex min-h-7 items-center justify-between gap-4">
          <p className="text-detail text-muted-foreground">
            Kept on this computer for 30 days. Only you can see it.
          </p>
          {days.length === 0 ? null : (
            <Button
              variant="ghost"
              size="sm"
              className="text-muted-foreground"
              onClick={() =>
                setConfirmation({
                  title: `Clear ${name}’s activity?`,
                  description: `Zeke forgets what agents did in ${name} from this workspace. Nothing changes in ${name}.`,
                  confirmLabel: "Clear activity",
                  onConfirm: clear,
                })
              }
            >
              Clear activity
            </Button>
          )}
        </div>
      )}
      <ConfirmDialog confirmation={confirmation} onClose={() => setConfirmation(null)} />
    </div>
  );
}

function ActivityRow({
  entry,
  app,
  isListed,
  onOpenThread,
}: {
  entry: ConnectionActivityView;
  app: string;
  isListed: boolean;
  onOpenThread: (chatId: string) => void;
}) {
  const [isOpen, setOpen] = useState(false);
  const moreId = useId();
  const { activityId, outcome, thread } = entry;
  const line = activityLine(entry, app);
  const agent = agentWords(entry);
  const Chevron = isOpen ? ChevronDownIcon : ChevronRightIcon;
  const facts = [
    ["Result", resultWords(entry, app)],
    ...(line === agent ? [] : [["Agent", agent]]),
    ["Tool", entry.toolName],
    // Zeke has not sorted the tools of an app that isn't listed.
    ...(isListed ? [["Kind", groupTitles[entry.group]]] : []),
  ] as const;
  return (
    <li className="flex flex-col">
      <button
        type="button"
        data-activity={activityId}
        aria-expanded={isOpen}
        aria-controls={isOpen ? moreId : undefined}
        onClick={() => setOpen(!isOpen)}
        className="my-3.5 flex items-center gap-3 rounded-sm text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        <time
          dateTime={entry.startedAt}
          className="w-11 shrink-0 text-detail text-muted-foreground tabular-nums"
        >
          {timeWords(entry.startedAt)}
        </time>
        <RowWords title={entry.title} detail={line} />
        <span
          className={cn(
            "shrink-0 text-detail",
            outcome === "failed" ? "text-destructive" : "text-muted-foreground",
          )}
        >
          {outcomeWords[outcome]}
        </span>
        <Chevron aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
      </button>
      {isOpen ? (
        <div id={moreId} className="flex flex-col items-start gap-3 pb-4 pl-14">
          <dl className="flex w-full flex-col gap-1.5 rounded-md bg-card-fill px-3.5 py-3 text-detail leading-5">
            {facts.map(([label, value]) => (
              <div key={label} className="flex">
                <dt className="w-26 shrink-0 text-muted-foreground">{label}</dt>
                <dd className="min-w-0 wrap-anywhere">{value}</dd>
              </div>
            ))}
          </dl>
          {thread === null ? null : (
            <Button
              variant="ghost"
              size="sm"
              className="-ml-2.5 text-muted-foreground"
              onClick={() => onOpenThread(thread.chatId)}
            >
              Show the thread
            </Button>
          )}
        </div>
      ) : null}
    </li>
  );
}
