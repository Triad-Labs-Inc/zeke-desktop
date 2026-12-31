import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { WorkspaceConnectedAgentsEncoded } from "../../../connectedAgentsIpc.ts";
import { turnOffWords } from "../../lib/connectedAgentWords.ts";
import { useShownRefresh } from "../../lib/useShownRefresh.ts";
import { ConfirmDialog, type Confirmation } from "../confirm-dialog.tsx";
import { Notice } from "../notice.tsx";
import { SettingsCard, SettingsGroup, SettingsRow } from "../settings-rows.tsx";
import { Button } from "../ui/button.tsx";
import { Switch } from "../ui/switch.tsx";

/**
 * The workspace's switch for connected agents, for its owners and admins
 * (board 9). It says how many people use one, never who, which, or what
 * they read. Turning them on allows nobody's agent again: each person does.
 */
export default function WorkspaceConnectedAgents({
  accountId,
  workspaceId,
  workspaceName,
  onOff,
}: {
  accountId: string;
  workspaceId: string;
  workspaceName: string;
  /** The server does not have connected agents any more. */
  onOff: () => unknown;
}) {
  const titleId = useId();
  const descriptionId = useId();
  const [setting, setSetting] = useState<WorkspaceConnectedAgentsEncoded | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState<boolean | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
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
      } else if (answer.status === "off") {
        onOff();
      }
      setError("message" in answer ? answer.message : null);
      return answer;
    },
    [onOff],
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

  return (
    <SettingsGroup label="Connected agents">
      <SettingsCard className="gap-0 py-0">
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
      </SettingsCard>
      <Notice text={confirmation === null ? error : null} />
      <ConfirmDialog confirmation={confirmation} onClose={() => setConfirmation(null)} />
    </SettingsGroup>
  );
}
