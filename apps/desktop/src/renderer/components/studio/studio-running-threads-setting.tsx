import { resolveStudioSettings, studioMaxRunningThreadsRange } from "@zeke/shared/studioTitles";
import { useId } from "react";
import { useStudioStore } from "../../lib/studioStore.ts";
import { SettingsRow } from "../settings-rows.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.tsx";

const { minimum, maximum } = studioMaxRunningThreadsRange;
const choices = Array.from({ length: maximum - minimum + 1 }, (_, index) =>
  String(minimum + index),
);

/** Settings › Studio: how many threads work at the same time. */
export function StudioRunningThreadsSetting() {
  const maxRunning = useStudioStore(
    (s) => resolveStudioSettings(s.studioSettings).maxRunningThreads,
  );
  const actions = useStudioStore((s) => s.actions);
  const titleId = useId();
  const descriptionId = useId();
  return (
    <SettingsRow
      titleId={titleId}
      descriptionId={descriptionId}
      title="Threads running at once"
      description="The number of the workspace you have open counts for all your workspaces together. Threads waiting for you don't count."
    >
      <Select
        value={String(maxRunning)}
        onValueChange={(value) => {
          void actions.updateStudioSettings({ maxRunningThreads: Number(value) });
        }}
      >
        <SelectTrigger
          size="sm"
          aria-labelledby={titleId}
          aria-describedby={descriptionId}
          className="min-w-14 tabular-nums"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent align="end">
          {choices.map((choice) => (
            <SelectItem key={choice} value={choice} className="tabular-nums">
              {choice}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </SettingsRow>
  );
}
