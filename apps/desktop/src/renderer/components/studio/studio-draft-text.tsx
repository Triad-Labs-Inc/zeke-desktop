import { type KeyboardEvent, type RefObject, useEffect, useLayoutEffect, useRef } from "react";
import { studioChipLook } from "../../lib/studioMentionBox.ts";
import { useStudioMentions } from "../../lib/useStudioMentions.ts";
import type { StudioDraftField } from "../../lib/useStudioQuoteParts.ts";
import { cn } from "../../lib/utils.ts";
import { chipTextAreaClass, ComposerChips } from "../composer-chips.tsx";
import { Textarea } from "../ui/textarea.tsx";
import { TriggerMenu, TriggerMenuInput } from "../ui/trigger-menu.tsx";
import { StudioMentionList } from "./studio-mention-list.tsx";

/** The text's own type and room, which the chips drawn under it must share. */
const draftTextClass = "px-1 py-0 text-reading";
const noSlackPeople: ReadonlySet<string> = new Set();

/** One text of Studio's message box: all of it, or what is written above, between and under quotes. */
export function StudioDraftText({
  draftKey,
  draft,
  setDraft,
  label,
  placeholder,
  describedBy,
  isOnly,
  isLast,
  composing,
  anchor,
  register,
  onFocus,
  onKeyDown,
}: {
  readonly draftKey: string;
  readonly draft: string;
  readonly setDraft: (draft: string) => void;
  readonly label: string;
  readonly placeholder: string | undefined;
  readonly describedBy: string | undefined;
  /** Without quotes it scrolls by itself; with them the whole message does. */
  readonly isOnly: boolean;
  readonly isLast: boolean;
  /** Whether an IME is at work in the box. */
  readonly composing: RefObject<boolean>;
  readonly anchor: HTMLElement | null;
  readonly register: (field: StudioDraftField) => () => void;
  readonly onFocus: () => void;
  /** For the keys its own list and chips leave. */
  readonly onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
}) {
  const textarea = useRef<HTMLTextAreaElement>(null);
  const mentions = useStudioMentions({
    textarea,
    draftKey,
    draft,
    setDraft,
    isComposing: () => composing.current,
  });
  const { chips, controls, menu } = mentions;

  const latest = useRef({ register, draftAround: mentions.draftAround });
  useLayoutEffect(() => {
    latest.current = { register, draftAround: mentions.draftAround };
  });
  useLayoutEffect(
    () =>
      latest.current.register({
        textarea,
        menu,
        draftAround: () => latest.current.draftAround(),
      }),
    [menu],
  );
  // One that goes in the middle of a word written with an IME ends it.
  useEffect(
    () => () => {
      composing.current = false;
    },
    [composing],
  );

  return (
    <TriggerMenu
      controller={menu}
      triggers={mentions.triggers}
      onSelect={mentions.onSelect}
      onOpenChange={mentions.onOpenChange}
    >
      <div className="relative">
        {chips.length === 0 ? null : (
          <ComposerChips
            text={mentions.text}
            chips={chips}
            selected={controls.selectedChip}
            readerId=""
            slackPeople={noSlackPeople}
            lookOf={studioChipLook}
            textClass={draftTextClass}
            textarea={textarea}
          />
        )}
        <TriggerMenuInput
          render={
            <Textarea
              ref={textarea}
              aria-label={label}
              aria-describedby={describedBy}
              data-chip-selected={controls.selectedChip === undefined ? undefined : ""}
              rows={1}
              value={mentions.text}
              // Not `onChange`: the hooks above draw between the event's listeners, and React would
              // put the old text back before it heard of the new one.
              onValueChange={mentions.changeText}
              onCompositionStart={() => {
                composing.current = true;
              }}
              onCompositionEnd={() => {
                composing.current = false;
              }}
              onFocus={() => {
                onFocus();
                mentions.readMissing();
              }}
              onKeyDown={(event) => {
                // The list has its keys first: Enter picks, and Escape closes it without stopping the task.
                if (controls.onKeyDown(event) || menu.isOpen()) return;
                onKeyDown(event);
              }}
              onCopy={controls.onCopy}
              onCut={controls.onCut}
              onPaste={controls.onPaste}
              placeholder={placeholder}
              className={cn(
                "relative block overflow-y-auto rounded-none border-0 bg-transparent field-sizing-content focus-visible:ring-0 dark:bg-transparent",
                isOnly && "max-h-60 short:max-h-18",
                // Nothing written above a quote takes no room, until the caret goes there.
                mentions.text === "" && !isLast ? "h-0 min-h-0 focus:h-6" : "min-h-6",
                draftTextClass,
                chips.length > 0 && chipTextAreaClass,
              )}
            />
          }
        />
      </div>
      <StudioMentionList held={mentions.held} anchor={anchor} />
    </TriggerMenu>
  );
}
