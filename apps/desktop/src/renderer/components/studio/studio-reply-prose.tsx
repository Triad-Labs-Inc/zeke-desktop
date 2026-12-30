import { memo } from "react";
import { type StudioProseState, useStudioReplyPace } from "../../lib/useStudioReplyPace.ts";
import {
  MarkdownContent,
  type MarkdownLocalLinkResolution,
} from "../file-preview/markdown-content.tsx";
import { StudioWorkingMark, studioWorkingTextClass } from "./studio-card.tsx";

/**
 * An agent's words between two bursts of steps. While it writes them they come
 * a finished block at a time, so what is on screen never changes, with one
 * live line under them.
 */
export const StudioReplyProse = memo(function StudioReplyProse({
  proseId,
  text,
  state,
  onOpenLink,
  resolveLocalLink,
}: {
  readonly proseId: string;
  readonly text: string;
  readonly state: StudioProseState;
  readonly onOpenLink: (url: string) => void;
  readonly resolveLocalLink: (
    filePath: string,
    label: string,
    rawTarget: string,
  ) => MarkdownLocalLinkResolution | null;
}) {
  const shown = useStudioReplyPace(proseId, text, state);
  return (
    <div data-studio-copied="" className="flex min-w-0 flex-col gap-2.5">
      {shown.text.trim() === "" ? null : (
        <MarkdownContent
          text={shown.text}
          showCopyButton
          onOpenLink={onOpenLink}
          resolveLocalLink={resolveLocalLink}
          surface="chat"
          className="gap-2.5 text-reading text-foreground/87"
        />
      )}
      {shown.line === null ? null : (
        <p data-studio-live-line="" className="flex h-6 items-center gap-1.5 text-detail">
          <StudioWorkingMark />
          <span aria-hidden="true" className={studioWorkingTextClass}>
            {shown.line}
          </span>
          <span className="sr-only">More of the reply is on its way.</span>
        </p>
      )}
    </div>
  );
});
