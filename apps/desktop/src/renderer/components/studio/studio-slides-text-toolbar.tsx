import {
  studioSlideFontCss,
  studioSlideFontFamilies,
  type StudioSlideFontFamily,
  type StudioSlideTextAlign,
  type StudioSlideTextElement,
  type StudioSlideTheme,
} from "@zeke/shared/studioSlides";
import { ChevronDownIcon } from "lucide-react";
import { type KeyboardEvent, type MouseEvent, useState } from "react";
import type { SlideTextFormatState } from "../../lib/slideText.ts";
import { Button } from "../ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.tsx";
import { ToolbarButton, ToolbarSeparator } from "../ui/toolbar.tsx";
import {
  customTextColor,
  type SlideBoxTextChanges,
  slideFontSizes,
  slideLineSpacings,
  slideTextAligns,
  type SlideTextMark,
  slideTextShortcutKeys,
} from "./studio-slides-text-actions.ts";

export interface StudioSlidesTextToolbarProps {
  /** The text box the tools act on; null dims them. */
  readonly box: StudioSlideTextElement | null;
  readonly theme: StudioSlideTheme;
  readonly format: SlideTextFormatState;
  /** In a narrow pane font and size share one menu, with bullets and alignment. */
  readonly compact: boolean;
  readonly onToggleMark: (mark: SlideTextMark) => void;
  readonly onColor: (color: string) => void;
  readonly onToggleBullets: () => void;
  readonly onBoxText: (changes: SlideBoxTextChanges) => void;
}

/** The family name a theme font is shown by, such as "Geist". */
const fontName = (family: StudioSlideFontFamily, theme: StudioSlideTheme): string =>
  studioSlideFontCss(family, theme)
    .split(",")[0]!
    .trim()
    .replaceAll(/^["']|["']$/g, "");

/** The deck theme's six colours, in the design's order: text, muted, border, surface, accent, background. */
const themeColors = (theme: StudioSlideTheme) => [
  { name: "Text", color: theme.foreground },
  { name: "Muted text", color: theme.mutedForeground },
  { name: "Border", color: theme.border },
  { name: "Surface", color: theme.surface },
  { name: "Accent", color: theme.accent },
  { name: "Background", color: theme.background },
];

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

/** The Bullets tool's name, as a button in the toolbar or an item in the narrow pane's menu. */
const bulletsLabel = "Bullets";

/** Keeps the caret in the text: a press on a tool does not take focus from it. */
const keepTextFocus = (event: MouseEvent) => event.preventDefault();

const toolClass =
  "size-[30px] shrink-0 p-0 text-[15px]/[18px] text-foreground/75 aria-pressed:bg-accent aria-pressed:text-foreground";

/**
 * The toolbar's text group, as in the design: font, size, bold, italic,
 * underline, colour, bullets, and alignment with line spacing. They act on
 * the selected characters while a box is edited, else on all of its text.
 */
export function StudioSlidesTextToolbar({
  box,
  theme,
  format,
  compact,
  onToggleMark,
  onColor,
  onToggleBullets,
  onBoxText,
}: StudioSlidesTextToolbarProps) {
  const disabled = box === null;
  const family = box?.fontFamily ?? "sans";
  const size = box?.fontSize ?? 20;
  const align = box?.align ?? "left";
  const lineHeight = box?.lineHeight ?? 1.35;
  const fieldClass =
    "h-7 shrink-0 justify-between gap-1 border border-border px-2 text-[13px]/[18px] font-normal text-foreground [&_svg]:size-2.5 [&_svg]:text-muted-foreground";

  const fontItems = (
    <DropdownMenuRadioGroup<StudioSlideFontFamily>
      value={family}
      onValueChange={(fontFamily) => onBoxText({ fontFamily })}
    >
      <DropdownMenuLabel>Font</DropdownMenuLabel>
      {studioSlideFontFamilies.map((choice) => (
        <DropdownMenuRadioItem key={choice} value={choice} closeOnSelect>
          <span style={{ fontFamily: studioSlideFontCss(choice, theme) }}>
            {fontName(choice, theme)}
          </span>
        </DropdownMenuRadioItem>
      ))}
    </DropdownMenuRadioGroup>
  );
  const sizeItems = (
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
  );
  const paragraphItems = (
    <>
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
      <DropdownMenuSeparator />
      <DropdownMenuRadioGroup
        value={String(lineHeight)}
        onValueChange={(value) => onBoxText({ lineHeight: Number(value) })}
      >
        <DropdownMenuLabel>Line spacing</DropdownMenuLabel>
        {slideLineSpacings.map((choice) => (
          <DropdownMenuRadioItem key={choice} value={String(choice)} closeOnSelect>
            {choice}
          </DropdownMenuRadioItem>
        ))}
      </DropdownMenuRadioGroup>
    </>
  );

  const markButton = (mark: SlideTextMark) => {
    const { label, glyph, glyphClass } = markTools[mark];
    return (
      <ToolbarButton
        render={
          <Button
            type="button"
            variant="ghost"
            size="md"
            aria-label={label}
            aria-keyshortcuts={slideTextShortcutKeys[mark]}
            aria-pressed={!disabled && format[mark]}
            disabled={disabled}
            onMouseDown={keepTextFocus}
            onClick={() => onToggleMark(mark)}
            className={toolClass}
          />
        }
      >
        <span aria-hidden="true" className={glyphClass}>
          {glyph}
        </span>
      </ToolbarButton>
    );
  };

  return (
    <>
      {compact ? null : <ToolbarSeparator />}
      {compact ? (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="md"
                aria-label={`Text, ${fontName(family, theme)} ${size}`}
                disabled={disabled}
                className={fieldClass}
              />
            }
          >
            {fontName(family, theme)} · {size}
            <ChevronDownIcon aria-hidden="true" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-h-96 min-w-44 overflow-y-auto">
            {fontItems}
            <DropdownMenuSeparator />
            {sizeItems}
            <DropdownMenuSeparator />
            <DropdownMenuCheckboxItem
              value="bullets"
              checked={format.bullets}
              onCheckedChange={onToggleBullets}
              closeOnSelect
            >
              {bulletsLabel}
            </DropdownMenuCheckboxItem>
            <DropdownMenuSeparator />
            {paragraphItems}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        <>
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="md"
                  aria-label={`Font, ${fontName(family, theme)}`}
                  disabled={disabled}
                  className={`${fieldClass} w-[104px]`}
                />
              }
            >
              <span className="truncate">{fontName(family, theme)}</span>
              <ChevronDownIcon aria-hidden="true" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="min-w-40">
              {fontItems}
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
              {sizeItems}
            </DropdownMenuContent>
          </DropdownMenu>
        </>
      )}
      {markButton("bold")}
      {markButton("italic")}
      {markButton("underline")}
      <ColourMenu
        theme={theme}
        defaultColor={box?.color ?? theme.foreground}
        format={format}
        disabled={disabled}
        onColor={onColor}
      />
      {compact ? null : (
        <>
          <ToolbarButton
            render={
              <Button
                type="button"
                variant="ghost"
                size="md"
                aria-label={bulletsLabel}
                aria-keyshortcuts={slideTextShortcutKeys.bullets}
                aria-pressed={!disabled && format.bullets}
                disabled={disabled}
                onMouseDown={keepTextFocus}
                onClick={onToggleBullets}
                className={toolClass}
              />
            }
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
          </ToolbarButton>
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="md"
                  aria-label="Alignment and line spacing"
                  disabled={disabled}
                  className={toolClass}
                />
              }
            >
              <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
                <path
                  d={
                    align === "center"
                      ? "M4 6h16M7 10h10M4 14h16M7 18h10"
                      : align === "right"
                        ? "M4 6h16M10 10h10M4 14h16M10 18h10"
                        : "M4 6h16M4 10h10M4 14h16M4 18h10"
                  }
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                />
              </svg>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="min-w-40">
              {paragraphItems}
            </DropdownMenuContent>
          </DropdownMenu>
        </>
      )}
      {compact ? null : <ToolbarSeparator />}
    </>
  );
}

/** Text colour: the theme's six colours, recent ones, and any custom value. */
function ColourMenu({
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
  const [recent, setRecent] = useState<ReadonlyArray<string>>([]);
  const [custom, setCustom] = useState("");
  const shown = format.color === null ? null : (format.color ?? defaultColor);
  const choose = (color: string) => {
    onColor(color);
    setRecent((colors) =>
      [color, ...colors.filter((c) => c.toLowerCase() !== color.toLowerCase())].slice(0, 6),
    );
    setOpen(false);
  };
  const swatch = (name: string, color: string) => (
    <button
      key={`${name}${color}`}
      type="button"
      aria-label={`${name}, ${color}`}
      aria-pressed={shown?.toLowerCase() === color.toLowerCase()}
      onClick={() => choose(color)}
      className="size-[26px] shrink-0 rounded-[6px] border border-border outline-offset-2 outline-foreground aria-pressed:outline-2 focus-visible:outline-2 focus-visible:outline-ring"
      style={{ backgroundColor: color }}
    />
  );
  const onCustomKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      const color = customTextColor(custom);
      if (color !== null) {
        choose(color);
        setCustom("");
      }
    }
  };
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
            className={`${toolClass} flex-col gap-px`}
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
        <span className="font-semibold text-muted-foreground">Theme colours</span>
        <div className="flex gap-2">
          {themeColors(theme).map(({ name, color }) => swatch(name, color))}
        </div>
        {recent.length > 0 ? (
          <>
            <span className="font-semibold text-muted-foreground">Recent</span>
            <div className="flex gap-2">{recent.map((color) => swatch("Recent", color))}</div>
          </>
        ) : null}
        <div className="h-px shrink-0 bg-border" />
        <label className="flex items-center justify-between gap-2 text-[13px]/[18px] text-foreground">
          Custom colour…
          <input
            aria-label="Custom colour"
            value={custom}
            placeholder={shown ?? "Mixed"}
            spellCheck={false}
            onChange={(event) => setCustom(event.target.value)}
            onKeyDown={onCustomKeyDown}
            className="w-20 bg-transparent text-right font-mono text-[12px] text-muted-foreground outline-none placeholder:text-muted-foreground"
          />
        </label>
      </PopoverContent>
    </Popover>
  );
}
