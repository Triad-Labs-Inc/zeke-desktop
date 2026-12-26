import { withPlainStudioMentions } from "@zeke/shared/studioMentions";
import { CheckIcon, CopyIcon } from "lucide-react";
import { copyRichToClipboard } from "../../lib/clipboard.ts";
import { markdownHtml } from "../../lib/markdownHtml.ts";
import { useCopyFeedback } from "../../lib/useCopyFeedback.ts";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";

/** The Markdown of the message itself, never that of a card or a report beside it. */
const copiedMarkdown = "[data-studio-copied] [data-markdown]";

/**
 * Copies a message's words: its Markdown, and beside it the HTML of what is
 * drawn, folded away or not. Out of sight until the pointer is over the message
 * or the keyboard on the button (`group/copy`), in a place that is kept for it.
 */
export function StudioCopyWords({
  what,
  text,
  isAlwaysShown = false,
  className,
}: {
  /** What it copies, for a screen reader: "message" or "reply". */
  readonly what: string;
  readonly text: string;
  readonly isAlwaysShown?: boolean;
  /** Reverse it where it is at the right, or the words push the button from under the pointer. */
  readonly className?: string;
}) {
  const failureLog = `Could not copy a Studio ${what}`;
  const { result, copyWith } = useCopyFeedback(failureLog, { reportFailure: true });
  const words = result === "copied" ? "Copied" : result === "failed" ? "Couldn't copy" : null;
  const Icon = result === "copied" ? CheckIcon : CopyIcon;
  return (
    <span className={cn("inline-flex h-6 shrink-0 items-center text-detail", className)}>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label={`Copy ${what}`}
        title={`Copy ${what}`}
        onClick={(event) => {
          const drawn = event.currentTarget
            .closest("[data-studio-part]")
            ?.querySelectorAll(copiedMarkdown);
          void copyWith(() =>
            copyRichToClipboard(
              withPlainStudioMentions(text).trim(),
              markdownHtml(drawn ?? []),
              failureLog,
            ),
          );
        }}
        className={cn(
          "text-muted-foreground",
          !isAlwaysShown &&
            words === null &&
            "opacity-0 group-hover/copy:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100",
        )}
      >
        <Icon aria-hidden="true" />
      </Button>
      <span role="status" className={cn(words !== null && "px-1")}>
        {words}
      </span>
    </span>
  );
}
