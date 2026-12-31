import { ChevronLeftIcon } from "lucide-react";
import { type RefObject, useCallback, useEffect, useId, useRef, useState } from "react";
import type {
  ConnectedAgentDetailsEncoded,
  ConnectedAgentEncoded,
  ConnectedAgentsAnswer,
} from "../../../connectedAgentsIpc.ts";
import {
  connectedWords,
  notVerifiedWords,
  openDmWords,
  placesInFull,
  turnedOffWorkspaces,
  waitingWorkspaces,
} from "../../lib/connectedAgentWords.ts";
import type { ConnectedAgentsController } from "../../lib/useConnectedAgents.ts";
import { useMounted } from "../../lib/useMounted.ts";
import { useShownRefresh } from "../../lib/useShownRefresh.ts";
import { ConfirmDialog, type Confirmation } from "../confirm-dialog.tsx";
import { Notice } from "../notice.tsx";
import { SettingsCard, SettingsGroup, SettingsRow } from "../settings-rows.tsx";
import { Button } from "../ui/button.tsx";
import { Switch } from "../ui/switch.tsx";
import { AgentDmsDialog, type DmRow } from "./agent-dms-dialog.tsx";
import { AgentWorkspacesDialog, type SaveWorkspaces } from "./agent-workspaces-dialog.tsx";
import { ConnectedAgentMark } from "./connected-agent-mark.tsx";

type Dms = ConnectedAgentDetailsEncoded["dms"];

/**
 * One connected agent (board 7b): where it works, what it reads and does,
 * and disconnecting it.
 *
 * Its reads and changes run one after another, so an answer is never older
 * than the one before it. A switch shows what the person chose at once, and
 * goes back when the server refused.
 */
export function ConnectedAgentPage({
  agent,
  viewerId,
  controller,
  titleId,
  title,
  onBack,
  onEnded,
}: {
  agent: ConnectedAgentEncoded;
  viewerId: string;
  controller: ConnectedAgentsController;
  titleId: string;
  title: RefObject<HTMLHeadingElement | null>;
  onBack: () => void;
  /** It is not connected any more; `message` says so. */
  onEnded: (message: string) => void;
}) {
  const { accountId, reload, showChanged, showEnded } = controller;
  const { id: agentId, name } = agent;
  const baseId = useId();
  const mounted = useMounted();
  const [dms, setDms] = useState<Dms | undefined>(undefined);
  const [readError, setReadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  /** What each switch was last set to, until the server's answer to that is in. */
  const [wanted, setWanted] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [allowing, setAllowing] = useState(false);
  const [dialog, setDialog] = useState<"workspaces" | "dms" | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const inTurn = useCallback(<Value,>(call: () => Promise<Value>): Promise<Value> => {
    const next = queue.current.then(call);
    queue.current = next.catch(() => undefined);
    return next;
  }, []);

  /** Shows what a read answered; the agent as it is now, if it is still there. */
  const showRead = useCallback(
    (answer: ConnectedAgentsAnswer<ConnectedAgentDetailsEncoded>) => {
      if (!mounted.current) {
        return undefined;
      }
      setNow(Date.now());
      switch (answer.status) {
        case "done":
          showChanged(answer.value.agent);
          setDms(answer.value.dms);
          setReadError(null);
          return answer.value.agent;
        case "ended":
          showEnded(agentId);
          onEnded(`${name} is not connected any more.`);
          return undefined;
        case "off":
          void reload();
          return undefined;
        case "changed":
        case "error":
          setReadError(answer.message);
          return undefined;
      }
      return answer satisfies never;
    },
    [agentId, mounted, name, onEnded, reload, showChanged, showEnded],
  );
  const read = useCallback(
    (): Promise<ConnectedAgentEncoded | undefined> =>
      accountId === undefined
        ? Promise.resolve(undefined)
        : inTurn(() => window.zeke.readConnectedAgent(accountId, agentId)).then(showRead),
    [accountId, agentId, inTurn, showRead],
  );

  useEffect(() => {
    void read();
  }, [read]);
  useShownRefresh(read);

  /** `undefined` once a change is saved, else why not, having shown what is so now. */
  const settle = async <Value,>(
    answer: ConnectedAgentsAnswer<Value>,
    saved: (value: Value) => void,
  ): Promise<{ message: string; fresh?: ConnectedAgentEncoded | undefined } | undefined> => {
    if (!mounted.current) {
      return undefined;
    }
    switch (answer.status) {
      case "done":
        saved(answer.value);
        return undefined;
      case "ended":
        showEnded(agentId);
        onEnded(`${name} is not connected any more.`);
        return undefined;
      case "off":
        void reload();
        return undefined;
      case "changed":
        return { message: answer.message, fresh: await read() };
      case "error":
        return { message: answer.message };
    }
    return answer satisfies never;
  };

  const turns = useRef(new Map<string, number>());
  const flip = async <Value,>(
    key: string,
    on: boolean,
    call: (account: string) => Promise<ConnectedAgentsAnswer<Value>>,
    saved: (value: Value) => void,
  ) => {
    if (accountId === undefined) {
      return;
    }
    const turn = (turns.current.get(key) ?? 0) + 1;
    turns.current.set(key, turn);
    setNotice(null);
    setWanted((current) => new Map(current).set(key, on));
    const refused = await settle(await inTurn(() => call(accountId)), saved);
    if (!mounted.current) {
      return;
    }
    if (refused !== undefined) {
      setNotice(refused.message);
    }
    if (turns.current.get(key) === turn) {
      setWanted((current) => {
        const next = new Map(current);
        next.delete(key);
        return next;
      });
    }
  };

  const setAccess = (key: "canSend" | "canEdit", on: boolean) =>
    void flip(
      key,
      on,
      (account) =>
        window.zeke.setConnectedAgentAccess(account, agentId, {
          [key]: on,
          placesSeen: agent.placesSeen,
        }),
      showChanged,
    );

  const setDm = ({ dm, workspaceId }: DmRow, on: boolean) =>
    void flip(
      dm.id,
      on,
      (account) => window.zeke.setConnectedAgentDm(account, agentId, workspaceId, dm.id, on),
      (isOpen) =>
        setDms((current) =>
          current?.map((place) => ({
            ...place,
            conversations: place.conversations.map((one) =>
              one.id === dm.id ? { ...one, isOpen } : one,
            ),
          })),
        ),
    );

  const saveWorkspaces: SaveWorkspaces = async ({ agent: shown, workspaces, allowAgain }) => {
    if (accountId === undefined) {
      return null;
    }
    const refused = await settle(
      await inTurn(() =>
        window.zeke.setConnectedAgentWorkspaces(accountId, agentId, {
          ...(workspaces === undefined ? {} : { workspaces }),
          allowAgain,
          seen: shown.seen,
        }),
      ),
      (saved) => {
        showChanged(saved);
        // Which DMs there are to choose from follows where it works.
        void read();
      },
    );
    return refused ?? null;
  };

  const allowAgain = async (workspaceId: string) => {
    setAllowing(true);
    setNotice(null);
    const refused = await saveWorkspaces({ agent, allowAgain: [workspaceId] });
    if (mounted.current) {
      setAllowing(false);
      setNotice(refused?.message ?? null);
      // The row that had the focus is gone.
      if (refused === null && document.activeElement === document.body) {
        title.current?.focus();
      }
    }
  };

  const disconnect = async (): Promise<string | null> => {
    if (accountId === undefined) {
      return null;
    }
    const answer = await inTurn(() => window.zeke.disconnectConnectedAgent(accountId, agentId));
    if (answer.status === "error" || answer.status === "changed") {
      return answer.message;
    }
    if (answer.status === "off") {
      void reload();
      return null;
    }
    showEnded(agentId);
    onEnded(`${name} is disconnected.`);
    return null;
  };

  const notVerified = notVerifiedWords(agent);
  const isOn = (key: string, saved: boolean) => wanted.get(key) ?? saved;
  const shownDms = dms?.map((place) => ({
    ...place,
    conversations: place.conversations.map((dm) => ({ ...dm, isOpen: isOn(dm.id, dm.isOpen) })),
  }));
  return (
    <div className="flex flex-col gap-7">
      <div className="flex flex-col gap-4">
        <button
          type="button"
          aria-label="Back to Connected agents"
          onClick={onBack}
          className="flex h-6 max-w-full items-center gap-1 self-start rounded-sm text-detail text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          <ChevronLeftIcon aria-hidden="true" className="size-4 shrink-0" />
          Connected agents
        </button>
        <div className="flex items-center gap-3.5">
          <ConnectedAgentMark agent={agent} large />
          <div className="min-w-0 flex-1">
            <h1
              ref={title}
              id={titleId}
              tabIndex={-1}
              className="truncate font-display text-2xl font-bold outline-hidden"
            >
              {name}
            </h1>
            <p className="text-detail text-muted-foreground">{connectedWords(agent, now)}</p>
          </div>
          <Button
            variant="outline"
            onClick={() =>
              setConfirmation({
                title: `Disconnect ${name}?`,
                description:
                  "It can't use Zeke any more, in any workspace. What it already sent or wrote stays.",
                confirmLabel: "Disconnect",
                destructive: false,
                onConfirm: disconnect,
              })
            }
          >
            Disconnect
          </Button>
        </div>
        {notVerified === null ? null : (
          <p className="text-detail wrap-anywhere text-muted-foreground">{notVerified}</p>
        )}
      </div>

      <Notice text={dialog === null ? (notice ?? readError) : null} />

      <SettingsGroup label="Where it works">
        <SettingsCard className="gap-0 divide-y py-0">
          <SettingsRow title="Workspaces" description={placesInFull(agent)}>
            <Button
              variant="outline"
              aria-label="Change workspaces"
              onClick={() => setDialog("workspaces")}
            >
              Change
            </Button>
          </SettingsRow>
          {waitingWorkspaces(agent).map((workspace) => (
            <SettingsRow
              key={workspace.id}
              title={`Allow it again in ${workspace.name}`}
              description="An admin turned connected agents off and on again there. It waits for you."
            >
              <Button
                aria-label={`Allow in ${workspace.name}`}
                disabled={allowing}
                onClick={() => void allowAgain(workspace.id)}
              >
                Allow
              </Button>
            </SettingsRow>
          ))}
          {turnedOffWorkspaces(agent).map((workspace) => (
            <SettingsRow
              key={workspace.id}
              title={`Off in ${workspace.name}`}
              description="An admin turned off connected agents there. Your agents still work in your other workspaces, and Studio's agents still work everywhere."
            />
          ))}
        </SettingsCard>
      </SettingsGroup>

      <SettingsGroup label="What it can read">
        <SettingsCard className="gap-0 divide-y py-0">
          <SettingsRow
            title="Channels, Spaces and Personal"
            description="The channels and Spaces you can open, and your own items in Personal"
          >
            <span className="text-detail text-muted-foreground">Always on</span>
          </SettingsRow>
          <SettingsRow
            title="DMs"
            description={
              shownDms === undefined
                ? readError === null
                  ? "Loading…"
                  : "Zeke could not load these."
                : openDmWords(agent, shownDms, viewerId)
            }
          >
            {shownDms === undefined && readError !== null ? (
              <Button variant="outline" onClick={() => void read()}>
                Try again
              </Button>
            ) : (
              <Button
                variant="outline"
                disabled={shownDms === undefined}
                onClick={() => {
                  setNotice(null);
                  setDialog("dms");
                }}
              >
                Choose DMs
              </Button>
            )}
          </SettingsRow>
        </SettingsCard>
      </SettingsGroup>

      <SettingsGroup label="What it can do">
        <SettingsCard className="gap-0 divide-y py-0">
          <SettingsRow
            titleId={`${baseId}-send`}
            descriptionId={`${baseId}-send-more`}
            title="Send messages"
            description={`As you, with a line that says it was sent by ${name}`}
          >
            <Switch
              aria-labelledby={`${baseId}-send`}
              aria-describedby={`${baseId}-send-more`}
              checked={isOn("canSend", agent.canSend)}
              onCheckedChange={(on) => setAccess("canSend", on)}
            />
          </SettingsRow>
          <SettingsRow
            titleId={`${baseId}-edit`}
            descriptionId={`${baseId}-edit-more`}
            title="Create and edit in Spaces and Personal"
            description="Changes show at once, and you can undo them"
          >
            <Switch
              aria-labelledby={`${baseId}-edit`}
              aria-describedby={`${baseId}-edit-more`}
              checked={isOn("canEdit", agent.canEdit)}
              onCheckedChange={(on) => setAccess("canEdit", on)}
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsGroup>

      <AgentWorkspacesDialog
        open={dialog === "workspaces"}
        agent={agent}
        onOpenChange={(open) => setDialog(open ? "workspaces" : null)}
        onSave={saveWorkspaces}
      />
      <AgentDmsDialog
        open={dialog === "dms"}
        agent={agent}
        dms={dms ?? []}
        viewerId={viewerId}
        isOn={({ dm }) => isOn(dm.id, dm.isOpen)}
        onChange={setDm}
        notice={notice}
        onOpenChange={(open) => {
          setDialog(open ? "dms" : null);
          setNotice(null);
        }}
      />
      <ConfirmDialog confirmation={confirmation} onClose={() => setConfirmation(null)} />
    </div>
  );
}
