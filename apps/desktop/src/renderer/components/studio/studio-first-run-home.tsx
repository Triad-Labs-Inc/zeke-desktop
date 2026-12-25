import {
  FileTextIcon,
  FolderPlusIcon,
  PresentationIcon,
  ShieldCheckIcon,
  TableIcon,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import { studioPermissionLabel } from "../../lib/studioModels.ts";
import { studioStore, useStudioStore } from "../../lib/studioStore.ts";
import { draftKeyOf } from "../../lib/studioStoreTypes.ts";
import { cn } from "../../lib/utils.ts";
import { studioCardClass, studioCardDetailClass, studioCardTitleClass } from "./studio-card.tsx";
import { studioColumnClass } from "./studio-chat-layout.ts";
import { StudioNewProjectDialog } from "./studio-new-project-dialog.tsx";
import { StudioSplitIcon } from "./studio-split-icon.tsx";

/** Starter prompts the composer is filled with; the person edits before sending. */
export const studioStarterPrompts = {
  deck: "Draft a 6-slide deck about ",
  sheet: "Build a spreadsheet that tracks ",
  brief: "Write a one-page brief about ",
} as const;

const focusComposerAtEnd = () => {
  // The message box is in the page on the next frame.
  requestAnimationFrame(() => {
    const box = document.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Message Studio"]',
    );
    if (box !== null) {
      box.focus();
      box.setSelectionRange(box.value.length, box.value.length);
    }
  });
};

function StarterCard({
  icon,
  title,
  description,
  onSelect,
}: {
  readonly icon: ReactNode;
  readonly title: string;
  readonly description: string;
  readonly onSelect: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      className={cn(
        studioCardClass,
        "flex flex-col items-start gap-0.5 px-4 py-3.5 text-left transition-colors hover:border-border-strong",
        "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
      )}
    >
      <span className={cn("flex items-center gap-2", studioCardTitleClass)}>
        {icon}
        {title}
      </span>
      <span className={studioCardDetailClass}>{description}</span>
    </button>
  );
}

/**
 * Studio's home for a new thread: the Studio mark, a calm welcome, four
 * starters (a project, or a prompt filled into the composer to edit), and a
 * reminder of the active permission tier (with thread-only vs default copy).
 */
export function StudioFirstRunHome({ chatId }: { readonly chatId: string | null }) {
  const projectCount = useStudioStore((s) => s.projects.length);
  const permissionMode = useStudioStore((s) => s.selectedPermissionMode);
  const defaultPermissionMode = useStudioStore((s) => s.defaultPermissionMode);
  const actions = useStudioStore((s) => s.actions);
  const [newProjectOpen, setNewProjectOpen] = useState(false);

  const prefill = (text: string) => {
    const { draftsByChat, newChatProjectId } = studioStore.getState();
    const current = draftsByChat[draftKeyOf(chatId, newChatProjectId)] ?? "";
    const isStarter = Object.values(studioStarterPrompts).some((prompt) => prompt === current);
    if (current.trim().length === 0 || isStarter) {
      actions.setDraft(chatId, text);
    }
    focusComposerAtEnd();
  };

  return (
    <section
      aria-label="Studio home"
      className={cn(studioColumnClass, "flex flex-1 flex-col justify-center gap-7 py-4")}
    >
      <div className="flex flex-col items-center gap-2 text-center">
        <StudioSplitIcon aria-hidden="true" className="size-7 text-muted-foreground" />
        <h2 className="font-display text-xl font-bold text-foreground">
          What should we make today?
        </h2>
        <p className="text-message text-muted-foreground">
          Describe it below, or start from one of these. Everything stays private on this Mac.
        </p>
      </div>

      <div className="grid gap-2.5 @lg:grid-cols-2">
        <StarterCard
          icon={<FolderPlusIcon aria-hidden="true" className="size-4 text-muted-foreground" />}
          title="Create a project"
          description="Group threads and files with shared instructions."
          onSelect={() => setNewProjectOpen(true)}
        />
        <StarterCard
          icon={<PresentationIcon aria-hidden="true" className="size-4 text-muted-foreground" />}
          title="Draft a slide deck"
          description="An outline turned into editable slides."
          onSelect={() => prefill(studioStarterPrompts.deck)}
        />
        <StarterCard
          icon={<TableIcon aria-hidden="true" className="size-4 text-muted-foreground" />}
          title="Build a spreadsheet"
          description="A tracker, budget, or plan with working formulas."
          onSelect={() => prefill(studioStarterPrompts.sheet)}
        />
        <StarterCard
          icon={<FileTextIcon aria-hidden="true" className="size-4 text-muted-foreground" />}
          title="Write a brief or memo"
          description="A clear first draft you can edit together."
          onSelect={() => prefill(studioStarterPrompts.brief)}
        />
      </div>

      <p
        data-studio-permissions-hint=""
        className="sticky bottom-0 flex items-center justify-center gap-1.5 bg-background/90 py-1 text-center text-xs text-muted-foreground"
      >
        <ShieldCheckIcon aria-hidden="true" className="size-3.5 shrink-0" />
        <span>
          Permissions:{" "}
          <span className="text-foreground">{studioPermissionLabel(permissionMode)}</span>.{" "}
          {permissionMode === "full_access"
            ? defaultPermissionMode === "full_access"
              ? "Set as your default for new threads in Settings › Studio."
              : "Applies to this thread only; new threads start in your default tier."
            : "Your choice in the message box stays on for new threads (Full access stays thread-only)."}
        </span>
      </p>

      <StudioNewProjectDialog
        open={newProjectOpen}
        onOpenChange={setNewProjectOpen}
        defaultTintIndex={projectCount % 6}
      />
    </section>
  );
}
