import type {
  StudioApproval,
  StudioApprovalDecision,
  StudioProvider,
  StudioRun,
} from "@zeke/shared";
import { isTerminalRunStatus } from "@zeke/shared/studioState";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  LockIcon,
  type LucideIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import { type ReactNode, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  connectionApprovalOf,
  type ConnectionApprovalDetails,
  connectionLetGo,
  type ConnectionQuestionEnd,
  connectionQuestionEndOf,
} from "../../../connectionApproval.ts";
import type { StudioThreadConnectionActivity, ThreadConnection } from "../../../studioIpc.ts";
import { formatTime } from "../../lib/messageGroups.ts";
import { usePressInPlace } from "../../lib/pressInPlace.ts";
import { type ShownField, shownFieldsOf, withHiddenShown } from "../../lib/shownText.ts";
import {
  isAppUsable,
  namesInWords,
  type StudioApps,
  StudioAppsContext,
  summaryIn,
} from "../../lib/studioApps.ts";
import { studioProviderLabels } from "../../lib/studioModels.ts";
import { isFocusNowhere } from "../../lib/studioQuestionFocus.ts";
import { isStudioThreadSettled } from "../../lib/studioSettled.ts";
import { studioStore, useStudioStore } from "../../lib/studioStore.ts";
import { focusStudioMessageBox } from "../../lib/studioThreadStart.ts";
import { cn } from "../../lib/utils.ts";
import { ConnectionMark } from "../connections/connection-mark.tsx";
import { Button } from "../ui/button.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible.tsx";
import { StudioApprovalCard } from "./studio-approval-card.tsx";
import {
  studioCardClass,
  studioCardDetailClass,
  studioCardTitleClass,
  studioStrongCardClass,
} from "./studio-card.tsx";

type Decide = (
  runId: string,
  approvalId: string,
  decision: StudioApprovalDecision,
) => Promise<boolean>;

interface AppQuestion {
  readonly approval: StudioApproval;
  readonly asked: ConnectionApprovalDetails;
}

/** An app's question, with what hides in the app's name made visible wherever it shows. */
const askedIn = ({ technicalDetails }: StudioApproval): ConnectionApprovalDetails | null => {
  const asked = connectionApprovalOf(technicalDetails);
  return asked === null
    ? null
    : {
        ...asked,
        connection: { ...asked.connection, name: withHiddenShown(asked.connection.name) },
      };
};

const maxFieldsAtOnce = 5;
const fieldsShownOfMore = 3;
const linesShownOfMore = 5;
const noActivity: ReadonlyArray<StudioThreadConnectionActivity> = [];

/**
 * What a run asks the person, with what it asked and did in their connected apps: open questions,
 * the ones that are over, and what happened without one. Without connections it is only the cards
 * of the agent's own questions.
 */
export function StudioAppApprovals({
  run,
  approvals,
  onDecide,
}: {
  readonly run: StudioRun | undefined;
  readonly approvals: ReadonlyArray<StudioApproval>;
  readonly onDecide: Decide;
}) {
  const apps = useContext(StudioAppsContext);
  return apps === null || run === undefined ? (
    approvals.map((approval) => (
      <StudioApprovalCard key={approval.approvalId} approval={approval} onDecide={onDecide} />
    ))
  ) : (
    <AppWork apps={apps} run={run} approvals={approvals} onDecide={onDecide} />
  );
}

function AppWork({
  apps,
  run,
  approvals,
  onDecide,
}: {
  readonly apps: StudioApps;
  readonly run: StudioRun;
  readonly approvals: ReadonlyArray<StudioApproval>;
  readonly onDecide: Decide;
}) {
  const isSettled = useStudioStore((s) => isStudioThreadSettled(s, run.chatId));
  const isNewest = useStudioStore((s) => s.chatPages[run.chatId]?.runs.at(-1)?.runId === run.runId);
  const mayUseApps = useStudioStore((s) => s.studioSettings.fullAccessMayUseApps === true);
  const activity = useMemo(
    () =>
      apps.thread?.activity.filter(({ runId }) => runId === run.runId).toReversed() ?? noActivity,
    [apps.thread, run.runId],
  );
  const all = approvals.map((approval) => ({
    approval,
    asked: askedIn(approval),
  }));
  const questions = all.filter((each): each is AppQuestion => each.asked !== null);
  const isOpen = ({ approval }: AppQuestion) => approval.status === "pending" && !isSettled;
  const open = questions.filter(isOpen);
  const expired = questions.filter(({ approval }) => approval.status === "expired" && isNewest);
  const over = questions.filter((each) => !isOpen(each) && !expired.includes(each));
  const byApproval = new Map(
    activity.flatMap((entry) => (entry.approvalId === null ? [] : [[entry.approvalId, entry]])),
  );
  const lost = isNewest ? activity.filter(mayHaveHappened) : [];
  const alone = activity.filter(
    (entry) => entry.approvalId === null && !lost.includes(entry) && isWorthALine(entry),
  );
  const signedOut = isNewest && !isSettled ? signedOutIn(apps, activity, expired) : [];
  const isConsentAsked = open.some(({ asked }) => asked.needsFullAccessConsent) && !mayUseApps;
  const agent = studioProviderLabels[run.target.provider];

  return (
    <>
      {all.map(({ approval, asked }) =>
        asked === null ? (
          <StudioApprovalCard key={approval.approvalId} approval={approval} onDecide={onDecide} />
        ) : null,
      )}
      <WithoutAsking entries={alone} apps={apps} agent={agent} />
      <Over questions={over} byApproval={byApproval} apps={apps} agent={agent} />
      {expired.map((question) => (
        <ExpiredQuestion
          key={question.approval.approvalId}
          question={question}
          apps={apps}
          agent={agent}
          canAskAgain={!isSettled}
        />
      ))}
      {lost.map((entry) => (
        <LostAnswer key={entry.activityId} entry={entry} apps={apps} />
      ))}
      {signedOut.map((app) => (
        <SignInAgain
          key={app.connectionId}
          app={app}
          apps={apps}
          agent={agent}
          isAtWork={!isTerminalRunStatus(run.status)}
        />
      ))}
      {open.map((question) => (
        <OpenQuestion
          key={question.approval.approvalId}
          question={question}
          apps={apps}
          provider={run.target.provider}
          onDecide={onDecide}
        />
      ))}
      {isConsentAsked ? <FullAccessConsent apps={apps} /> : null}
    </>
  );
}

/** It left for the app and no answer came, so only the app itself can say. */
const mayHaveHappened = (entry: StudioThreadConnectionActivity): boolean =>
  entry.outcome === "unknown" && entry.finishedAt !== null && entry.group !== "read";

/** Looking something up shows among the agent's steps already. */
const isWorthALine = (entry: StudioThreadConnectionActivity): boolean =>
  entry.finishedAt !== null &&
  (entry.outcome === "allowed" ? entry.group !== "read" : entry.outcome !== "expired");

/** The apps that are signed out now, and were in the way of this run. */
const signedOutIn = (
  apps: StudioApps,
  activity: ReadonlyArray<StudioThreadConnectionActivity>,
  expired: ReadonlyArray<AppQuestion>,
): ReadonlyArray<ThreadConnection> => {
  const inTheWay = new Set([
    ...activity.flatMap((entry) => (entry.outcome === "failed" ? [entry.connectionId] : [])),
    ...expired.flatMap(({ approval, asked }) =>
      approval.decisionNote === "signed_out" ? [asked.connection.id] : [],
    ),
  ]);
  return (apps.thread?.connections ?? []).filter(
    ({ connectionId, status }) => status === "signed_out" && inTheWay.has(connectionId),
  );
};

/** Zeke's own words for a tool, which only an app of its directory has; else `null`. */
const ownTitleOf = (
  apps: StudioApps,
  { connection, tool }: Pick<ConnectionApprovalDetails, "connection" | "tool">,
): string | null =>
  connection.appId === null
    ? null
    : (apps.overview?.apps
        .find(({ appId }) => appId === connection.appId)
        ?.tools.find(({ name }) => name === tool.name)?.title ?? null);

/**
 * After an answer the card goes, and the focus with it: on to the next one, or to the words. From
 * `left` it moves too, a button that stays but is off.
 */
const moveOn = (to = "[data-studio-app-question] h2", left?: HTMLElement) => {
  requestAnimationFrame(() => {
    if (!isFocusNowhere() && document.activeElement !== left) return;
    const next = document.querySelector<HTMLElement>(to);
    if (next === null) focusStudioMessageBox();
    else next.focus();
  });
};

/** Takes one answer, and stays busy until the card is gone; only one that failed can be repeated. */
const useOneAnswer = () => {
  const isAnswering = useRef(false);
  const [isBusy, setIsBusy] = useState(false);
  useEffect(
    () => () => {
      if (isAnswering.current) moveOn();
    },
    [],
  );
  const answer = async (work: () => Promise<boolean>) => {
    // The buttons are only off from the next render on.
    if (isAnswering.current) return;
    isAnswering.current = true;
    setIsBusy(true);
    if (await work()) return;
    isAnswering.current = false;
    setIsBusy(false);
    moveOn();
  };
  return { isBusy, answer };
};

function QuestionTitle({
  apps,
  asked,
  isFocusable = false,
}: {
  readonly apps: StudioApps;
  readonly asked: ConnectionApprovalDetails;
  readonly isFocusable?: boolean;
}) {
  const title = ownTitleOf(apps, asked);
  const name = <bdi>{asked.connection.name}</bdi>;
  return (
    <h2
      tabIndex={isFocusable ? -1 : undefined}
      className={cn("wrap-anywhere outline-hidden", studioCardTitleClass)}
    >
      {title === null ? (
        <>
          Use “<bdi>{withHiddenShown(asked.tool.title)}</bdi>” in {name}?
        </>
      ) : (
        <>
          {title} in {name}?
        </>
      )}
    </h2>
  );
}

function OpenQuestion({
  question: { approval, asked },
  apps,
  provider,
  onDecide,
}: {
  readonly question: AppQuestion;
  readonly apps: StudioApps;
  readonly provider: StudioProvider;
  readonly onDecide: Decide;
}) {
  const allowTool = useStudioStore((s) => s.actions.allowAppTool);
  const { isBusy, answer } = useOneAnswer();
  const [hasDetails, setHasDetails] = useState(false);
  const detailsId = useId();
  const box = useRef<HTMLElement>(null);
  usePressInPlace(box);
  const { runId, approvalId } = approval;
  const { accountLabel } = asked.connection;

  const decide = (decision: StudioApprovalDecision) =>
    void answer(() => onDecide(runId, approvalId, decision));

  return (
    <section
      ref={box}
      data-studio-app-question=""
      aria-label={`Approval: ${withHiddenShown(asked.tool.title)} in ${asked.connection.name}`}
      className={cn(
        studioStrongCardClass,
        "flex flex-col gap-4 px-4.5 py-4 short:gap-3 short:py-3",
      )}
    >
      <div className="flex min-w-0 items-center gap-3">
        <ConnectionMark appId={asked.connection.appId} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <QuestionTitle apps={apps} asked={asked} isFocusable />
          <p className={cn("wrap-anywhere", studioCardDetailClass)}>
            {studioProviderLabels[provider]}
            {accountLabel === null ? null : (
              <>
                , as <bdi>{withHiddenShown(accountLabel)}</bdi>
              </>
            )}
          </p>
        </div>
      </div>
      <SentFields asked={asked} />
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" disabled={isBusy} onClick={() => decide("approved")}>
          {ownTitleOf(apps, asked) ?? "Allow"}
        </Button>
        <Button type="button" variant="outline" disabled={isBusy} onClick={() => decide("denied")}>
          Decline
        </Button>
        {asked.canAllowForThread ? (
          <Button
            type="button"
            variant="ghost"
            className="text-muted-foreground"
            disabled={isBusy}
            onClick={() =>
              void answer(async () => {
                const isSaved = await allowTool(runId, approvalId);
                if (isSaved !== null) apps.noteAllowedForThread(approvalId, isSaved);
                return isSaved !== null;
              })
            }
          >
            Allow this for the thread
          </Button>
        ) : null}
        <button
          type="button"
          aria-expanded={hasDetails}
          aria-controls={hasDetails ? detailsId : undefined}
          onClick={() => setHasDetails(!hasDetails)}
          className="ml-auto inline-flex min-h-6 items-center gap-1.5 rounded-xs text-detail text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          Technical details
          <ChevronRightIcon
            aria-hidden="true"
            className={cn(
              "size-3.5 transition-transform motion-reduce:transition-none",
              hasDetails && "rotate-90",
            )}
          />
        </button>
      </div>
      {hasDetails ? (
        <pre
          id={detailsId}
          dir="ltr"
          // It scrolls, so the keyboard has to reach it.
          tabIndex={0}
          className="max-h-48 overflow-auto rounded-lg bg-card-fill p-3 font-mono text-xs whitespace-pre-wrap wrap-anywhere text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring"
        >
          {withHiddenShown(JSON.stringify(approval.technicalDetails, null, 2))}
        </pre>
      ) : null}
      {asked.needsFullAccessConsent && apps.keepsAsking ? (
        <p className="text-detail text-muted-foreground">
          Full access doesn’t cover your apps.{" "}
          <Button
            type="button"
            variant="link"
            size="inline"
            onClick={() => {
              apps.setKeepsAsking(false);
              moveOn("[data-studio-app-consent] h2");
            }}
          >
            Change
          </Button>
        </p>
      ) : null}
    </section>
  );
}

/** Exactly what is sent, as text: nothing in it is a link, or drawn as anything but itself. */
function SentFields({
  asked,
  isQuiet = false,
}: {
  readonly asked: Pick<ConnectionApprovalDetails, "arguments" | "argumentsBytes">;
  readonly isQuiet?: boolean;
}) {
  const fields = useMemo(
    () => (asked.arguments === null ? null : shownFieldsOf(asked.arguments)),
    [asked.arguments],
  );
  return fields === null ? (
    <p className="rounded-lg bg-card-fill px-3.5 py-3 text-sm text-foreground">
      This sends {Math.ceil(asked.argumentsBytes / 1024)} KB, too much to show here. Decline it
      unless you expected that.
    </p>
  ) : fields.length === 0 ? (
    <p className={studioCardDetailClass}>Nothing else is sent with it.</p>
  ) : (
    <Fields fields={fields} isQuiet={isQuiet} />
  );
}

function Fields({
  fields,
  isQuiet,
}: {
  readonly fields: ReadonlyArray<ShownField>;
  readonly isQuiet: boolean;
}) {
  const [isWhole, setIsWhole] = useState(false);
  const labelsId = useId();
  const hasMore = fields.length > maxFieldsAtOnce;
  const shown = hasMore && !isWhole ? fields.slice(0, fieldsShownOfMore) : fields;
  return (
    <div
      className={cn(
        "flex flex-col gap-2 rounded-lg bg-card-fill px-3.5 py-3",
        isQuiet ? "text-detail text-muted-foreground" : "text-sm text-foreground",
      )}
    >
      <dl className="flex flex-col gap-2">
        {shown.map((field, index) => (
          <div key={field.key} className="flex min-w-0 items-start @max-sm:flex-col">
            <dt className="w-24 shrink-0 pr-2 wrap-anywhere text-muted-foreground @max-sm:w-auto">
              <bdi id={`${labelsId}-${index}`}>{field.label}</bdi>
            </dt>
            <dd className="min-w-0 flex-1">
              <FieldValue field={field} labelId={`${labelsId}-${index}`} />
            </dd>
          </div>
        ))}
      </dl>
      {hasMore ? (
        <Button
          type="button"
          variant="link"
          size="inline"
          aria-expanded={isWhole}
          className="ml-24 self-start text-detail @max-sm:ml-0"
          onClick={() => setIsWhole(!isWhole)}
        >
          {isWhole ? "Show fewer fields" : `Show all ${fields.length} fields`}
        </Button>
      ) : null}
    </div>
  );
}

function FieldValue({
  field: { text, start, isCode },
  labelId,
}: {
  readonly field: ShownField;
  readonly labelId: string;
}) {
  const [isWhole, setIsWhole] = useState(false);
  return (
    <>
      <span
        dir={isCode ? "ltr" : "auto"}
        className={cn("block whitespace-pre-wrap wrap-anywhere", isCode && "font-mono text-xs/5")}
      >
        {start === null || isWhole ? text : `${start}…`}
      </span>
      {start === null ? null : (
        <Button
          type="button"
          variant="link"
          size="inline"
          aria-expanded={isWhole}
          // The agent's own words only describe it: a button is never named by them.
          aria-describedby={labelId}
          className="text-detail"
          onClick={() => setIsWhole(!isWhole)}
        >
          {isWhole ? "Show less" : `Show all ${text.length.toLocaleString("en")} characters`}
        </Button>
      )}
    </>
  );
}

/** Whether Full access covers the apps: asked where an agent first ran into it. */
function FullAccessConsent({ apps }: { readonly apps: StudioApps }) {
  const allow = useStudioStore((s) => s.actions.letFullAccessUseApps);
  const { isBusy, answer } = useOneAnswer();
  const box = useRef<HTMLElement>(null);
  const concerned = apps.thread?.connections.flatMap((app) =>
    app.isOutsideWorkspace || app.stillAsksInFullAccess
      ? []
      : [{ name: app.name, access: summaryIn(apps.overview, app.connectionId)?.access }],
  );
  // Until all of it is read, the words would say less than what the person agrees to.
  const isRead = concerned?.every(({ access }) => access !== undefined) === true;
  const isShown = isRead && !apps.keepsAsking;
  usePressInPlace(box, isShown);
  if (!isShown) return null;
  const covered = concerned.flatMap(({ name, access }) =>
    access !== undefined && Object.values(access).some((each) => each === "ask" || each === "mixed")
      ? [{ name, access }]
      : [],
  );
  const names = Array.from(new Set(covered.map(({ name }) => name)));
  const deletes = covered.some(
    ({ access }) => access.delete === "ask" || access.delete === "mixed",
  );
  return (
    <section
      ref={box}
      data-studio-app-consent=""
      aria-label="Let Full access cover your apps too?"
      className={cn(studioStrongCardClass, "flex flex-col gap-3 px-4.5 py-4")}
    >
      <div className="flex flex-col gap-1">
        <h2 tabIndex={-1} className={cn("outline-hidden", studioCardTitleClass)}>
          Let Full access cover your apps too?
        </h2>
        <p className="text-sm wrap-anywhere text-foreground">
          Agents could then {deletes ? "create, change and delete" : "create and change"} things in{" "}
          <bdi>{names.length === 0 ? "your apps" : namesInWords(names)}</bdi> without asking. What
          you blocked stays blocked.
        </p>
      </div>
      <p className={studioCardDetailClass}>
        Applies to every thread with Full access, also to what waits now. You can still make one app
        ask, in Connections.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" disabled={isBusy} onClick={() => void answer(allow)}>
          Yes, go ahead without asking
        </Button>
        <Button
          type="button"
          variant="outline"
          disabled={isBusy}
          onClick={() => {
            apps.setKeepsAsking(true);
            moveOn();
          }}
        >
          Keep asking about apps
        </Button>
      </div>
    </section>
  );
}

/** Why it can't be answered any more, by what main noted as it closed. */
const closedWords = (
  end: ConnectionQuestionEnd | null,
  app: string,
  agent: string,
  at: string | null,
): string => {
  switch (end) {
    case "stopped_waiting":
      return `${agent} stopped waiting${at === null ? "" : ` at ${formatTime(at)}`}.`;
    case "disconnected":
      return `You disconnected ${app} while it was asking.`;
    case "signed_out":
      return `${app} was signed out while it was asking.`;
    case "unavailable":
      return `${app} couldn’t be used any more while it was asking.`;
    case "off_in_thread":
      return `${app} was turned off in this thread while it was asking.`;
    case "not_used_here":
      return `${app} was taken out of here while it was asking.`;
    case "blocked":
      return "You blocked this while it was asking.";
    case "tool_changed":
      return `${app} changed this tool while it was asking.`;
    case "only_reads":
      return "This thread may only read now.";
    case null:
      return "It closed before you answered.";
  }
  return end satisfies never;
};

/** Asking once more can work: nothing the person did is in the way. */
const canTryAgain = (end: ConnectionQuestionEnd | null, app: ThreadConnection | undefined) =>
  app !== undefined &&
  isAppUsable(app) &&
  (end === null || end === "stopped_waiting" || end === "signed_out" || end === "unavailable");

function ExpiredQuestion({
  question: { approval, asked },
  apps,
  agent,
  canAskAgain,
}: {
  readonly question: AppQuestion;
  readonly apps: StudioApps;
  readonly agent: string;
  readonly canAskAgain: boolean;
}) {
  const send = useStudioStore((s) => s.actions.sendPrompt);
  const [hasAsked, setHasAsked] = useState(false);
  const { name, id, appId } = asked.connection;
  const end = connectionQuestionEndOf(approval.decisionNote);
  const app = apps.thread?.connections.find(({ connectionId }) => connectionId === id);
  return (
    <section
      aria-label={`Expired: ${withHiddenShown(asked.tool.title)} in ${name}`}
      className={cn(studioCardClass, "flex flex-col gap-3.5 px-4.5 py-4")}
    >
      <div className="flex min-w-0 items-center gap-3">
        <ConnectionMark appId={appId} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <QuestionTitle apps={apps} asked={asked} />
          <p className={cn("wrap-anywhere", studioCardDetailClass)}>
            <bdi>{closedWords(end, name, agent, approval.settledAt)}</bdi> Nothing was done.
          </p>
        </div>
        <span className={cn("shrink-0", studioCardDetailClass)}>Expired</span>
      </div>
      <SentFields asked={asked} isQuiet />
      {canAskAgain && apps.thread?.isReadOnly !== true && canTryAgain(end, app) ? (
        <div className="flex flex-wrap items-center gap-3">
          <Button
            type="button"
            variant="outline"
            disabled={hasAsked}
            onClick={async ({ currentTarget }) => {
              // Nothing the app or the agent wrote goes out as the person's words, the name included.
              const isSent = await send(
                "Your last request to use a connected app closed before I answered. Please try it again.",
                undefined,
                { fromMessageBox: false },
              );
              setHasAsked(isSent);
              // The person may have opened another thread meanwhile.
              const isStillOpen = studioStore.getState().selectedChatId === approval.chatId;
              if (isSent && isStillOpen) moveOn(undefined, currentTarget);
            }}
          >
            Ask the agent to try again
          </Button>
          <span className={studioCardDetailClass}>You’ll get a new request to look at.</span>
        </div>
      ) : null}
    </section>
  );
}

/** The mark, the words and what can be done, of something that needs the person. */
function AppNotice({
  appId,
  title,
  detail,
  children,
}: {
  readonly appId: string | null;
  readonly title: ReactNode;
  readonly detail: ReactNode;
  readonly children?: ReactNode;
}) {
  return (
    <section
      className={cn(
        studioStrongCardClass,
        "flex flex-wrap items-center gap-x-3 gap-y-2 px-4.5 py-4",
      )}
    >
      <ConnectionMark appId={appId} />
      <div className="flex min-w-0 flex-1 basis-56 flex-col">
        <h2 className="text-sm font-medium wrap-anywhere text-foreground">{title}</h2>
        <p className={cn("wrap-anywhere", studioCardDetailClass)}>{detail}</p>
      </div>
      {children}
    </section>
  );
}

function LostAnswer({
  entry,
  apps,
}: {
  readonly entry: StudioThreadConnectionActivity;
  readonly apps: StudioApps;
}) {
  const { appName, title } = entry;
  const app = apps.thread?.connections.find((each) => each.connectionId === entry.connectionId);
  return (
    <AppNotice
      appId={app?.appId ?? null}
      title={
        <>
          <bdi>{appName}</bdi> may or may not have done this: <bdi>{withHiddenShown(title)}</bdi>
        </>
      }
      detail="It stopped answering halfway. Look there before anyone tries again."
    >
      <OpenInApp entry={entry} />
    </AppNotice>
  );
}

function SignInAgain({
  app,
  apps,
  agent,
  isAtWork,
}: {
  readonly app: ThreadConnection;
  readonly apps: StudioApps;
  readonly agent: string;
  readonly isAtWork: boolean;
}) {
  return (
    <AppNotice
      appId={app.appId}
      title={
        <>
          Sign in to <bdi>{app.name}</bdi> to use it again
        </>
      }
      detail={
        isAtWork
          ? `${agent} was told, and goes on without it until you do.`
          : `${agent} was told, and went on without it.`
      }
    >
      <Button type="button" onClick={(event) => apps.signIn(app, event.currentTarget)}>
        Sign in
      </Button>
    </AppNotice>
  );
}

function OpenInApp({
  entry: { link, appName },
}: {
  readonly entry: StudioThreadConnectionActivity;
}) {
  return link === null ? null : (
    <Button
      type="button"
      variant="link"
      size="inline"
      className="shrink-0 text-detail"
      onClick={() => void window.zeke.openMessageLink(link).catch(() => undefined)}
    >
      Open in {appName}
    </Button>
  );
}

/** Rows of a list, with the first few of many. */
function useFirstOf<Item>(items: ReadonlyArray<Item>) {
  const [isWhole, setIsWhole] = useState(false);
  const isCut = items.length > linesShownOfMore && !isWhole;
  return {
    shown: isCut ? items.slice(0, linesShownOfMore) : items,
    more: isCut ? (
      <Button
        type="button"
        variant="link"
        size="inline"
        className="self-start py-1 text-detail"
        onClick={() => setIsWhole(true)}
      >
        Show all {items.length}
      </Button>
    ) : null,
  };
}

/** What the agent did, or could not do, with nobody asked. */
function WithoutAsking({
  entries,
  apps,
  agent,
}: {
  readonly entries: ReadonlyArray<StudioThreadConnectionActivity>;
  readonly apps: StudioApps;
  readonly agent: string;
}) {
  const { shown, more } = useFirstOf(entries);
  return entries.length === 0 ? null : (
    <div className="flex min-w-0 flex-col gap-2">
      <ul aria-label="In your apps" className="flex min-w-0 flex-col gap-2">
        {shown.map((entry) => (
          <ActivityLine key={entry.activityId} entry={entry} apps={apps} agent={agent} />
        ))}
      </ul>
      {more}
    </div>
  );
}

const activityWords = (
  { outcome, appName, isBlockedNow }: StudioThreadConnectionActivity,
  agent: string,
): string => {
  switch (outcome) {
    case "blocked":
      return isBlockedNow
        ? "Not done. You blocked this."
        : `Not done. ${agent} wasn’t allowed to at that moment.`;
    case "failed":
      return `Didn’t work. ${appName} refused it or couldn’t be reached.`;
    case "unknown":
      return `${appName} didn’t answer.`;
    default:
      return "Done without asking.";
  }
};

function ActivityLine({
  entry,
  apps,
  agent,
}: {
  readonly entry: StudioThreadConnectionActivity;
  readonly apps: StudioApps;
  readonly agent: string;
}) {
  const app = apps.thread?.connections.find((each) => each.connectionId === entry.connectionId);
  const fields = entry.details.flatMap(({ label, value }, index) =>
    shownFieldsOf({ [label]: value }).map((field) => ({ ...field, key: String(index) })),
  );
  const words = (
    <span className="min-w-0 flex-1 text-left wrap-anywhere">
      <bdi>{withHiddenShown(entry.title)}</bdi> in <bdi>{entry.appName}</bdi>.{" "}
      <span className="text-muted-foreground">{activityWords(entry, agent)}</span>
    </span>
  );
  return (
    <li className="flex min-w-0 items-start gap-2.5 text-detail text-foreground">
      <ConnectionMark appId={app?.appId ?? null} size="line" />
      {fields.length === 0 ? (
        words
      ) : (
        <Collapsible className="min-w-0 flex-1">
          <CollapsibleTrigger className="group/line inline-flex max-w-full items-center gap-1.5 self-start rounded-xs focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
            {words}
            <ChevronDownIcon
              aria-hidden="true"
              className="size-3.5 shrink-0 text-muted-foreground transition-transform group-data-open/line:rotate-180 motion-reduce:transition-none"
            />
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <Fields fields={fields} isQuiet />
          </CollapsiblePanel>
        </Collapsible>
      )}
      <OpenInApp entry={entry} />
      {entry.outcome === "blocked" && app !== undefined ? (
        <ChangeRules apps={apps} app={app} />
      ) : null}
    </li>
  );
}

function ChangeRules({ apps, app }: { readonly apps: StudioApps; readonly app: ThreadConnection }) {
  return (
    <Button
      type="button"
      variant="link"
      size="inline"
      aria-label={`Change what agents may do in ${app.name}`}
      className="shrink-0 text-detail"
      onClick={(event) => apps.openSettings(app.connectionId, event.currentTarget)}
    >
      Change
    </Button>
  );
}

/** What became of a question: the person's answer, and then what the app did. */
const overWords = (
  { approval, asked }: AppQuestion,
  entry: StudioThreadConnectionActivity | undefined,
  allowedForThread: boolean | undefined,
  agent: string,
): { readonly icon: LucideIcon; readonly words: string } => {
  const { name } = asked.connection;
  if (approval.decision === "denied") {
    return { icon: XIcon, words: `You declined. ${agent} was told.` };
  }
  if (approval.decision === "approved") {
    const allowed =
      approval.decisionNote === connectionLetGo ? "Full access let it through" : "You allowed it";
    switch (entry?.outcome) {
      case "failed":
        return {
          icon: TriangleAlertIcon,
          words: `${allowed}, but ${name} refused it or couldn’t be reached.`,
        };
      case "blocked":
      case "expired":
        return {
          icon: LockIcon,
          words: `${allowed}, but something changed before it was sent. Nothing was done.`,
        };
      case "unknown":
        return entry.finishedAt === null
          ? { icon: CheckIcon, words: allowed }
          : { icon: TriangleAlertIcon, words: `${allowed}, but ${name} didn’t answer.` };
      default:
        return {
          icon: CheckIcon,
          words:
            allowedForThread === true
              ? "You allowed it for this thread"
              : allowedForThread === false
                ? "You allowed it this once. Zeke couldn’t save it for the thread."
                : allowed,
        };
    }
  }
  return approval.status === "expired"
    ? {
        icon: XIcon,
        words: `${closedWords(connectionQuestionEndOf(approval.decisionNote), name, agent, null)} Nothing was done.`,
      }
    : { icon: XIcon, words: "The task ended before you answered. Nothing was done." };
};

function Over({
  questions,
  byApproval,
  apps,
  agent,
}: {
  readonly questions: ReadonlyArray<AppQuestion>;
  readonly byApproval: ReadonlyMap<string, StudioThreadConnectionActivity>;
  readonly apps: StudioApps;
  readonly agent: string;
}) {
  const { shown, more } = useFirstOf(questions);
  return questions.length === 0 ? null : (
    <div className={cn(studioCardClass, "flex flex-col px-4")}>
      <ul aria-label="Answered requests" className="flex flex-col divide-y">
        {shown.map((question) => {
          const { approval, asked } = question;
          const entry = byApproval.get(approval.approvalId);
          const { icon: Icon, words } = overWords(
            question,
            entry,
            apps.allowedForThread.get(approval.approvalId),
            agent,
          );
          return (
            <li key={approval.approvalId} className="flex min-w-0 items-center gap-3 py-3">
              <Icon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="text-sm font-medium wrap-anywhere text-foreground">
                  <bdi>{withHiddenShown(asked.tool.title)}</bdi> in{" "}
                  <bdi>{asked.connection.name}</bdi>
                </span>
                <span className={cn("wrap-anywhere", studioCardDetailClass)}>
                  <bdi>{words}</bdi>
                </span>
              </span>
              {entry === undefined ? null : <OpenInApp entry={entry} />}
            </li>
          );
        })}
      </ul>
      {more}
    </div>
  );
}
