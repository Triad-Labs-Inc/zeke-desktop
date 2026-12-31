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
        return null;
      }
      const message = "message" in answer ? answer.message : null;
      if (answer.status === "done") {
        setSetting(answer.value);
      } else if (answer.status === "off") {
        onOff();
      }
      setError(message);
      return message;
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

  const save = async (enabled: boolean) => {
    changing.current = true;
    setSaving(enabled);
    const message = await show(() =>
      window.zeke.setWorkspaceConnectedAgents(accountId, workspaceId, enabled),
    );
    changing.current = false;
    setSaving(null);
    return message;
  };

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
                if (enabled || setting.people === 0) {
                  void save(enabled);
                  return;
                }
                setConfirmation({
                  title: "Turn off connected agents?",
                  description: turnOffWords(setting.people, workspaceName),
                  confirmLabel: "Turn off",
                  destructive: false,
                  onConfirm: () => save(false),
                });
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
