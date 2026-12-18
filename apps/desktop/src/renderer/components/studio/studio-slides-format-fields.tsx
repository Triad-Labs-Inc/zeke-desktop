import { roundTenth } from "@zeke/shared/studioSlidesGeometry";
import type { StudioSlideTextAlign, StudioSlideTheme } from "@zeke/shared/studioSlides";
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.tsx";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control.tsx";
import {
  type SlideColourChoiceList,
  SlideColourChoices,
  type SlideColourReset,
  slideThemeColours,
  useRecentColours,
} from "./studio-slides-colour-picker.tsx";
import { slideTextAligns } from "./studio-slides-text-actions.ts";

/**
 * The fields the Format panel is built from. Each changes nothing until it is
 * committed, so one commit is one edit and one undo step.
 */

/** A part of the panel under a small heading, with a line below it. */
export function FormatSection({
  label,
  heading,
  last = false,
  children,
}: {
  /** Names the section for screen readers. */
  readonly label: string;
  /** Shown above it; none when the panel's title already says it. */
  readonly heading?: string;
  readonly last?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <section
      aria-label={label}
      className={cn(
        "flex flex-col gap-2.5 px-4 pb-3.5 pt-3",
        last ? null : "border-b border-border",
      )}
    >
      {heading !== undefined ? (
        <h4 className="font-semibold text-muted-foreground">{heading}</h4>
      ) : null}
      {children}
    </section>
  );
}

/** A property's name on the left and its control on the right, as in the design. */
export function FormatRow({
  label,
  labelId,
  children,
}: {
  readonly label: string;
  /** For a control named by the row's label, such as a switch. */
  readonly labelId?: string;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex min-h-7 items-center justify-between gap-2">
      <span id={labelId} className="text-[13px]/[18px] text-muted-foreground">
        {label}
      </span>
      <div className="flex min-w-0 items-center gap-1.5">{children}</div>
    </div>
  );
}

export function PanelButton({
  disabled,
  pressed,
  destructive = false,
  onClick,
  children,
}: {
  readonly disabled: boolean;
  readonly pressed?: boolean;
  /** Removes something, such as a table row: its label is red. */
  readonly destructive?: boolean;
  readonly onClick: () => void;
  readonly children: string;
}) {
  return (
    <Button
      type="button"
      variant="outline"
      size="md"
      disabled={disabled}
      aria-pressed={pressed}
      onClick={onClick}
      className={cn(
        "h-auto px-2 py-[3px] text-[12px]/[18px] font-normal aria-pressed:bg-accent",
        destructive ? "text-destructive" : null,
      )}
    >
      {children}
    </Button>
  );
}

/** The lines an alignment icon draws, left, centred or right. */
export const slideAlignIconPath = (align: StudioSlideTextAlign): string =>
  align === "center"
    ? "M4 6h16M7 10h10M4 14h16M7 18h10"
    : align === "right"
      ? "M4 6h16M10 10h10M4 14h16M10 18h10"
      : "M4 6h16M4 10h10M4 14h16M4 18h10";

/** Left, centre and right as three joined buttons, as the Format panel shows them. */
export function SlideAlignControl({
  label,
  value,
  disabled,
  onChange,
}: {
  readonly label: string;
  readonly value: StudioSlideTextAlign;
  readonly disabled: boolean;
  readonly onChange: (align: StudioSlideTextAlign) => void;
}) {
  return (
    <SegmentedControl<StudioSlideTextAlign>
      aria-label={label}
      value={value}
      disabled={disabled}
      onValueChange={(align) => {
        if (align !== null) {
          onChange(align);
        }
      }}
      className="shrink-0 gap-0 rounded-[5px] border border-border bg-transparent p-0"
    >
      {slideTextAligns.map((choice) => (
        <SegmentedControlItem
          key={choice.align}
          value={choice.align}
          aria-label={choice.label}
          className="h-[26px] w-7 rounded-none px-0 data-checked:bg-accent data-checked:shadow-none"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path
              d={slideAlignIconPath(choice.align)}
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
            />
          </svg>
        </SegmentedControlItem>
      ))}
    </SegmentedControl>
  );
}

/**
 * Typing changes nothing until Enter or leaving the field; Escape puts the
 * value back and keeps the editor open. While something is typed and not yet
 * applied, undo is the field's own. A field that goes away mid-edit, as the
 * Format panel does when the window narrows, applies what was typed: no blur
 * comes then.
 */
const useDraft = (shown: string, commit: (typed: string) => void) => {
  const [draft, setDraft] = useState<string | null>(null);
  const pending = useRef<{ draft: string | null; commit: (typed: string) => void }>({
    draft: null,
    commit,
  });
  useLayoutEffect(() => {
    pending.current = { draft, commit };
  });
  useEffect(
    () => () => {
      const left = pending.current;
      pending.current = { draft: null, commit: left.commit };
      if (left.draft !== null) {
        left.commit(left.draft);
      }
    },
    [],
  );
  const finish = () => {
    if (draft !== null) {
      pending.current = { draft: null, commit };
      setDraft(null);
      commit(draft);
    }
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      finish();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      pending.current = { draft: null, commit };
      setDraft(null);
    } else if (
      draft !== null &&
      (event.metaKey || event.ctrlKey) &&
      ["z", "y"].includes(event.key.toLowerCase())
    ) {
      event.stopPropagation();
    }
  };
  return {
    value: draft ?? shown,
    onChange: (event: { readonly target: { readonly value: string } }) =>
      setDraft(event.target.value),
    onBlur: finish,
    onKeyDown,
  };
};

/**
 * A number in slide units, a percentage or points. A value that is not a
 * number is ignored, and so is one that rounds to the value already there.
 */
export function NumberField({
  label,
  name,
  value,
  unit = "",
  disabled,
  layout = "boxed",
  onCommit,
}: {
  /** Shown before the value in the boxed layout, such as "X". */
  readonly label?: string;
  readonly name: string;
  /** Null when the selected objects differ, as rotations can. */
  readonly value: number | null;
  readonly unit?: string;
  readonly disabled: boolean;
  /** "boxed" fills a grid cell, as Position and size, "outlined" too with a border; "row" sits at a row's right end. */
  readonly layout?: "boxed" | "outlined" | "row";
  readonly onCommit: (value: number) => void;
}) {
  const shown = value === null ? "" : `${roundTenth(value)}${unit}`;
  const field = useDraft(shown, (typed) => {
    const parsed = Number.parseFloat(typed.replaceAll(unit.trim(), "").trim());
    if (Number.isFinite(parsed) && (value === null || roundTenth(parsed) !== roundTenth(value))) {
      onCommit(parsed);
    }
  });
  const input = (
    <input
      aria-label={name}
      inputMode="decimal"
      disabled={disabled}
      placeholder={value === null ? "Mixed" : undefined}
      {...field}
      className={cn(
        "min-w-0 bg-transparent text-foreground outline-none disabled:opacity-60",
        layout === "row" ? "w-full text-right" : "w-full",
      )}
    />
  );
  if (layout === "row") {
    return (
      <label className="flex h-7 w-[72px] items-center rounded-[5px] px-2 text-[13px]/[18px] hover:bg-muted focus-within:bg-muted focus-within:ring-2 focus-within:ring-ring/50">
        {input}
      </label>
    );
  }
  return (
    <label
      className={cn(
        "flex h-7 min-w-0 flex-1 basis-0 items-center gap-1.5 rounded-[5px] px-2 text-[13px]/[18px] focus-within:ring-2 focus-within:ring-ring/50",
        layout === "outlined" ? "border border-border" : "bg-muted",
      )}
    >
      {label !== undefined ? (
        <span aria-hidden="true" className="text-muted-foreground">
          {label}
        </span>
      ) : null}
      {input}
    </label>
  );
}

/** One line of text, such as an image's description or a shape's text. */
export function TextField({
  name,
  value,
  placeholder,
  maxLength,
  disabled,
  layout = "boxed",
  onCommit,
}: {
  readonly name: string;
  readonly value: string;
  readonly placeholder?: string;
  readonly maxLength: number;
  readonly disabled: boolean;
  /** "boxed" fills the panel's width with a border; "row" sits at a row's right end, as a chart's title. */
  readonly layout?: "boxed" | "row";
  readonly onCommit: (value: string) => void;
}) {
  const field = useDraft(value, (typed) => {
    if (typed !== value) {
      onCommit(typed);
    }
  });
  return (
    <input
      aria-label={name}
      disabled={disabled}
      maxLength={maxLength}
      placeholder={placeholder}
      {...field}
      className={cn(
        "rounded-[5px] bg-transparent px-2 text-[13px]/[18px] text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-60",
        layout === "row"
          ? "h-7 w-[180px] text-right hover:bg-muted focus:bg-muted"
          : "h-[30px] w-full border border-border",
      )}
    />
  );
}

/** The name a colour shows by: its theme role, else its value. */
export const slideColourName = (color: string, theme: StudioSlideTheme): string =>
  slideThemeColours(theme).find((choice) => choice.color.toLowerCase() === color.toLowerCase())
    ?.name ?? color.toUpperCase();

/**
 * A colour as a swatch and its name, which opens the colour choices. With
 * `onNone` it also offers None, as a border may have; with `reset`, a way
 * back to a default colour, as a chart's series has.
 */
export function ColourField({
  name,
  color,
  theme,
  disabled,
  label,
  choices,
  onColor,
  onNone,
  reset,
}: {
  readonly name: string;
  /** Null for none, or for mixed colours where there is no None. */
  readonly color: string | null;
  readonly theme: StudioSlideTheme;
  readonly disabled: boolean;
  /** Shown on the button in place of the colour's name, such as a chart series' name. */
  readonly label?: string;
  /** The swatches offered; the theme's colours when left out. */
  readonly choices?: SlideColourChoiceList;
  readonly onColor: (color: string) => void;
  readonly onNone?: () => void;
  readonly reset?: SlideColourReset;
}) {
  const [open, setOpen] = useState(false);
  const { recent, remember } = useRecentColours();
  // Null is none where a colour may be left out, else the selection's mixed colours.
  const shownName =
    color !== null ? slideColourName(color, theme) : onNone !== undefined ? "None" : "Mixed";
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="outline"
            size="md"
            aria-label={`${name}, ${shownName}`}
            aria-haspopup="dialog"
            disabled={disabled}
            className="h-7 max-w-[160px] gap-2 px-2 text-[13px]/[18px] font-normal"
          />
        }
      >
        {color !== null ? (
          <span
            aria-hidden="true"
            className="size-3.5 shrink-0 rounded-[3px] border border-border/60"
            style={{ backgroundColor: color }}
          />
        ) : null}
        <span className="truncate">{label ?? shownName}</span>
      </PopoverTrigger>
      <PopoverContent
        aria-label={name}
        side="bottom"
        align="end"
        className="flex w-[232px] flex-col gap-2.5 rounded-[10px] p-3 text-[12px]/4"
      >
        <SlideColourChoices
          theme={theme}
          shown={color}
          recent={recent}
          choices={choices}
          reset={
            reset === undefined
              ? undefined
              : {
                  ...reset,
                  onReset: () => {
                    reset.onReset();
                    setOpen(false);
                  },
                }
          }
          onColor={(chosen) => {
            onColor(chosen);
            remember(chosen);
            setOpen(false);
          }}
          onNone={
            onNone === undefined
              ? undefined
              : () => {
                  onNone();
                  setOpen(false);
                }
          }
        />
      </PopoverContent>
    </Popover>
  );
}
