import {
  BoldIcon,
  CodeIcon,
  ItalicIcon,
  LinkIcon,
  ListIcon,
  ListOrderedIcon,
  type LucideIcon,
  SquareCodeIcon,
  StrikethroughIcon,
  TextQuoteIcon,
} from "lucide-react";
import { type FormEvent, type RefObject, useId, useState } from "react";
import {
  type ActiveFormat,
  type Format,
  insertLink,
  linkAddressAt,
  linkAddressFrom,
  removeLink,
  type TextSelection,
} from "../lib/textFormatting.ts";
import { Button } from "./ui/button.tsx";
import { Input } from "./ui/input.tsx";
import { Popover, PopoverContent } from "./ui/popover.tsx";
import { useShortcut, useShortcutHint } from "./ui/shortcuts.tsx";
import { Toggle } from "./ui/toggle.tsx";
import { Toolbar, ToolbarGroup, ToolbarSeparator } from "./ui/toolbar.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";

/**
 * The message box's formatting: the row above the text, its keyboard
 * shortcuts, and the link box. The box stays a plain text area; each
 * button and shortcut inserts or takes away Markdown markers
 * (`lib/textFormatting.ts`, which also says which buttons show as
 * pressed) through `useTextEdits`, so Cmd+Z undoes it.
 */

/** A button of the row: what it does, its name, its icon and its shortcut. */
interface FormatButton {
  readonly format: Format | "link";
  readonly label: string;
  readonly icon: LucideIcon;
  readonly keys: string;
}

/** The row's groups, in the design's order. */
const formatGroups: ReadonlyArray<{ label: string; buttons: ReadonlyArray<FormatButton> }> = [
  {
    label: "Text style",
    buttons: [
      { format: "bold", label: "Bold", icon: BoldIcon, keys: "mod+b" },
      { format: "italic", label: "Italic", icon: ItalicIcon, keys: "mod+i" },
      { format: "strike", label: "Strikethrough", icon: StrikethroughIcon, keys: "mod+shift+x" },
    ],
  },
  {
    label: "Links and lists",
    buttons: [
      { format: "link", label: "Link", icon: LinkIcon, keys: "mod+shift+k" },
      {
        format: "numbered-list",
        label: "Numbered list",
        icon: ListOrderedIcon,
        keys: "mod+shift+7",
      },
      { format: "bulleted-list", label: "Bulleted list", icon: ListIcon, keys: "mod+shift+8" },
    ],
  },
  {
    label: "Quotes and code",
    buttons: [
      { format: "quote", label: "Quote", icon: TextQuoteIcon, keys: "mod+shift+9" },
      { format: "code", label: "Code", icon: CodeIcon, keys: "mod+shift+c" },
      { format: "code-block", label: "Code block", icon: SquareCodeIcon, keys: "mod+alt+shift+c" },
    ],
  },
];

/**
 * The shortcuts of the formatting buttons, and Cmd+K for a link too, as
 * components that draw nothing. Each acts only while `textarea` has the
 * focus and the box can be edited; none runs while an input method is
 * composing (`useShortcut`). The box renders them whether the row shows
 * or not.
 */
export function FormattingShortcuts({
  textarea,
  onFormat,
  onLink,
}: {
  textarea: RefObject<HTMLTextAreaElement | null>;
  onFormat: (format: Format) => void;
  onLink: () => void;
}) {
  const when = () => {
    const element = textarea.current;
    return element !== null && document.activeElement === element && !element.readOnly;
  };
  return (
    <>
      {formatGroups.flatMap((group) =>
        group.buttons.map(({ format, keys }) => (
          <Shortcut
            key={keys}
            keys={keys}
            when={when}
            onPress={() => (format === "link" ? onLink() : onFormat(format))}
          />
        )),
      )}
      <Shortcut keys="mod+k" when={when} onPress={onLink} />
    </>
  );
}

function Shortcut({
  keys,
  when,
  onPress,
}: {
  keys: string;
  when: () => boolean;
  onPress: () => void;
}) {
  useShortcut(keys, onPress, { when });
  return null;
}

/**
 * The row: three groups of buttons with a line between them, one tab
 * stop, the arrow keys between buttons (UI SDK's Toolbar). A button of a
 * format on at the caret shows pressed. Pale while neither the text nor
 * the row has the focus (the box's `group/box`). A press keeps the focus
 * in the text; a keyboard press moves it back there. It sits on the
 * sidebar's paper with a hairline under it, so the row reads as part of
 * the box and apart from the text; a pressed button has the `--pressed`
 * fill and the text's full colour, which reads at a glance in both themes.
 */
export function FormattingRow({
  active,
  disabled,
  onFormat,
  onLink,
}: {
  active: ReadonlySet<ActiveFormat>;
  disabled: boolean;
  onFormat: (format: Format) => void;
  onLink: () => void;
}) {
  return (
    <Toolbar
      aria-label="Formatting"
      disabled={disabled}
      className="h-9.5 shrink-0 rounded-t-[calc(var(--radius-lg)-1px)] border-b bg-sidebar px-1.5 text-muted-foreground group-focus-within/box:text-muted-foreground"
    >
      {formatGroups.map((group, index) => (
        <FormatGroup
          key={group.label}
          label={group.label}
          buttons={group.buttons}
          separated={index > 0}
          active={active}
          onFormat={onFormat}
          onLink={onLink}
        />
      ))}
    </Toolbar>
  );
}

function FormatGroup({
  label,
  buttons,
  separated,
  active,
  onFormat,
  onLink,
}: {
  label: string;
  buttons: ReadonlyArray<FormatButton>;
  separated: boolean;
  active: ReadonlySet<ActiveFormat>;
  onFormat: (format: Format) => void;
  onLink: () => void;
}) {
  return (
    <>
      {separated ? <ToolbarSeparator /> : null}
      <ToolbarGroup aria-label={label}>
        {buttons.map((button) => (
          <FormatToggle
            key={button.format}
            button={button}
            pressed={active.has(button.format)}
            // Inside code a link's markers would show as typed (`canInsertLink`).
            disabled={button.format === "link" && (active.has("code") || active.has("code-block"))}
            onPress={() => (button.format === "link" ? onLink() : onFormat(button.format))}
          />
        ))}
      </ToolbarGroup>
    </>
  );
}

/** One button, with a tooltip of its name and keys ("Bold ⌘B"). */
function FormatToggle({
  button,
  pressed,
  disabled,
  onPress,
}: {
  button: FormatButton;
  pressed: boolean;
  disabled: boolean;
  onPress: () => void;
}) {
  const hint = useShortcutHint(button.keys);
  const Icon = button.icon;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Toggle
            size="icon"
            aria-label={button.label}
            aria-keyshortcuts={hint.ariaKeyshortcuts}
            pressed={pressed}
            disabled={disabled}
            // The text decides what is pressed: a press only asks for the
            // edit, and the row shows the text's state after it.
            onPressedChange={(_pressed, details) => {
              details.cancel();
              onPress();
            }}
            // Keeps the focus, and the selection, in the text.
            onMouseDown={(event) => event.preventDefault()}
            className="text-inherit hover:text-foreground data-pressed:bg-pressed data-pressed:text-foreground hover:data-pressed:bg-pressed"
          />
        }
      >
        <Icon aria-hidden="true" />
      </TooltipTrigger>
      <TooltipContent side="top">
        {button.label} <span className="opacity-70">{hint.text}</span>
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * "Aa", first in the box's bottom row: shows or hides the formatting
 * row, hidden until the person shows it. One name, "Show formatting"; its
 * pressed state (`aria-pressed`) says whether the row shows, drawn as a
 * filled background (`--pressed`) with the text at full strength. The
 * formatting shortcuts work with the row hidden too. A press keeps the
 * focus in the text.
 */
export function FormattingToggle({
  shown,
  onShownChange,
}: {
  shown: boolean;
  onShownChange: (shown: boolean) => void;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Toggle
            size="icon"
            aria-label="Show formatting"
            pressed={shown}
            onPressedChange={onShownChange}
            onMouseDown={(event) => event.preventDefault()}
            className="text-detail font-semibold text-muted-foreground data-pressed:bg-pressed data-pressed:text-foreground hover:data-pressed:bg-pressed"
          />
        }
      >
        <span aria-hidden="true">Aa</span>
      </TooltipTrigger>
      <TooltipContent side="top">Show formatting</TooltipContent>
    </Tooltip>
  );
}

/** What the link box acts on: the selection when it opened. */
export interface LinkTarget {
  readonly selection: TextSelection;
  /** The address of the link already there, when the selection is in one. */
  readonly address: string | undefined;
}

/** The link box's target for `selection`. */
export const linkTargetOf = (selection: TextSelection): LinkTarget => ({
  selection,
  address: linkAddressAt(selection),
});

/**
 * The small box that asks for a link's address, above the message box
 * (`anchor`). Add puts `[label](address)` in the text for the selection
 * it opened with (`insertLink`); Remove link, for a link already there,
 * keeps its label. An address no message could open (`linkAddressFrom`)
 * is refused with a line saying so. Escape or a press outside closes it,
 * and the focus goes back to the text.
 */
export function LinkPopover({
  target,
  anchor,
  textarea,
  onClose,
  onApply,
}: {
  target: LinkTarget | null;
  anchor: HTMLElement | null;
  textarea: RefObject<HTMLTextAreaElement | null>;
  onClose: () => void;
  onApply: (next: TextSelection) => void;
}) {
  return (
    <Popover
      open={target !== null}
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
    >
      <PopoverContent
        aria-label={target?.address === undefined ? "Add a link" : "Edit link"}
        anchor={anchor}
        side="top"
        align="start"
        finalFocus={() => textarea.current}
        className="w-80 p-3"
      >
        {target === null ? null : <LinkForm target={target} onClose={onClose} onApply={onApply} />}
      </PopoverContent>
    </Popover>
  );
}

function LinkForm({
  target,
  onClose,
  onApply,
}: {
  target: LinkTarget;
  onClose: () => void;
  onApply: (next: TextSelection) => void;
}) {
  const [typed, setTyped] = useState(target.address ?? "");
  const [refused, setRefused] = useState(false);
  const problemId = useId();

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const address = linkAddressFrom(typed);
    if (address === undefined) {
      setRefused(true);
      return;
    }
    onClose();
    onApply(insertLink(target.selection, address));
  };

  return (
    <form className="flex flex-col gap-2" onSubmit={submit}>
      <div className="flex items-center gap-2">
        <Input
          aria-label="Link address"
          placeholder="https://"
          autoFocus
          value={typed}
          onValueChange={(value: string) => {
            setTyped(value);
            setRefused(false);
          }}
          aria-invalid={refused}
          aria-describedby={refused ? problemId : undefined}
          className="h-8 flex-1"
        />
        <Button type="submit" disabled={typed.trim() === ""}>
          {target.address === undefined ? "Add" : "Save"}
        </Button>
      </div>
      {refused ? (
        <p id={problemId} role="alert" className="text-xs text-destructive">
          Zeke can link only to web and email addresses.
        </p>
      ) : null}
      {target.address === undefined ? null : (
        <Button
          variant="link"
          size="inline"
          className="self-start text-xs"
          onClick={() => {
            onClose();
            onApply(removeLink(target.selection));
          }}
        >
          Remove link
        </Button>
      )}
    </form>
  );
}
