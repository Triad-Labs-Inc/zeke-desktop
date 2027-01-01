import {
  type ConnectionAccessRule,
  connectionRuleOf,
  type ConnectionToolGroup,
  connectionToolGroups,
} from "@zeke/shared/connectionRules";
import { LogOutIcon, TriangleAlertIcon } from "lucide-react";
import {
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import type {
  ConnectionEncoded,
  ConnectionsAnswer,
  ConnectionSummary,
  ConnectionToolEncoded,
} from "../../../connectionsIpc.ts";
import { groupAccessOf, isWaitingTool } from "../../../connectionSummary.ts";
import type { LocalServerDetails } from "../../../localServersIpc.ts";
import { connectedOnWords, usedWords } from "../../lib/connectedAgentWords.ts";
import { answerOf, noAnswer } from "../../lib/connectionAnswers.ts";
import { groupTitles, placeOf, toolCountWords } from "../../lib/connectionWords.ts";
import { withHiddenShown } from "../../lib/shownText.ts";
import {
  type ConnectionChanges,
  useConnectionChanges,
  useLeaveOnceSaved,
} from "../../lib/useConnectionChanges.ts";
import { projectsWords } from "../../lib/localServerWords.ts";
import { useConnectionProjects } from "../../lib/useConnectionProjects.ts";
import type { ConnectionsScope } from "../../lib/useConnections.ts";
import { useLocalServerDetails } from "../../lib/useLocalServerDetails.ts";
import { useMounted } from "../../lib/useMounted.ts";
import { useTryAgain } from "../../lib/useTryAgain.ts";
import { ConfirmDialog, type Confirmation } from "../confirm-dialog.tsx";
import { Notice } from "../notice.tsx";
import { Button } from "../ui/button.tsx";
import { Switch } from "../ui/switch.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/tabs.tsx";
import { AccessPicker } from "./access-picker.tsx";
import { ConnectionActivity } from "./connection-activity.tsx";
import { ConnectionMark } from "./connection-mark.tsx";
import {
  BackToConnections,
  ConnectionGroup,
  FactRow,
  RowsCard,
  RowWords,
  UnfoldingWords,
} from "./connection-parts.tsx";
import { ConnectionProjectsDialog } from "./connection-projects-dialog.tsx";
import {
  ConnectionWorkspacesDialog,
  type WorkspaceChoice,
} from "./connection-workspaces-dialog.tsx";
import { LocalNeeds } from "./local-connection.tsx";
import { ChangeLocalServer } from "./local-server-form.tsx";
import { NewTools } from "./new-tools.tsx";
import { OwnCopies } from "./own-copies.tsx";
import { SavingStatus } from "./saving-status.tsx";
import { ToolList } from "./tool-list.tsx";

/** How many of a group's tools show before "Show more". */
const firstInGroup = 3;

interface PageProps {
  readonly summary: ConnectionSummary;
  readonly scope: ConnectionsScope;
  /** The account's workspaces, to choose from. */
  readonly workspaces: ReadonlyArray<WorkspaceChoice>;
  /** When main last said how the connections are: this one is then read again. */
  readonly readAt: number;
  readonly titleId: string;
  readonly title: RefObject<HTMLHeadingElement | null>;
  /** Main refused a change after this page was left. */
  readonly onRefusedLate: (app: string, message: string) => void;
  /** Signs in again, also with another account. */
  readonly onSignIn: (opener: HTMLElement) => void;
  readonly onBack: () => void;
  readonly onOpenThread: (chatId: string) => void;
  /** It is not connected any more; `message` says so. */
  readonly onEnded: (message: string) => void;
}

/**
 * One connected app (boards 7 and 8): what agents may do there, where it works and its account,
 * and what agents did. A tool on this computer (board b10M) has its command instead of an account.
 */
export function ConnectionPage(props: PageProps) {
  const { summary, scope, readAt, titleId, title, onBack, onOpenThread, onEnded } = props;
  const { accountId, workspaceId } = scope;
  const { connectionId, name } = summary;
  const [connection, setConnection] = useState<ConnectionEncoded | undefined>(undefined);
  const [tab, setTab] = useState<"access" | "activity">("access");
  const [readError, setReadError] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [isEditing, setEditing] = useState(false);
  const local = useLocalServerDetails(scope, summary.isLocal ? connectionId : null, readAt);
  const mounted = useMounted();

  const ended = useCallback(() => onEnded(`${name} is not connected any more.`), [name, onEnded]);
  const show = useCallback(
    (answer: ConnectionsAnswer<ConnectionEncoded>) => {
      if (!mounted.current) {
        return;
      }
      if (answer.status === "done") {
        setConnection(answer.value);
        setReadError(null);
      } else if (answer.status === "error") {
        setReadError(answer.message);
      } else {
        ended();
      }
    },
    [ended, mounted],
  );
  const read = useCallback(
    () =>
      answerOf(
        window.zeke.readConnection(accountId, workspaceId, connectionId),
        noAnswer.notLoaded,
      ),
    [accountId, workspaceId, connectionId],
  );
  /** Goes up with each read from here and with all that is shown since, so a late read is none. */
  const latest = useRef(0);
  const load = useCallback(async () => {
    latest.current += 1;
    const asked = latest.current;
    const answer = await read();
    if (latest.current === asked) {
      show(answer);
    }
  }, [read, show]);
  useEffect(() => void load(), [load]);
  const onRead = useCallback(
    (answer: ConnectionsAnswer<ConnectionEncoded>) => {
      latest.current += 1;
      show(answer);
    },
    [show],
  );

  /** Why the last change was refused, for when it shows on a tab that is not open. */
  const [refusal, setRefusal] = useState<string | null>(null);
  const choices = useRef<ConnectionChanges["saved"] | null>(null);
  const allSaved = useCallback(() => {
    const wait = choices.current?.() ?? null;
    return (
      wait?.then((wereKept) => {
        // Why it was not shows there.
        if (!wereKept) {
          setTab("access");
        }
        return wereKept;
      }) ?? null
    );
  }, []);
  const { waiting, leave } = useLeaveOnceSaved(allSaved, onBack);
  const startEditing = useCallback(() => setEditing(true), []);
  const { waiting: waitingToEdit, leave: edit } = useLeaveOnceSaved(allSaved, startEditing);

  const disconnect = async (): Promise<string | null> => {
    const answer = await answerOf(
      window.zeke.disconnectConnection(accountId, workspaceId, connectionId),
      noAnswer.notSaved,
    );
    if ("message" in answer) {
      if (!mounted.current) {
        props.onRefusedLate(name, answer.message);
      }
      return answer.message;
    }
    // By now this may be the page of another one, which is not to be closed.
    if (mounted.current) {
      onEnded(summary.isLocal ? `${name} is removed.` : `${name} is disconnected.`);
    }
    return null;
  };

  const onSaved = useCallback((saved: ConnectionEncoded) => {
    latest.current += 1;
    setConnection(saved);
    setReadError(null);
  }, []);

  // The page is another one then, and the focus with it.
  const wasEditing = useRef(false);
  useEffect(() => {
    if (wasEditing.current && !isEditing) {
      title.current?.focus();
    }
    wasEditing.current = isEditing;
  }, [isEditing, title]);
  const reloadLocal = local.reload;
  const readAll = useCallback(async () => {
    await Promise.all([load(), reloadLocal()]);
  }, [load, reloadLocal]);
  if (isEditing && local.details !== undefined) {
    return (
      <ChangeLocalServer
        scope={scope}
        connectionId={connectionId}
        draft={local.details.draft}
        titleId={titleId}
        title={title}
        onTrusted={(changed) => {
          onSaved(changed);
          setEditing(false);
          void reloadLocal();
        }}
        onBack={() => {
          setEditing(false);
          // Nothing here heard of what changed meanwhile.
          void load();
        }}
      />
    );
  }
  const error = readError ?? local.error;

  return (
    <Tabs value={tab} onValueChange={(next) => setTab(next ?? "access")} className="gap-7">
      <div className="flex flex-col gap-4">
        <div className="flex items-center gap-3">
          <BackToConnections onBack={() => void leave()} />
          <SavingStatus waiting={waiting ?? waitingToEdit} />
        </div>
        <div className="flex items-center gap-3.5">
          <ConnectionMark appId={summary.appId} size="page" />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <h1
              ref={title}
              id={titleId}
              tabIndex={-1}
              className="truncate font-display text-2xl font-bold outline-hidden"
            >
              {name}
            </h1>
            <p className="truncate text-detail leading-5 text-muted-foreground">
              {[
                placeOf(summary),
                summary.accountLabel,
                summary.isLocal
                  ? localStateWords(summary, local.details, readAt)
                  : usedWords(summary.lastUsedAt, readAt),
              ]
                .filter((words) => words !== null)
                .join(" · ")}
            </p>
          </div>
          <Button
            variant="outline"
            onClick={() =>
              setConfirmation(
                summary.isLocal
                  ? {
                      title: `Remove ${name}?`,
                      description:
                        "Zeke stops it, and forgets its command and the values you typed. Studio agents lose it now. The program itself stays on this computer.",
                      confirmLabel: "Remove",
                      onConfirm: disconnect,
                    }
                  : {
                      title: `Disconnect ${name}?`,
                      description: `Zeke removes your sign-in from this computer, and Studio agents lose access now. What they already made stays in ${name}.`,
                      body: (
                        <p className="text-detail text-muted-foreground">
                          If you added {name} to Claude Code yourself, that stays connected.
                        </p>
                      ),
                      confirmLabel: "Disconnect",
                      onConfirm: disconnect,
                    },
              )
            }
          >
            {summary.isLocal ? "Remove" : "Disconnect"}
          </Button>
        </div>
        <TabsList aria-label={name} className="border-b">
          <TabsTrigger value="access" className="-mb-px">
            Access
          </TabsTrigger>
          <TabsTrigger value="activity" className="-mb-px">
            Activity
          </TabsTrigger>
        </TabsList>
      </div>
      {tab === "access" ? null : <Notice text={refusal} />}
      {/* Kept, or what is still being saved there would have nobody to answer to. */}
      <TabsContent value="access" keepMounted className="flex flex-col gap-7 data-hidden:hidden">
        {connection === undefined ? (
          <NotRead error={error} onTryAgain={readAll} />
        ) : (
          <Choices
            {...props}
            connection={connection}
            savedRef={choices}
            onNotice={setRefusal}
            local={local.details}
            readError={error}
            read={read}
            reloadLocal={reloadLocal}
            onEdit={() => void edit()}
            onBack={() => void leave()}
            onSaved={onSaved}
            onRead={onRead}
            onGone={ended}
          />
        )}
      </TabsContent>
      <TabsContent value="activity">
        {tab === "activity" ? (
          <ConnectionActivity
            summary={summary}
            scope={scope}
            title={title}
            onOpenThread={onOpenThread}
            onGone={ended}
          />
        ) : null}
      </TabsContent>
      <ConfirmDialog confirmation={confirmation} onClose={() => setConfirmation(null)} />
    </Tabs>
  );
}

/** Why the page could not be read, or is older than it should be. */
function NotRead({
  error,
  onTryAgain,
}: {
  error: string | null;
  /** The button waits for it, so it can't be pressed twice. */
  onTryAgain: () => Promise<void>;
}) {
  return error === null ? null : (
    <div className="flex flex-col items-start gap-3">
      <Notice text={error} />
      <Button variant="outline" onClick={onTryAgain}>
        Try again
      </Button>
    </div>
  );
}

function Choices({
  scope,
  workspaces,
  readAt,
  title,
  onSignIn,
  onBack,
  connection,
  savedRef,
  onNotice,
  onRefusedLate,
  readError,
  local,
  read,
  reloadLocal,
  onEdit,
  onSaved,
  onRead,
  onGone,
}: PageProps & {
  connection: ConnectionEncoded;
  /** Filled with what Back waits for. */
  savedRef: RefObject<ConnectionChanges["saved"] | null>;
  /** Told what its notice says. */
  onNotice: (notice: string | null) => void;
  readError: string | null;
  /** Of a tool on this computer, once read. */
  local: LocalServerDetails | undefined;
  reloadLocal: () => Promise<void>;
  onEdit: () => void;
  read: () => Promise<ConnectionsAnswer<ConnectionEncoded>>;
  onSaved: (connection: ConnectionEncoded) => void;
  onRead: (answer: ConnectionsAnswer<ConnectionEncoded>) => void;
  onGone: () => void;
}) {
  const { accountId, workspaceId } = scope;
  const { connectionId, name } = connection;
  const refusedLate = useCallback(
    (message: string) => onRefusedLate(name, message),
    [onRefusedLate, name],
  );
  const { shown, notice, change, setGroup, setTool, saved, save, act, say, inTurn } =
    useConnectionChanges({
      scope,
      connection,
      onSaved,
      onEnded: onGone,
      onRefusedLate: refusedLate,
    });
  useImperativeHandle(savedRef, () => saved, [saved]);
  useEffect(() => onNotice(notice), [notice, onNotice]);
  const baseId = useId();
  const [choosesWorkspaces, setChoosesWorkspaces] = useState(false);
  const [choosesProjects, setChoosesProjects] = useState(false);
  const isLocal = shown.server["_tag"] === "local";
  const {
    projects,
    error: projectsError,
    reload: reloadProjects,
  } = useConnectionProjects(scope, readAt);

  // In turn with the changes, so what is read is never older than one of them.
  const reread = useCallback(() => inTurn(read).then(onRead), [inTurn, read, onRead]);
  const rereadAll = async () => {
    await Promise.all([reread(), reloadLocal()]);
  };
  const shownAt = useRef(readAt);
  useEffect(() => {
    if (shownAt.current !== readAt) {
      shownAt.current = readAt;
      void reread();
    }
  }, [readAt, reread]);

  // A refusal can take away the row that had the focus.
  useEffect(() => {
    if (notice !== null && document.activeElement === document.body) {
      title.current?.focus();
    }
  }, [notice, title]);

  // A tool stays under "New" once looked at, until the page is left: a row that
  // went to its group at the first press would take the focus with it.
  const [reviewing, setReviewing] = useState<ReadonlyMap<string, "new" | "changed">>(new Map());
  const waiting = shown.tools
    .filter(isWaitingTool)
    .flatMap(({ name: tool, state }) => (state === "known" ? [] : [[tool, state] as const]));
  if (waiting.some(([tool, state]) => reviewing.get(tool) !== state)) {
    setReviewing(new Map([...reviewing, ...waiting]));
  }
  const newTools = shown.tools.filter((tool) => reviewing.has(tool.name) && !tool.isUnusable);
  const otherReviewed = shown.otherReviewedTools ?? [];
  const hasKnownTools =
    shown.tools.some((tool) => !isWaitingTool(tool)) || otherReviewed.length > 0;

  const saveWorkspaces = (workspaceIds: ReadonlyArray<string>) =>
    save(() =>
      window.zeke.setConnectionWorkspaces(accountId, workspaceId, connectionId, workspaceIds),
    );
  const saveProjects = (projectIds: ReadonlyArray<string> | null) =>
    save(() => window.zeke.setConnectionProjects(accountId, workspaceId, connectionId, projectIds));
  const worksHere = shown.workspaceIds.includes(workspaceId);
  const projectNames =
    shown.projectIds === null
      ? null
      : (projects ?? []).flatMap(({ projectId, name: project }) =>
          shown.projectIds?.includes(projectId) === true ? [project] : [],
        );
  const worksIn = workspaces.filter((one) => shown.workspaceIds.includes(one.id));
  return (
    <>
      <NotRead error={readError} onTryAgain={rereadAll} />
      <Notice text={notice} />
      {isLocal ? (
        local === undefined ? null : (
          <LocalNeeds
            scope={scope}
            connection={shown}
            details={local}
            now={readAt}
            onEdit={onEdit}
            onLeave={onBack}
            onActed={rereadAll}
            projects={projects}
            act={act}
            say={say}
            title={title}
          />
        )
      ) : shown.status === "signed_out" || shown.status === "unreachable" ? (
        <Trouble connection={shown} onSignIn={onSignIn} onTried={reread} scope={scope} />
      ) : null}
      {newTools.length === 0 ? null : (
        <NewTools connection={shown} tools={newTools} kinds={reviewing} onChoose={setTool} />
      )}

      <ConnectionGroup title="What agents may do">
        {shown.tools.length === 0 && otherReviewed.length === 0 ? (
          <p className="text-muted-foreground">
            {!isLocal
              ? "This app has nothing for agents to use."
              : local?.hasListed === true &&
                  !local.isStarting &&
                  local.trouble === null &&
                  local.untrusted === null
                ? "This tool has nothing for agents to use."
                : "Its tools show here once it has started."}
          </p>
        ) : (
          <>
            {!hasKnownTools ? null : (
              <RowsCard>
                {connectionToolGroups.map((group) => (
                  <GroupRules
                    key={group}
                    group={group}
                    rules={shown.rules}
                    // Those just looked at too: the group's rule takes the place of theirs. One
                    // that still waits stays blocked whatever the rule.
                    tools={shown.tools.filter(
                      (tool) => tool.group === group && !isWaitingTool(tool),
                    )}
                    otherTools={otherReviewed.filter((tool) => tool.group === group)}
                    onGroup={setGroup}
                    onTool={setTool}
                  />
                ))}
              </RowsCard>
            )}
            <p className="text-detail leading-5 text-muted-foreground">
              {local?.untrusted
                ? "These choices stay. Tools that are new or changed start blocked."
                : isLocal
                  ? "Grouped by what this tool says each action does. Actions without a label go under Delete."
                  : "Grouped by what this app says each tool does. Tools without a label go under Delete."}
            </p>
          </>
        )}
      </ConnectionGroup>

      <ConnectionGroup title="Where it works">
        <RowsCard>
          {isLocal ? null : (
            <div className="flex items-center gap-3 py-3.5">
              <RowWords
                title="Workspaces"
                detail={
                  worksIn.length === 0
                    ? "None"
                    : worksIn.map((workspace) => workspace.name).join(", ")
                }
                wraps
              />
              <Button
                variant="outline"
                aria-label="Change workspaces"
                onClick={() => setChoosesWorkspaces(true)}
              >
                Change
              </Button>
            </div>
          )}
          {isLocal || worksHere ? (
            <div className="flex items-center gap-3 py-3.5">
              <RowWords
                title="Projects"
                detail={
                  projectsError ??
                  (!worksHere
                    ? "Not used in this workspace"
                    : projects === undefined && shown.projectIds !== null
                      ? "…"
                      : projectsWords(projectNames))
                }
                wraps
              />
              <Button
                variant="outline"
                aria-label={
                  projectsError === null ? "Change projects" : "Try again to load projects"
                }
                disabled={projects === undefined && projectsError === null}
                onClick={projectsError === null ? () => setChoosesProjects(true) : reloadProjects}
              >
                {projectsError === null ? "Change" : "Try again"}
              </Button>
            </div>
          ) : null}
          {isLocal ? (
            <div className="flex items-center gap-3 py-3.5">
              <RowWords
                title="Command"
                detail={local === undefined ? "…" : withHiddenShown(local.draft.commandLine)}
                wraps
              />
              <Button
                variant="outline"
                aria-label="Edit the command"
                disabled={local === undefined}
                onClick={onEdit}
              >
                Edit
              </Button>
            </div>
          ) : null}
          <SwitchRow
            id={`${baseId}-new`}
            title="On in new threads"
            detail={
              projectNames === null
                ? "You can still turn it off in any one thread"
                : "In the projects above. You can still turn it off in any one thread."
            }
            isOn={shown.isOnInNewThreads}
            onChange={(isOn) =>
              void change(
                (current) => ({ ...current, isOnInNewThreads: isOn }),
                () =>
                  window.zeke.setConnectionOnInNewThreads(
                    accountId,
                    workspaceId,
                    connectionId,
                    isOn,
                  ),
              )
            }
          />
          <SwitchRow
            id={`${baseId}-asks`}
            title="Still ask in Full access"
            detail="When off, agents go ahead where you chose Ask. Blocked tools stay blocked."
            isOn={shown.stillAsksInFullAccess}
            onChange={(isOn) =>
              void change(
                (current) => ({ ...current, stillAsksInFullAccess: isOn }),
                () =>
                  window.zeke.setConnectionStillAsks(accountId, workspaceId, connectionId, isOn),
              )
            }
          />
        </RowsCard>
      </ConnectionGroup>

      {isLocal ? null : (
        <ConnectionGroup title="Account">
          <RowsCard>
            <div className="flex items-center gap-3 py-3.5">
              <RowWords
                title={shown.accountLabel ?? "Signed in"}
                detail={`${connectedOnWords(shown.connectedAt, readAt)}, from this computer`}
              />
              <Button variant="outline" onClick={(event) => onSignIn(event.currentTarget)}>
                Switch account
              </Button>
            </div>
          </RowsCard>
        </ConnectionGroup>
      )}

      <OwnCopies
        scope={scope}
        connectionId={connectionId}
        name={name}
        worksHere={worksHere}
        readAt={readAt}
      />

      <ConnectionWorkspacesDialog
        open={choosesWorkspaces}
        name={name}
        workspaces={workspaces}
        chosen={shown.workspaceIds}
        onOpenChange={setChoosesWorkspaces}
        onSave={saveWorkspaces}
        onRefusedUnseen={say}
      />
      <ConnectionProjectsDialog
        open={choosesProjects}
        name={name}
        projects={projects ?? []}
        chosen={worksHere ? shown.projectIds : []}
        onOpenChange={setChoosesProjects}
        onSave={saveProjects}
        onRefusedUnseen={say}
      />
    </>
  );
}

/** What a tool on this computer does now, in a word or two. */
const localStateWords = (
  { status, lastUsedAt }: ConnectionSummary,
  details: LocalServerDetails | undefined,
  now: number,
): string =>
  details?.isStarting === true
    ? "starting"
    : status === "ready" && details?.hasListed !== false
      ? usedWords(lastUsedAt, now)
      : "stopped";

/** Why agents can't use it now, and what helps. */
function Trouble({
  connection,
  scope,
  onSignIn,
  onTried,
}: {
  connection: ConnectionEncoded;
  scope: ConnectionsScope;
  onSignIn: (opener: HTMLElement) => void;
  /** Main tried to reach the app again. */
  onTried: () => Promise<void>;
}) {
  const { status, name } = connection;
  const { isTrying, notice, tryAgain } = useTryAgain({ scope, connection, onTried });
  return (
    <RowsCard className="border-control-border">
      {status === "signed_out" ? (
        <FactRow
          icon={LogOutIcon}
          title={`Signed out of ${name}`}
          detail="Agents can’t use it until you sign in."
        >
          <Button onClick={(event) => onSignIn(event.currentTarget)}>Sign in</Button>
        </FactRow>
      ) : (
        <FactRow
          icon={TriangleAlertIcon}
          title={`${name} didn’t answer`}
          detail={
            notice === null ? (
              "You may need your company network."
            ) : (
              <span role="alert">{notice}</span>
            )
          }
        >
          <Button variant="outline" disabled={isTrying} onClick={() => void tryAgain()}>
            Try again
          </Button>
        </FactRow>
      )}
    </RowsCard>
  );
}

function GroupRules({
  group,
  rules,
  tools,
  otherTools,
  onGroup,
  onTool,
}: {
  group: ConnectionToolGroup;
  rules: ConnectionEncoded["rules"];
  tools: ReadonlyArray<ConnectionToolEncoded>;
  otherTools: ReadonlyArray<{ readonly name: string; readonly group: ConnectionToolGroup }>;
  onGroup: (group: ConnectionToolGroup, rule: ConnectionAccessRule) => void;
  onTool: (tool: ConnectionToolEncoded, rule: ConnectionAccessRule) => void;
}) {
  const [isOpen, setOpen] = useState(false);
  const listId = useId();
  const access = groupAccessOf({ rules, tools, otherReviewedTools: otherTools }, group);
  const totalCount = tools.length + otherTools.length;
  if (totalCount === 0) {
    return null;
  }
  const count = toolCountWords(totalCount);
  if (tools.length === 0) {
    return (
      <div className="flex items-center gap-3 py-3.5">
        <RowWords
          title={groupTitles[group]}
          detail={
            access === "mixed"
              ? `${count} in other projects, set one by one`
              : `${count} in other projects`
          }
        />
        {access === "none" ? null : (
          <AccessPicker
            label={groupTitles[group]}
            value={access === "mixed" ? null : access}
            onChoose={(rule) => onGroup(group, rule)}
          />
        )}
      </div>
    );
  }
  return (
    <div>
      <div className="flex items-center gap-3 py-3.5">
        <UnfoldingWords
          isOpen={isOpen}
          controls={listId}
          onToggle={() => setOpen(!isOpen)}
          title={groupTitles[group]}
          detail={access === "mixed" ? `${count}, set one by one` : count}
        />
        {access === "none" ? null : (
          <AccessPicker
            label={groupTitles[group]}
            value={access === "mixed" ? null : access}
            onChoose={(rule) => onGroup(group, rule)}
          />
        )}
      </div>
      {isOpen ? (
        <ToolList
          id={listId}
          tools={tools}
          first={firstInGroup}
          ruleOf={(tool) => connectionRuleOf(rules, tool)}
          onChoose={onTool}
          isNested
        />
      ) : null}
    </div>
  );
}

function SwitchRow({
  id,
  title,
  detail,
  isOn,
  onChange,
}: {
  id: string;
  title: string;
  detail: string;
  isOn: boolean;
  onChange: (isOn: boolean) => void;
}) {
  return (
    <div className="flex items-center gap-3 py-3.5">
      <RowWords title={title} titleId={id} detail={detail} detailId={`${id}-more`} wraps />
      <Switch
        aria-labelledby={id}
        aria-describedby={`${id}-more`}
        checked={isOn}
        onCheckedChange={onChange}
      />
    </div>
  );
}
