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
import { connectedOnWords, usedWords } from "../../lib/connectedAgentWords.ts";
import { answerOf, noAnswer } from "../../lib/connectionAnswers.ts";
import { groupTitles, toolCountWords } from "../../lib/connectionWords.ts";
import {
  type ConnectionChanges,
  useConnectionChanges,
  useLeaveOnceSaved,
} from "../../lib/useConnectionChanges.ts";
import type { ConnectionsScope } from "../../lib/useConnections.ts";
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
import {
  ConnectionWorkspacesDialog,
  type WorkspaceChoice,
} from "./connection-workspaces-dialog.tsx";
import { NewTools } from "./new-tools.tsx";
import { SavingStatus } from "./saving-status.tsx";
import { ToolList } from "./tool-list.tsx";

/** How many of a group's tools show before "Show more"; and of an app without groups. */
const firstInGroup = 3;
const firstTools = 20;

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
 * and what agents did.
 */
export function ConnectionPage(props: PageProps) {
  const { summary, scope, readAt, titleId, title, onBack, onOpenThread, onEnded } = props;
  const { accountId, workspaceId } = scope;
  const { connectionId, name } = summary;
  const [connection, setConnection] = useState<ConnectionEncoded | undefined>(undefined);
  const [tab, setTab] = useState<"access" | "activity">("access");
  const [readError, setReadError] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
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
      onEnded(`${name} is disconnected.`);
    }
    return null;
  };

  const onSaved = useCallback((saved: ConnectionEncoded) => {
    latest.current += 1;
    setConnection(saved);
    setReadError(null);
  }, []);

  return (
    <Tabs value={tab} onValueChange={(next) => setTab(next ?? "access")} className="gap-7">
      <div className="flex flex-col gap-4">
        <div className="flex items-center gap-3">
          <BackToConnections onBack={() => void leave()} />
          <SavingStatus waiting={waiting} />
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
              {[summary.host, summary.accountLabel, usedWords(summary.lastUsedAt, readAt)]
                .filter((words) => words !== null)
                .join(" · ")}
            </p>
          </div>
          <Button
            variant="outline"
            onClick={() =>
              setConfirmation({
                title: `Disconnect ${name}?`,
                description: `Zeke removes your sign-in from this computer, and Studio agents lose access now. What they already made stays in ${name}.`,
                body: (
                  <p className="text-detail text-muted-foreground">
                    If you added {name} to Claude Code yourself, that stays connected.
                  </p>
                ),
                confirmLabel: "Disconnect",
                onConfirm: disconnect,
              })
            }
          >
            Disconnect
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
          <NotRead error={readError} onTryAgain={load} />
        ) : (
          <Choices
            {...props}
            connection={connection}
            savedRef={choices}
            onNotice={setRefusal}
            readError={readError}
            read={read}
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
  connection,
  savedRef,
  onNotice,
  onRefusedLate,
  readError,
  read,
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
  const { shown, notice, change, setGroup, setTool, saved, save, say, inTurn } =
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

  // In turn with the changes, so what is read is never older than one of them.
  const reread = useCallback(() => inTurn(read).then(onRead), [inTurn, read, onRead]);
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
  const tools = shown.tools.filter((tool) => !reviewing.has(tool.name) || tool.isUnusable);

  const saveWorkspaces = (workspaceIds: ReadonlyArray<string>) =>
    save(() =>
      window.zeke.setConnectionWorkspaces(accountId, workspaceId, connectionId, workspaceIds),
    );
  const worksIn = workspaces.filter((one) => shown.workspaceIds.includes(one.id));
  return (
    <>
      <NotRead error={readError} onTryAgain={reread} />
      <Notice text={notice} />
      {shown.status === "signed_out" || shown.status === "unreachable" ? (
        <Trouble connection={shown} onSignIn={onSignIn} onTried={reread} scope={scope} />
      ) : null}
      {newTools.length === 0 ? null : (
        <NewTools connection={shown} tools={newTools} kinds={reviewing} onChoose={setTool} />
      )}

      <ConnectionGroup title="What agents may do">
        {shown.tools.length === 0 ? (
          <p className="text-muted-foreground">This app has nothing for agents to use.</p>
        ) : shown.appId === null ? (
          <>
            {tools.length === 0 ? null : (
              <RowsCard>
                <ToolList
                  tools={tools}
                  first={firstTools}
                  ruleOf={(tool) => connectionRuleOf(shown.rules, tool)}
                  onChoose={setTool}
                />
              </RowsCard>
            )}
            <p className="text-detail leading-5 text-muted-foreground">
              This list comes from the app itself, and Zeke hasn’t checked it.
            </p>
          </>
        ) : (
          <>
            <RowsCard>
              {connectionToolGroups.map((group) => (
                <GroupRules
                  key={group}
                  group={group}
                  rules={shown.rules}
                  // Those just looked at too: the group's rule takes the place of theirs. One that
                  // still waits stays blocked whatever the rule.
                  tools={shown.tools.filter((tool) => tool.group === group && !isWaitingTool(tool))}
                  onGroup={setGroup}
                  onTool={setTool}
                />
              ))}
            </RowsCard>
            <p className="text-detail leading-5 text-muted-foreground">
              Every listed app uses these three groups. Zeke decides which group each tool belongs
              in.
            </p>
          </>
        )}
      </ConnectionGroup>

      <ConnectionGroup title="Where it works">
        <RowsCard>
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
          <SwitchRow
            id={`${baseId}-new`}
            title="On in new threads"
            detail="You can still turn it off in any one thread"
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

      <ConnectionWorkspacesDialog
        open={choosesWorkspaces}
        name={name}
        workspaces={workspaces}
        chosen={shown.workspaceIds}
        onOpenChange={setChoosesWorkspaces}
        onSave={saveWorkspaces}
        onRefusedUnseen={say}
      />
    </>
  );
}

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
  onGroup,
  onTool,
}: {
  group: ConnectionToolGroup;
  rules: ConnectionEncoded["rules"];
  tools: ReadonlyArray<ConnectionToolEncoded>;
  onGroup: (group: ConnectionToolGroup, rule: ConnectionAccessRule) => void;
  onTool: (tool: ConnectionToolEncoded, rule: ConnectionAccessRule) => void;
}) {
  const [isOpen, setOpen] = useState(false);
  const listId = useId();
  const access = groupAccessOf({ rules, tools }, group);
  if (tools.length === 0) {
    return null;
  }
  const count = toolCountWords(tools.length);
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
