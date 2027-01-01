import { connectionLimits } from "@zeke/shared/connectionRules";
import {
  CheckIcon,
  GlobeIcon,
  LockIcon,
  RefreshCwIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import type {
  ConnectionImportCandidate,
  ConnectionImportReview,
} from "../../../connectionImportsIpc.ts";
import type { ConnectionsOverview } from "../../../connectionsIpc.ts";
import type { ConnectionProject } from "../../../localServersIpc.ts";
import {
  draftOf,
  filesWords,
  type FromSetup,
  fromWords,
  leftOutWords,
  listWords,
  type OnlyIn,
  onlyInOf,
  problemWords,
  type SortedFind,
  sortFind,
  toolLine,
} from "../../lib/agentSetupWords.ts";
import { answerOf, noAnswer } from "../../lib/connectionAnswers.ts";
import { useConnectionProjects } from "../../lib/useConnectionProjects.ts";
import type { ConnectionsScope } from "../../lib/useConnections.ts";
import { useMounted } from "../../lib/useMounted.ts";
import { useShowSetupFile } from "../../lib/useOwnCopies.ts";
import { studioProviderLabels } from "../../lib/studioModels.ts";
import { Notice } from "../notice.tsx";
import { Button } from "../ui/button.tsx";
import { Checkbox } from "../ui/checkbox.tsx";
import type { AddStart } from "./add-app.tsx";
import {
  BackToConnections,
  ConnectionGroup,
  FactRow,
  RowsCard,
  RowWords,
} from "./connection-parts.tsx";
import { LoadingRows } from "./loading-rows.tsx";

interface Find {
  readonly candidate: ConnectionImportCandidate;
  readonly sorted: SortedFind;
}

const fileLine = (words: string, files: string) => (
  <>
    {words}
    <span className="block">{files}</span>
  </>
);

const withOnlyIn = (detail: string, onlyIn: OnlyIn | null): string =>
  onlyIn === null ? detail : `${detail} O${onlyIn.words.slice(1)}.`;

/** What of the picks is in Zeke now, and the names of those that are not. */
export interface BroughtIn {
  readonly connectionIds: ReadonlyArray<string>;
  readonly refused: ReadonlyArray<string>;
}

/**
 * The tools and apps that the person's coding agents have already (boards b10N and b1ID). Main
 * read them from the agents' settings; nothing comes in before the person says which.
 */
export function BringInTools({
  scope,
  readAt,
  titleId,
  title,
  overview,
  overviewError,
  onReadOverview,
  onBroughtIn,
  onAdd,
  onConnectListed,
  onOpenConnection,
  onBack,
}: {
  scope: ConnectionsScope;
  /** It looks again whenever this is another. */
  readAt: number;
  titleId: string;
  title: RefObject<HTMLHeadingElement | null>;
  /** Zeke's own apps and connections, which `onConnectListed` and `onOpenConnection` need. */
  overview: ConnectionsOverview | undefined;
  /** Why it couldn't be read, or not again. */
  overviewError: string | null;
  onReadOverview: () => void;
  onBroughtIn: (broughtIn: BroughtIn) => void;
  /** Opens the form for one that needs something first, with all that was safe to take. */
  onAdd: (start: AddStart) => void;
  /** Starts the sign-in to an app in Zeke's directory. */
  onConnectListed: (
    app: { readonly appId: string; readonly isReadOnly: boolean },
    opener: HTMLElement,
    from: FromSetup,
  ) => void;
  onOpenConnection: (connectionId: string) => void;
  onBack: () => void;
}) {
  const { accountId, workspaceId } = scope;
  const [review, setReview] = useState<ConnectionImportReview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [isBringing, setBringing] = useState(false);
  /** What the person changed: what they left alone is ticked, unless it is off in its agent. */
  const [ticks, setTicks] = useState<ReadonlyMap<string, boolean>>(new Map());
  const { projects = [] } = useConnectionProjects(scope, readAt);
  const { notice: fileNotice, showFile } = useShowSetupFile(scope);
  const mounted = useMounted();
  const whyOffId = useId();

  const latest = useRef(0);
  /** Whether it shows them as they are now. */
  const read = useCallback((): Promise<boolean> => {
    const turn = ++latest.current;
    return answerOf(window.zeke.reviewAgentSetups(accountId, workspaceId), noAnswer.notLoaded).then(
      (answer) => {
        if (!mounted.current || latest.current !== turn) {
          return false;
        }
        if (answer.status === "done") {
          setReview(answer.value);
          setError(null);
          return true;
        }
        setError("message" in answer ? answer.message : noAnswer.notLoaded);
        return false;
      },
    );
  }, [accountId, workspaceId, mounted]);
  const shownAt = useRef<number | null>(null);
  useEffect(() => {
    // What comes in changes Zeke's own too, and the picks stay as they are meanwhile.
    if (shownAt.current !== readAt && !isBringing) {
      shownAt.current = readAt;
      void read();
    }
  }, [read, readAt, isBringing]);

  const finds = (review?.candidates ?? []).map((candidate): Find => ({
    candidate,
    sorted: sortFind(candidate),
  }));
  const ready = finds.filter(({ sorted }) => sorted.kind === "ready");
  const needy = finds.filter(({ sorted }) => sorted.kind === "first");
  const staying = finds.filter(({ sorted }) => sorted.kind !== "ready" && sorted.kind !== "first");
  const isTicked = ({ candidateId, sources }: ConnectionImportCandidate) =>
    ticks.get(candidateId) ?? sources.some(({ isOff }) => !isOff);
  const picked = ready.filter(({ candidate }) => isTicked(candidate));
  const tooMany = Math.max(0, picked.length - connectionLimits.maxConnections);
  const whyOff =
    picked.length === 0
      ? "Tick what should come in."
      : tooMany > 0
        ? `At most ${connectionLimits.maxConnections} can come in. Untick ${tooMany} first.`
        : null;
  const problems = review?.problems ?? [];

  const bringIn = async () => {
    setBringing(true);
    setNotice(null);
    const answer = await answerOf(
      window.zeke.bringInFromAgents(
        accountId,
        workspaceId,
        picked.map(({ candidate }) => candidate.candidateId),
      ),
      noAnswer.notSaved,
    );
    if (answer.status !== "done") {
      setBringing(false);
      setNotice("message" in answer ? answer.message : noAnswer.notSaved);
      return;
    }
    const added = answer.value.flatMap((one) =>
      one["_tag"] === "added" ? [one.connectionId] : [],
    );
    const refused = answer.value.flatMap((one) =>
      one["_tag"] === "refused"
        ? [{ reason: one.reason, name: nameIn(picked, one.candidateId) }]
        : [],
    );
    if (added.length > 0) {
      // Also if the person went back meanwhile.
      onBroughtIn({ connectionIds: added, refused: refused.map(({ name }) => name) });
      return;
    }
    if (!mounted.current) {
      return;
    }
    // Nothing came in, and most likely as something changed: here it is as it is now.
    const isReadAgain = await read();
    if (mounted.current) {
      setBringing(false);
      setNotice(
        refused.some(({ reason }) => reason === "limit_reached")
          ? "You have as many connections as Zeke can hold. Disconnect one first."
          : refused.every(({ reason }) => reason === "failed")
            ? noAnswer.notSaved
            : isReadAgain
              ? "Their settings changed meanwhile, so nothing came in. Here is how it is now."
              : "Their settings changed meanwhile, so nothing came in.",
      );
    }
  };

  return (
    <div className="flex flex-col gap-7">
      <div className="flex flex-col gap-4">
        <BackToConnections onBack={onBack} />
        <div className="flex flex-col gap-1">
          <h1
            ref={title}
            id={titleId}
            tabIndex={-1}
            className="font-display text-2xl font-bold outline-hidden"
          >
            Bring in tools you already use
          </h1>
          <p className="text-muted-foreground">
            {review === null
              ? "Zeke reads the settings of the agents on this computer. It starts nothing and changes nothing."
              : "Zeke read the settings of the agents on this computer. It started nothing and changed nothing."}
          </p>
        </div>
      </div>
      {error === null ? null : (
        <div className="flex flex-col items-start gap-3">
          <Notice text={error} />
          <Button
            variant="outline"
            onClick={() => {
              setError(null);
              void read();
            }}
          >
            Try again
          </Button>
        </div>
      )}
      {overviewError === null || !finds.some((find) => lacksOverview(find, overview)) ? null : (
        <div className="flex flex-col items-start gap-3">
          <Notice text={overviewError} />
          <Button variant="outline" onClick={onReadOverview}>
            Try again
          </Button>
        </div>
      )}
      {review === null ? <LoadingRows isGoing={error === null} /> : null}
      {review !== null && finds.length === 0 && problems.length === 0 ? (
        <RowsCard>
          <FactRow
            icon={CheckIcon}
            title="Nothing to bring in to your projects"
            detail="Your agents have no tools set up for them on this computer."
          />
        </RowsCard>
      ) : null}
      {ready.length === 0 ? null : (
        <ConnectionGroup title="Can come in">
          <RowsCard>
            <ul className="flex flex-col divide-y">
              {ready.map(({ candidate }) => (
                <ReadyRow
                  key={candidate.candidateId}
                  candidate={candidate}
                  projects={projects}
                  isTicked={isTicked(candidate)}
                  isDisabled={isBringing}
                  onTick={(next) =>
                    setTicks((current) => new Map(current).set(candidate.candidateId, next))
                  }
                />
              ))}
            </ul>
          </RowsCard>
          <p className="text-detail leading-5 text-muted-foreground">
            {["You check each command before it runs.", ...sameToolWords(ready)].join(" ")}
          </p>
        </ConnectionGroup>
      )}
      {needy.length === 0 ? null : (
        <ConnectionGroup title="Need something first">
          <RowsCard>
            <ul className="flex flex-col divide-y">
              {needy.map((find) => (
                <NeedyRow
                  key={find.candidate.candidateId}
                  {...find}
                  onlyIn={onlyInOf(find.candidate, projects)}
                  isDisabled={isBringing}
                  onAdd={onAdd}
                />
              ))}
            </ul>
          </RowsCard>
        </ConnectionGroup>
      )}
      {staying.length === 0 ? null : (
        <ConnectionGroup title="Stay where they are">
          <RowsCard>
            <ul className="flex flex-col divide-y">
              {staying.map((find) => (
                <StayingRow
                  key={find.candidate.candidateId}
                  {...find}
                  onlyIn={onlyInOf(find.candidate, projects)}
                  isDisabled={isBringing || lacksOverview(find, overview)}
                  onAdd={onAdd}
                  onConnectListed={onConnectListed}
                  onOpenConnection={onOpenConnection}
                />
              ))}
            </ul>
          </RowsCard>
        </ConnectionGroup>
      )}
      {problems.length === 0 ? null : (
        <ConnectionGroup title="Not read">
          <RowsCard>
            <ul className="flex flex-col divide-y">
              {problems.map((one) => (
                <li key={`${one.file} ${one.problem}`}>
                  <FactRow icon={TriangleAlertIcon} {...problemWords(one)} wrapsTitle>
                    {one.problem === "folder_moved" ? null : (
                      <Button
                        size="sm"
                        variant="outline"
                        aria-label={`Show ${one.file} in its folder`}
                        onClick={() => void showFile(one.file)}
                      >
                        Show file
                      </Button>
                    )}
                  </FactRow>
                </li>
              ))}
            </ul>
          </RowsCard>
          <Notice text={fileNotice} />
        </ConnectionGroup>
      )}
      {finds.length === 0 ? null : (
        <div className="flex flex-col gap-3">
          <p className="text-detail leading-5 text-muted-foreground">
            Your agents keep their own copies. An agent may then have the same tool twice, and
            Zeke’s rules hold only for Zeke’s.
          </p>
          <Notice text={notice} />
          {ready.length === 0 ? null : (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                disabled={whyOff !== null || isBringing}
                aria-busy={isBringing}
                aria-describedby={whyOff === null ? undefined : whyOffId}
                onClick={() => void bringIn()}
              >
                {picked.length === 1
                  ? "Check 1 command"
                  : picked.length === 0
                    ? "Check the commands"
                    : `Check ${picked.length} commands`}
              </Button>
              <Button variant="outline" disabled={isBringing} onClick={onBack}>
                Cancel
              </Button>
              {whyOff === null ? null : (
                <span id={whyOffId} className="pl-2 text-detail text-muted-foreground">
                  {whyOff}
                </span>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

const nameIn = (finds: ReadonlyArray<Find>, candidateId: string): string =>
  finds.find(({ candidate }) => candidate.candidateId === candidateId)?.candidate.name ?? "";

/**
 * Connecting one that Zeke lists starts from what the list says of it, and the page of one that is
 * connected shows what the overview has.
 */
const lacksOverview = (
  { candidate, sorted }: Find,
  overview: ConnectionsOverview | undefined,
): boolean =>
  sorted.kind === "app"
    ? candidate.appId !== null && overview === undefined
    : sorted.kind === "connected" &&
      overview?.connections.some((one) => one.connectionId === sorted.connectionId) !== true;

/** Why a tool that several agents have shows once. */
const sameToolWords = (ready: ReadonlyArray<Find>): ReadonlyArray<string> => {
  const shared = ready.flatMap(({ candidate: { name, sources } }) => {
    const agents = [...new Set(sources.map(({ provider }) => studioProviderLabels[provider]))];
    return agents.length < 2 ? [] : [{ name, agents }];
  });
  const [first, ...others] = shared;
  return first === undefined
    ? []
    : others.length === 0
      ? [`${first.name} is the same tool in ${listWords(first.agents)}, so it comes in once.`]
      : [
          `${listWords(shared.map(({ name }) => name))} are in more than one agent, and come in once.`,
        ];
};

function From({ candidate }: { candidate: ConnectionImportCandidate }) {
  return (
    <span className="w-28 shrink-0 text-detail text-muted-foreground min-[1200px]:w-42.5">
      {fromWords(candidate)}
    </span>
  );
}

function ReadyRow({
  candidate,
  projects,
  isTicked,
  isDisabled,
  onTick,
}: {
  candidate: ConnectionImportCandidate;
  projects: ReadonlyArray<ConnectionProject>;
  isTicked: boolean;
  isDisabled: boolean;
  onTick: (isTicked: boolean) => void;
}) {
  const id = useId();
  return (
    <li>
      <label className="flex items-center gap-3 py-3.5">
        <Checkbox
          checked={isTicked}
          disabled={isDisabled}
          onCheckedChange={(next) => onTick(next === true)}
          aria-labelledby={`${id}-name`}
          aria-describedby={`${id}-more`}
        />
        <RowWords
          title={candidate.name}
          titleId={`${id}-name`}
          detail={fileLine(toolLine(candidate, projects), filesWords(candidate))}
          detailId={`${id}-more`}
          wraps
        />
        <From candidate={candidate} />
      </label>
    </li>
  );
}

function NeedyRow({
  candidate,
  sorted,
  onlyIn,
  isDisabled,
  onAdd,
}: Find & {
  onlyIn: OnlyIn | null;
  isDisabled: boolean;
  onAdd: (start: AddStart) => void;
}) {
  if (sorted.kind !== "first") {
    return null;
  }
  const { candidateId, name } = candidate;
  const { needs, detail } = sorted;
  const label =
    needs === "version" ? "Pick a version" : needs === "address" ? "Add its link" : "Fill it in";
  const draft = draftOf(candidate);
  return (
    <li>
      <FactRow
        icon={needs === "version" ? RefreshCwIcon : LockIcon}
        title={name}
        detail={fileLine(withOnlyIn(detail, onlyIn), filesWords(candidate, true))}
      >
        <Button
          size="sm"
          variant="outline"
          disabled={isDisabled}
          aria-label={`${label}: ${name}`}
          onClick={() =>
            onAdd(
              draft === null
                ? { way: "link", link: "", candidateId, onlyIn }
                : {
                    way: "computer",
                    draft,
                    candidateId,
                    onlyIn,
                    leftOut: leftOutWords(candidate),
                  },
            )
          }
        >
          {label}
        </Button>
      </FactRow>
    </li>
  );
}

function StayingRow({
  candidate,
  sorted,
  onlyIn,
  isDisabled,
  onAdd,
  onConnectListed,
  onOpenConnection,
}: Find & {
  onlyIn: OnlyIn | null;
  isDisabled: boolean;
  onAdd: (start: AddStart) => void;
  onConnectListed: (
    app: { readonly appId: string; readonly isReadOnly: boolean },
    opener: HTMLElement,
    from: FromSetup,
  ) => void;
  onOpenConnection: (connectionId: string) => void;
}) {
  const { candidateId, name, appId, isReadOnly, server } = candidate;
  const row = (icon: typeof XIcon, detail: string, end: ReactNode, namesAgent: boolean) => (
    <li>
      <FactRow
        icon={icon}
        title={name}
        detail={fileLine(detail, filesWords(candidate, namesAgent || undefined))}
      >
        {end}
      </FactRow>
    </li>
  );
  switch (sorted.kind) {
    case "app":
      return row(
        GlobeIcon,
        withOnlyIn(sorted.detail, onlyIn),
        <Button
          size="sm"
          variant="outline"
          disabled={isDisabled}
          aria-label={`Connect ${name}`}
          onClick={(event) => {
            if (appId !== null) {
              onConnectListed({ appId, isReadOnly }, event.currentTarget, { candidateId, onlyIn });
            } else if (server["_tag"] === "remote") {
              onAdd({ way: "link", link: server.url ?? "", candidateId, onlyIn });
            }
          }}
        >
          Connect
        </Button>,
        true,
      );
    case "connected":
      return row(
        CheckIcon,
        sorted.detail,
        <Button
          size="sm"
          variant="outline"
          disabled={isDisabled}
          aria-label={`Open ${name}`}
          onClick={() => onOpenConnection(sorted.connectionId)}
        >
          Open
        </Button>,
        true,
      );
    case "blocked":
      return row(XIcon, sorted.detail, <From candidate={candidate} />, false);
    case "ready":
    case "first":
      return null;
  }
  return sorted satisfies never;
}
