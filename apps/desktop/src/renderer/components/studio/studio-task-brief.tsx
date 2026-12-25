import type { StudioThreadMessage } from "@zeke/shared";
import { memo } from "react";
import { cn } from "../../lib/utils.ts";
import type { MarkdownLocalLinkResolution } from "../file-preview/markdown-content.tsx";
import { studioCardClass } from "./studio-card.tsx";
import { StudioFoldedText } from "./studio-folded-text.tsx";
import { StudioOtherThread, useStudioThreadName } from "./studio-other-thread.tsx";
import { StudioAskedFor } from "./studio-sent-mail.tsx";

/**
 * What the thread above asked this one to do, first in its conversation. An
 * agent wrote it, so it says so and never looks like a message of the person's.
 */
export const StudioTaskBrief = memo(function StudioTaskBrief({
  brief,
  onOpenLink,
  resolveLocalLink,
}: {
  readonly brief: StudioThreadMessage;
  readonly onOpenLink: (url: string) => void;
  readonly resolveLocalLink: (filePath: string) => MarkdownLocalLinkResolution | null;
}) {
  const name = useStudioThreadName(brief.fromChatId, brief.fromLabel);
  return (
    <section
      aria-label={`Task from ${name}`}
      data-studio-task-brief=""
      data-studio-part={brief.id}
      className={cn(studioCardClass, "flex flex-col gap-1.5 px-4 py-3.5")}
    >
      <p className="text-detail wrap-anywhere text-muted-foreground">
        Task from <StudioOtherThread chatId={brief.fromChatId} label={brief.fromLabel} isWhole /> ·
        Written by its agent
      </p>
      <StudioAskedFor message={brief} />
      <StudioFoldedText
        id={brief.id}
        text={brief.body}
        what="the task"
        onOpenLink={onOpenLink}
        resolveLocalLink={resolveLocalLink}
      />
    </section>
  );
});
