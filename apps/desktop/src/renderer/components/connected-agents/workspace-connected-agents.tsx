import { useCallback, useEffect, useId, useRef, useState } from "react";
import type {
  ConnectedAgentEncoded,
  WorkspaceConnectedAgentsEncoded,
} from "../../../connectedAgentsIpc.ts";
import {
  abilityWords,
  connectedWords,
  notVerifiedWords,
  turnOffWords,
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

/**
 * The workspace's switch for connected agents, for its owners and admins
 * (board 9). It says how many people use one, never who, which, or what
 * they read. Turning them on allows nobody's agent again: each person does,
 * and the admin's own that wait for it are listed here for them alone.
 */
export default function WorkspaceConnectedAgents({
  accountId,
  workspaceId,
  workspaceName,
  agents,
}: {
  accountId: string;
  workspaceId: string;
  workspaceName: string;
  /** Their own agents. */
  agents: ConnectedAgentsController;
}) {
  const { reload, showChanged, showEnded } = agents;
  const mounted = useMounted();
  const titleId = useId();
  const descriptionId = useId();
  const [setting, setSetting] = useState<WorkspaceConnectedAgentsEncoded | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState<boolean | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [readAt, setReadAt] = useState(() => Date.now());
  const [notAllowed, setNotAllowed] = useState<string | null>(null);
  // Counts reads and changes: only the latest one's answer is shown.
  const latest = useRef(0);

  const show = useCallback(
    async (call: () => ReturnType<typeof window.zeke.readWorkspaceConnectedAgents>) => {
      const turn = ++latest.current;
      const answer = await call();
      if (latest.current !== turn) {
        return undefined;
      }
      if (answer.status === "done") {
        setSetting(answer.value);
        setReadAt(Date.now());
      }
      // Which of their own wait for them follows the switch; `off` ends all of this.
      if (answer.status === "off" || (answer.status === "done" && answer.value.enabled)) {
        void reload();
      }
      setError("message" in answer ? answer.message : null);
      return answer;
    },
    [reload],
  );
  const changing = useRef(false);
  const read = useCallback(() => {
    if (!changing.current) {
      void show(() => window.zeke.readWorkspaceConnectedAgents(accountId, workspaceId));
    }
  }, [accountId, workspaceId, show]);
  useEffect(() => {
    read();
    return () => {
      latest.current += 1;
    };
  }, [read]);
  useShownRefresh(read);

  /** `null` once it is so, else why not, having shown how it is now. */
  const save = async (
    change: Parameters<typeof window.zeke.setWorkspaceConnectedAgents>[2],
  ): Promise<string | null> => {
    changing.current = true;
    setNotAllowed(null);
    setSaving(change.enabled);
    const answer = await show(() =>
      window.zeke.setWorkspaceConnectedAgents(accountId, workspaceId, change),
    );
    const now =
      answer?.status === "changed"
        ? await show(() => window.zeke.readWorkspaceConnectedAgents(accountId, workspaceId))
        : undefined;
    changing.current = false;
    setSaving(null);
    if (now?.status === "done") {
      if (now.value.enabled === change.enabled) {
        return null;
      }
      // More people than the admin was told of: ask again, for all of them.
      askToTurnOff(now.value.people);
    }
    return answer !== undefined && "message" in answer ? answer.message : null;
  };
  const askToTurnOff = (people: number) =>
    setConfirmation({
      title: "Turn off connected agents?",
      description: turnOffWords(people, workspaceName),
      confirmLabel: "Turn off",
      destructive: false,
      onConfirm: () => save({ enabled: false, people }),
    });

  const heading = useRef<HTMLHeadingElement>(null);
  const [allowing, setAllowing] = useState(false);
  const waiting =
    setting?.enabled === true && agents.accountId === accountId
      ? (agents.list?.agents ?? []).filter((agent) =>
          waitingWorkspaces(agent).some((workspace) => workspace.id === workspaceId),
        )
      : [];
  const allow = async (agent: ConnectedAgentEncoded) => {
    // The button goes off now, and away with its row once this is done.
    heading.current?.focus();
    setAllowing(true);
    setNotAllowed(null);
    const answer = await window.zeke.setConnectedAgentWorkspaces(accountId, agent.id, {
      allowAgain: [workspaceId],
      seen: agent.seen,
    });
    if (!mounted.current) {
      return;
    }
    setAllowing(false);
    if (answer.status === "done") {
      showChanged(answer.value);
    } else if (answer.status === "ended") {
      showEnded(agent.id);
      setNotAllowed(`${agent.name} is not connected any more.`);
    } else if ("message" in answer) {
      setNotAllowed(answer.message);
    }
    if (answer.status !== "error") {
      // The switch, how many people use one and who waits may all be others now.
      read();
    }
  };

  return (
    <SettingsGroup label="Connected agents" headingRef={heading}>
      <SettingsCard className="gap-0 divide-y py-0">
        <SettingsRow
          titleId={titleId}
          descriptionId={descriptionId}
          title="Allow connected agents"
          description="Everyone here, guests too, can connect an agent such as Claude Code. It acts as them and sees only what they can see. You don't see who uses one or what it reads."
        >
          {setting === undefined ? (
            error === null ? (
              <span className="text-detail text-muted-foreground">Loading…</span>
            ) : (
              <Button variant="outline" onClick={read}>
                Try again
              </Button>
            )
          ) : (
            <Switch
              aria-labelledby={titleId}
              aria-describedby={descriptionId}
              checked={saving ?? setting.enabled}
              unavailable={saving !== null}
              onCheckedChange={(enabled) => {
                if (enabled) {
                  void save({ enabled });
                } else if (setting.people === 0) {
                  void save({ enabled, people: 0 });
                } else {
                  askToTurnOff(setting.people);
                }
              }}
            />
          )}
        </SettingsRow>
        {waiting.map((agent) => {
          const notVerified = notVerifiedWords(agent);
          return (
            <SettingsRow
              key={agent.id}
              descriptionId={`${descriptionId}-${agent.id}`}
              title={`${agent.name} is waiting for you`}
              // Two apps may have one name, such as "Unverified app": this tells them apart.
              description={
                <>
                  <p>Connected agents were turned off and on again here.</p>
                  <p>{`${abilityWords(agent)} · ${connectedWords(agent, readAt)}`}</p>
                  {notVerified === null ? null : <p>{notVerified}</p>}
                </>
              }
            >
              <Button
                aria-label={`Allow ${agent.name} in ${workspaceName}`}
                aria-describedby={`${descriptionId}-${agent.id}`}
                disabled={allowing}
                onClick={() => void allow(agent)}
              >
                Allow
              </Button>
            </SettingsRow>
          );
        })}
      </SettingsCard>
      <Notice text={confirmation === null ? (notAllowed ?? error) : null} />
      <ConfirmDialog confirmation={confirmation} onClose={() => setConfirmation(null)} />
    </SettingsGroup>
  );
}
