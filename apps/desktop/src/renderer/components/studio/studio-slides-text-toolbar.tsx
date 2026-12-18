import {
  studioSlideFontCss,
  studioSlideFontFamilies,
  type StudioSlideFontFamily,
  type StudioSlideTextAlign,
  type StudioSlideTextElement,
  type StudioSlideTheme,
} from "@zeke/shared/studioSlides";
import { ChevronDownIcon } from "lucide-react";
import { type ComponentProps, type MouseEvent, useState } from "react";
import type { SlideTextFormatState } from "../../lib/slideText.ts";
import { Button } from "../ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.tsx";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control.tsx";
import { ToolbarButton, ToolbarSeparator } from "../ui/toolbar.tsx";
import { SlideColourChoices, useRecentColours } from "./studio-slides-colour-picker.tsx";
import {
  type SlideBoxTextChanges,
  slideFontSizes,
  slideTextAligns,
  type SlideTextMark,
  slideTextShortcutKeys,
} from "./studio-slides-text-actions.ts";

export interface StudioSlidesTextToolbarProps {
  /** The text box the tools act on; null dims them. */
  readonly box: StudioSlideTextElement | null;
  readonly theme: StudioSlideTheme;
  readonly format: SlideTextFormatState;
  readonly onToggleMark: (mark: SlideTextMark) => void;
  readonly onColor: (color: string) => void;
  readonly onToggleBullets: () => void;
  readonly onBoxText: (changes: SlideBoxTextChanges) => void;
}

/** The family name a theme font is shown by, such as "Geist". */
export const slideFontName = (family: StudioSlideFontFamily, theme: StudioSlideTheme): string =>
  studioSlideFontCss(family, theme)
    .split(",")[0]!
    .trim()
    .replaceAll(/^["']|["']$/g, "");

/** The Bold, Italic and Underline buttons: name, and how the letter on each is drawn. */
const markTools: Readonly<
  Record<SlideTextMark, { label: string; glyph: string; glyphClass: string }>
> = {
  bold: { label: "Bold", glyph: "B", glyphClass: "font-bold" },
  italic: {
    label: "Italic",
    glyph: "I",
    glyphClass: "font-[Georgia,serif] italic",
  },
  underline: {
    label: "Underline",
    glyph: "U",
    glyphClass: "underline underline-offset-2",
  },
};

/** Keeps the caret in the text: a press on a tool does not take focus from it. */
export const keepTextFocus = (event: MouseEvent) => event.preventDefault();

export const slideTextToolClass =
  "size-[30px] shrink-0 p-0 text-[15px]/[18px] text-foreground/75 aria-pressed:bg-accent aria-pressed:text-foreground";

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

/** Props a toolbar passes to its buttons, for focus moving between them. */
type ToolProps = Omit<ComponentProps<typeof Button>, "onClick" | "children">;

/** A press on Bold, Italic or Underline, for the toolbar or the narrow pane's Format drawer. */
export function SlideMarkButton({
  mark,
  pressed,
  disabled,
  onPress,
  ...toolProps
}: ToolProps & {
  readonly mark: SlideTextMark;
  readonly pressed: boolean;
  readonly disabled: boolean;
  readonly onPress: (mark: SlideTextMark) => void;
}) {
  const { label, glyph, glyphClass } = markTools[mark];
  return (
    <Button
      {...toolProps}
      type="button"
      variant="ghost"
      size="md"
      aria-label={label}
      aria-keyshortcuts={slideTextShortcutKeys[mark]}
      aria-pressed={!disabled && pressed}
      disabled={disabled}
      onMouseDown={keepTextFocus}
      onClick={() => onPress(mark)}
      className={slideTextToolClass}
    >
      <span aria-hidden="true" className={glyphClass}>
        {glyph}
      </span>
    </Button>
  );
}

/** The Bullets button, for the toolbar or the narrow pane's Format drawer. */
export function SlideBulletsButton({
  pressed,
  disabled,
  onPress,
  ...toolProps
}: ToolProps & {
  readonly pressed: boolean;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Button
      {...toolProps}
      type="button"
      variant="ghost"
      size="md"
      aria-label="Bullets"
      aria-keyshortcuts={slideTextShortcutKeys.bullets}
      aria-pressed={!disabled && pressed}
      disabled={disabled}
      onMouseDown={keepTextFocus}
      onClick={onPress}
      className={slideTextToolClass}
    >
      <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="5" cy="7" r="1.5" fill="currentColor" />
        <circle cx="5" cy="12" r="1.5" fill="currentColor" />
        <circle cx="5" cy="17" r="1.5" fill="currentColor" />
        <path
          d="M10 7h10M10 12h10M10 17h10"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
        />
      </svg>
    </Button>
  );
}

/** The font menu's choices: the theme's three fonts, each shown in itself. */
export function SlideFontItems({
  family,
  theme,
  onBoxText,
}: {
  readonly family: StudioSlideFontFamily;
  readonly theme: StudioSlideTheme;
  readonly onBoxText: (changes: SlideBoxTextChanges) => void;
}) {
  return (
    <DropdownMenuRadioGroup<StudioSlideFontFamily>
      value={family}
      onValueChange={(fontFamily) => onBoxText({ fontFamily })}
    >
      <DropdownMenuLabel>Font</DropdownMenuLabel>
      {studioSlideFontFamilies.map((choice) => (
        <DropdownMenuRadioItem key={choice} value={choice} closeOnSelect>
          <span style={{ fontFamily: studioSlideFontCss(choice, theme) }}>
            {slideFontName(choice, theme)}
          </span>
        </DropdownMenuRadioItem>
      ))}
    </DropdownMenuRadioGroup>
  );
}

/**
 * The toolbar's text group, as in the design: font, size, bold, italic,
 * underline, colour, bullets and alignment. They act on the selected
 * characters while a box is edited, else on all of its text. Line spacing is
 * in the Format panel; in a narrow pane all of them are, in its drawer.
 */
export function StudioSlidesTextToolbar({
  box,
  theme,
  format,
  onToggleMark,
  onColor,
  onToggleBullets,
  onBoxText,
}: StudioSlidesTextToolbarProps) {
  const disabled = box === null;
  const family = box?.fontFamily ?? "sans";
  const size = box?.fontSize ?? 20;
  const align = box?.align ?? "left";
  const fieldClass =
    "h-7 shrink-0 justify-between gap-1 border border-border px-2 text-[13px]/[18px] font-normal text-foreground [&_svg]:size-2.5 [&_svg]:text-muted-foreground";

  return (
    <>
      <ToolbarSeparator />
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="md"
              aria-label={`Font, ${slideFontName(family, theme)}`}
              disabled={disabled}
              className={`${fieldClass} w-[104px]`}
            />
          }
        >
          <span className="truncate">{slideFontName(family, theme)}</span>
          <ChevronDownIcon aria-hidden="true" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="min-w-40">
          <SlideFontItems family={family} theme={theme} onBoxText={onBoxText} />
        </DropdownMenuContent>
      </DropdownMenu>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="md"
              aria-label={`Size, ${size}`}
              disabled={disabled}
              className={`${fieldClass} w-[52px]`}
            />
          }
        >
          {size}
          <ChevronDownIcon aria-hidden="true" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="max-h-80 min-w-20 overflow-y-auto">
          <DropdownMenuRadioGroup
            value={String(size)}
            onValueChange={(value) => onBoxText({ fontSize: Number(value) })}
          >
            <DropdownMenuLabel>Size</DropdownMenuLabel>
            {slideFontSizes.map((choice) => (
              <DropdownMenuRadioItem key={choice} value={String(choice)} closeOnSelect>
                {choice}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      {(["bold", "italic", "underline"] as const).map((mark) => (
        <ToolbarButton
          key={mark}
          render={
            <SlideMarkButton
              mark={mark}
              pressed={format[mark]}
              disabled={disabled}
              onPress={onToggleMark}
            />
          }
        />
      ))}
      <ColourMenu
        theme={theme}
        defaultColor={box?.color ?? theme.foreground}
        format={format}
        disabled={disabled}
        onColor={onColor}
      />
      <ToolbarButton
        render={
          <SlideBulletsButton
            pressed={format.bullets}
            disabled={disabled}
            onPress={onToggleBullets}
          />
        }
      />
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="md"
              aria-label="Alignment"
              disabled={disabled}
              className={slideTextToolClass}
            />
          }
        >
          <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
            <path
              d={slideAlignIconPath(align)}
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
            />
          </svg>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="min-w-40">
          <DropdownMenuRadioGroup<StudioSlideTextAlign>
            value={align}
            onValueChange={(value) => onBoxText({ align: value })}
          >
            <DropdownMenuLabel>Alignment</DropdownMenuLabel>
            {slideTextAligns.map((choice) => (
              <DropdownMenuRadioItem key={choice.align} value={choice.align} closeOnSelect>
                {choice.label}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      <ToolbarSeparator />
    </>
  );
}

/** Text colour: the theme's six colours, recent ones, and any custom value. */
export function ColourMenu({
  theme,
  defaultColor,
  format,
  disabled,
  onColor,
}: {
  readonly theme: StudioSlideTheme;
  /** The colour text without its own colour shows: the box's, else the theme's. */
  readonly defaultColor: string;
  readonly format: SlideTextFormatState;
  readonly disabled: boolean;
  readonly onColor: (color: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const { recent, remember } = useRecentColours();
  const shown = format.color === null ? null : (format.color ?? defaultColor);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="md"
            aria-label="Text colour"
            aria-haspopup="dialog"
            disabled={disabled}
            className={`${slideTextToolClass} flex-col gap-px`}
          />
        }
      >
        <span aria-hidden="true" className="text-[14px]/[15px] font-semibold">
          A
        </span>
        <span
          aria-hidden="true"
          className="h-[3px] w-[14px] rounded-[1px] border border-border/60"
          style={{ backgroundColor: shown ?? "transparent" }}
        />
      </PopoverTrigger>
      <PopoverContent
        aria-label="Text colour"
        side="bottom"
        align="start"
        className="flex w-[232px] flex-col gap-2.5 rounded-[10px] p-3 text-[12px]/4"
      >
        <SlideColourChoices
          theme={theme}
          shown={shown}
          recent={recent}
          onColor={(color) => {
            onColor(color);
            remember(color);
            setOpen(false);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}
