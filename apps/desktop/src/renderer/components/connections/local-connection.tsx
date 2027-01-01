import { FolderXIcon, LoaderIcon, LockIcon, TriangleAlertIcon, XIcon } from "lucide-react";
import { type ReactNode, type RefObject, useEffect, useId, useRef, useState } from "react";
import type { ConnectionEncoded } from "../../../connectionsIpc.ts";
import type { ConnectionProject, LocalServerDetails } from "../../../localServersIpc.ts";
import { answerOf, noAnswer } from "../../lib/connectionAnswers.ts";
import { momentWords, refusalWords, unkeptWords } from "../../lib/localServerWords.ts";
import { withHiddenShown } from "../../lib/shownText.ts";
import type { ConnectionChanges } from "../../lib/useConnectionChanges.ts";
import type { ConnectionsScope } from "../../lib/useConnections.ts";
import { useMounted } from "../../lib/useMounted.ts";
import { useTryAgain } from "../../lib/useTryAgain.ts";
import { SettingsCard } from "../settings-rows.tsx";
import { Button } from "../ui/button.tsx";
import { ConnectionGroup, FactRow, RowsCard } from "./connection-parts.tsx";
import { LocalServerDifferences, LocalServerSheetTable } from "./local-server-sheet.tsx";

interface LocalNeedsProps {
  readonly scope: ConnectionsScope;
  readonly connection: ConnectionEncoded;
  readonly details: LocalServerDetails;
  readonly now: number;
  readonly onEdit: () => void;
  /** "Keep it off": it stays as it is, and the person is done here. */
  readonly onLeave: () => void;
  /** Main did something; both the connection and its details are read again. */
  readonly onActed: () => Promise<void>;
  /** The workspace's, once read. */
  readonly projects: ReadonlyArray<ConnectionProject> | undefined;
  readonly act: ConnectionChanges["act"];
  /** Shows what is no refusal of a change. */
  readonly say: ConnectionChanges["say"];
}

interface CardProps extends LocalNeedsProps {
  /** A button here that can bring another card in the place of this one was pressed. */
  readonly onPress: () => void;
}

/** Used in no project that is there, or not in this workspace, it has nowhere to start. */
const canStart = ({
  scope,
  connection: { workspaceIds, projectIds },
  projects,
}: Pick<LocalNeedsProps, "scope" | "connection" | "projects">) =>
  workspaceIds.includes(scope.workspaceId) &&
  (projectIds === null ||
    (projects === undefined
      ? projectIds.length > 0
      : projects.some(({ projectId }) => projectIds.includes(projectId))));

/** What a tool on this computer waits for (boards b10M and b10Q); nothing while it works. */
export function LocalNeeds({
  title,
  ...needs
}: LocalNeedsProps & { title: RefObject<HTMLElement | null> }): ReactNode {
  const { untrusted, isStarting, trouble, hasListed } = needs.details;
  const hasToStart = !hasListed && canStart(needs);
  const phase =
    untrusted !== null
      ? "untrusted"
      : isStarting
        ? "starting"
        : trouble !== null
          ? "trouble"
          : hasToStart
            ? "stopped"
            : "working";
  // The card that comes next takes the pressed button away, and the focus with it.
  const pressedIn = useRef<string | null>(null);
  useEffect(() => {
    if (pressedIn.current !== null && pressedIn.current !== phase) {
      pressedIn.current = null;
      if (document.activeElement === document.body) {
        title.current?.focus({ preventScroll: true });
      }
    }
  }, [phase, title]);
  const props: CardProps = {
    ...needs,
    onPress: () => {
      pressedIn.current = phase;
    },
  };
  if (untrusted !== null) {
    return (
      <ConnectionGroup title="Needs you">
        <Untrusted {...props} untrusted={untrusted} />
      </ConnectionGroup>
    );
  }
  if (isStarting) {
    return <Starting {...props} />;
  }
  return trouble === null && !hasToStart ? null : (
    <ConnectionGroup title="Needs you">
      {trouble === null ? <NotStarted {...props} /> : <Trouble {...props} trouble={trouble} />}
    </ConnectionGroup>
  );
}

/** Trusted, but it was stopped before it said what it offers. */
function NotStarted({ scope, connection, onActed, onPress }: CardProps) {
  const { isTrying, notice, tryAgain } = useTryAgain({ scope, connection, onTried: onActed });
  return (
    <RowsCard className="border-control-border">
      <FactRow
        icon={TriangleAlertIcon}
        title={`${connection.name} isn’t running`}
        detail={notice ?? "Zeke doesn’t know its tools yet."}
        wrapsTitle
      >
        <Button
          variant="outline"
          disabled={isTrying}
          onClick={() => {
            onPress();
            void tryAgain();
          }}
        >
          Try again
        </Button>
      </FactRow>
    </RowsCard>
  );
}

/** Runs one thing at a time. */
function useActing() {
  const [isActing, setActing] = useState(false);
  const mounted = useMounted();
  const turn = useRef(false);
  const run = async (work: () => Promise<void>) => {
    if (turn.current) {
      return;
    }
    turn.current = true;
    setActing(true);
    await work();
    turn.current = false;
    if (mounted.current) {
      setActing(false);
    }
  };
  return { isActing, run };
}

function Untrusted({
  scope: { accountId, workspaceId },
  connection: { connectionId },
  details: { draft, hasScript, values },
  untrusted: { reviewId, refusal, trustedAt, changedAt, differences, sheet },
  now,
  onEdit,
  onLeave,
  onActed,
  act,
  say,
  onPress,
}: CardProps & { untrusted: NonNullable<LocalServerDetails["untrusted"]> }) {
  const { isActing, run } = useActing();
  const trust = (review: string) =>
    run(async () => {
      onPress();
      await act(async () => {
        const answer = await answerOf(
          window.zeke.trustLocalServer(accountId, workspaceId, review, {}),
          noAnswer.notSaved,
        );
        return answer.status === "done"
          ? answer.value.kind === "look_again"
            ? "It changed again while you were looking. Check it once more."
            : null
          : "message" in answer
            ? answer.message
            : null;
      });
      await onActed();
    });
  const showScript = () =>
    run(async () => {
      say(null);
      const answer = await answerOf(
        window.zeke.showLocalScript(accountId, workspaceId, connectionId),
        noAnswer.notChosen,
      );
      if (answer.status === "done") {
        return;
      }
      if ("message" in answer) {
        say(answer.message);
        return;
      }
      // Main doesn't have it any more, and the page may not know that yet.
      await onActed();
      say(noAnswer.notChosen);
    });

  if (refusal !== null || reviewId === null) {
    const words = refusal === null ? null : refusalWords(refusal);
    const isFolder = refusal?.reason === "folder_missing";
    return (
      <RowsCard className="border-control-border">
        <FactRow
          icon={isFolder ? FolderXIcon : TriangleAlertIcon}
          title={isFolder ? "Its folder is gone" : (words?.title ?? "Zeke can’t check it now")}
          detail={
            isFolder
              ? `${draft.folder} was moved or deleted.`
              : (words?.detail ?? "Try again in a moment.")
          }
          wrapsTitle
        >
          <Button variant="outline" onClick={onEdit}>
            Edit command
          </Button>
        </FactRow>
      </RowsCard>
    );
  }
  const changed = changedAt === null ? "" : `Changed ${momentWords(changedAt, now)}. `;
  return (
    <SettingsCard className="gap-4 border-control-border p-4.5">
      <div className="flex flex-col gap-0.5">
        <h3 className="text-base font-semibold">
          {differences.length === 0
            ? "Check the command before it starts"
            : differences.every(({ what }) => what === "script")
              ? "Its script changed, so Zeke stopped it"
              : "The command changed, so Zeke stopped it"}
        </h3>
        <p className="text-detail leading-5 text-muted-foreground">
          {`${differences.length === 0 ? "" : changed}Agents can’t use it until you check it${trustedAt === null ? "" : " again"}.`}
        </p>
      </div>
      {differences.length > 0 ? (
        <LocalServerDifferences differences={differences} trustedAt={trustedAt} now={now} />
      ) : sheet === null ? null : (
        <LocalServerSheetTable sheet={sheet} values={values} typed={new Set()} />
      )}
      <div className="flex flex-wrap gap-2">
        <Button disabled={isActing} onClick={() => void trust(reviewId)}>
          {differences.length === 0 ? "Trust and start" : "Trust the new command"}
        </Button>
        <Button variant="outline" disabled={isActing} onClick={onLeave}>
          Keep it off
        </Button>
        {hasScript ? (
          <Button
            variant="ghost"
            className="text-muted-foreground"
            disabled={isActing}
            onClick={() => void showScript()}
          >
            Show the script
          </Button>
        ) : null}
      </div>
    </SettingsCard>
  );
}

function Starting({
  scope: { accountId, workspaceId },
  connection: { connectionId, name },
  onActed,
  act,
  onPress,
}: CardProps) {
  const { isActing, run } = useActing();
  return (
    <div role="status">
      <RowsCard>
        <FactRow
          icon={LoaderIcon}
          iconClass="animate-spin motion-reduce:animate-none"
          title={`Starting ${name}`}
          detail="The first start can take a minute while it downloads."
        >
          <Button
            variant="outline"
            disabled={isActing}
            onClick={() =>
              void run(async () => {
                onPress();
                await act(async () => {
                  const answer = await answerOf(
                    window.zeke.stopLocalServerStart(accountId, workspaceId, connectionId),
                    noAnswer.notSaved,
                  );
                  return "message" in answer ? answer.message : null;
                });
                await onActed();
              })
            }
          >
            Stop
          </Button>
        </FactRow>
      </RowsCard>
    </div>
  );
}

function Trouble({
  scope,
  connection,
  details: { values },
  trouble: { reason, names, detail },
  projects,
  onEdit,
  onActed,
  onPress,
}: CardProps & { trouble: NonNullable<LocalServerDetails["trouble"]> }) {
  const { name } = connection;
  // That it failed once more says less than why.
  const { isTrying, error, tryAgain } = useTryAgain({ scope, connection, onTried: onActed });
  const [showsWords, setShowsWords] = useState(false);
  const wordsId = useId();
  const isMissing = reason === "missing_environment";
  const unkept = names.filter((one) =>
    values.some((value) => value.name === one && !value.mayKeep),
  );
  const canType = unkept.length < names.length;
  const [icon, title, line] = isMissing
    ? ([
        LockIcon,
        `${name} needs ${names.join(", ")}`,
        unkept.length === 0 ? "It isn’t set on this computer." : unkeptWords(unkept),
      ] as const)
    : reason === "keeps_failing"
      ? ([
          XIcon,
          `${name} stopped by itself`,
          "Three times in five minutes, so Zeke left it off.",
        ] as const)
      : ([
          TriangleAlertIcon,
          `${name} didn’t start`,
          "The command ran, but the tool never answered.",
        ] as const);
  return (
    <RowsCard className="border-control-border">
      <FactRow icon={icon} title={title} detail={error ?? line} wrapsTitle>
        {isMissing ? (
          <Button variant="outline" disabled={isTrying} onClick={onEdit}>
            {canType ? "Add the value" : "Edit command"}
          </Button>
        ) : detail === null ? null : (
          <Button
            variant="outline"
            aria-expanded={showsWords}
            aria-controls={showsWords ? wordsId : undefined}
            onClick={() => setShowsWords(!showsWords)}
          >
            {showsWords ? "Hide its last words" : "Show its last words"}
          </Button>
        )}
        {(isMissing && !canType) || !canStart({ scope, connection, projects }) ? null : (
          <Button
            variant="outline"
            disabled={isTrying}
            onClick={() => {
              onPress();
              void tryAgain();
            }}
          >
            Try again
          </Button>
        )}
      </FactRow>
      {showsWords && detail !== null ? (
        <pre
          id={wordsId}
          className="max-h-60 overflow-y-auto py-3.5 font-mono text-xs leading-5 wrap-anywhere whitespace-pre-wrap text-muted-foreground"
        >
          {withHiddenShown(detail)}
        </pre>
      ) : null}
    </RowsCard>
  );
}
