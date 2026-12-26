import { ArrowLeftIcon, Maximize2Icon, Minimize2Icon } from "lucide-react";
import { studioTimeMs } from "../../lib/studioActivityBursts.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { Button } from "../ui/button.tsx";
import { useShortcutHint } from "../ui/shortcuts.tsx";
import { StudioWorkingScanner } from "./studio-working-scanner.tsx";
import { StudioElapsedTimer } from "./studio-elapsed-timer.tsx";

/** Expands the preview to the whole page, or folds it back beside the chat. */
export const studioExpandPreviewShortcut = "mod+\\";
/** From an expanded preview: back to the chat, its message box focused. */
export const studioAskStudioShortcut = "mod+j";

/** Expand ⤢ in a preview's header, or its way back when expanded. */
export function StudioExpandToggle({
  expanded,
  onToggle,
}: {
  readonly expanded: boolean;
  readonly onToggle: () => void;
}) {
  const hint = useShortcutHint(studioExpandPreviewShortcut);
  const label = expanded ? "Back to split view" : "Expand preview";
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      aria-label={label}
      aria-keyshortcuts={hint.ariaKeyshortcuts}
      aria-pressed={expanded}
      title={`${label} (${hint.text})`}
      onClick={onToggle}
      className="shrink-0 text-muted-foreground [&_svg]:size-3.5"
    >
      {expanded ? <Minimize2Icon aria-hidden="true" /> : <Maximize2Icon aria-hidden="true" />}
    </Button>
  );
}

/**
 * When the open chat's run started, or `null` with none working. It reads
 * `activeRuns`, so streaming text never renders the banner again, and the
 * once-a-second tick stays inside `StudioElapsedTimer`.
 */
const useWorkingSince = (): number | null => {
  const startedAt = useStudioStore((s) => {
    if (s.activeView !== "chats" || s.selectedChatId === null) {
      return null;
    }
    const run = s.activeRuns.find((item) => item.chatId === s.selectedChatId);
    return run === undefined ? null : (run.startedAt ?? run.createdAt);
  });
  return studioTimeMs(startedAt);
};

/**
 * The top of an expanded preview (board 03B's focus header): the way back,
 * with the chat's run still working in the background shown in it, and
 * Ask Studio, which goes back to the chat with its message box focused.
 */
export function StudioFocusBanner({
  backLabel,
  onBack,
  onAskStudio,
}: {
  readonly backLabel: string;
  readonly onBack: () => void;
  readonly onAskStudio?: (() => void) | undefined;
}) {
  const workingSince = useWorkingSince();
  const askHint = useShortcutHint(studioAskStudioShortcut);
  const backHint = useShortcutHint("escape");
  return (
    <div
      data-studio-focus-header=""
      className="flex shrink-0 items-center gap-2 border-b border-border bg-background px-3 py-2"
    >
      <button
        type="button"
        onClick={onBack}
        aria-label={workingSince !== null ? `${backLabel}, Studio is working` : backLabel}
        aria-keyshortcuts={backHint.ariaKeyshortcuts}
        className="inline-flex h-7 min-w-0 items-center gap-1.5 rounded-full border border-input bg-quiet-button px-3 text-detail font-medium text-foreground hover:bg-quiet-button-hover focus-visible:outline-2 focus-visible:outline-ring"
      >
        <ArrowLeftIcon aria-hidden="true" className="size-3.5 shrink-0" />
        <span className="truncate">{backLabel}</span>
        {workingSince !== null ? (
          <span
            aria-hidden="true"
            data-studio-focus-working=""
            className="flex shrink-0 items-center gap-1.5 border-l border-border pl-2 font-normal text-muted-foreground"
          >
            <StudioWorkingScanner size="sm" />
            <span>Working ·</span>
            <StudioElapsedTimer sinceMs={workingSince} className="text-xs" />
          </span>
        ) : null}
      </button>
      {onAskStudio !== undefined ? (
        <button
          type="button"
          onClick={onAskStudio}
          aria-keyshortcuts={askHint.ariaKeyshortcuts}
          className="inline-flex h-7 items-center gap-2 rounded-full border border-input bg-quiet-button px-3 text-detail text-muted-foreground hover:bg-quiet-button-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
        >
          Ask Studio…
          <kbd aria-hidden="true" className="font-sans text-xs text-muted-foreground">
            {askHint.text}
          </kbd>
        </button>
      ) : null}
    </div>
  );
}
