import {
  type StudioSlideTextAlign,
  type StudioSlideTextElement,
  type StudioSlideTheme,
} from "@zeke/shared/studioSlides";
import { ChevronDownIcon } from "lucide-react";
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
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control.tsx";
import {
  ColourField,
  FormatRow,
  FormatSection,
  NumberField,
} from "./studio-slides-format-fields.tsx";
import {
  type SlideBoxTextChanges,
  slideLineSpacings,
  slideTextAligns,
  type SlideTextMark,
} from "./studio-slides-text-actions.ts";
import {
  SlideBulletsButton,
  slideAlignIconPath,
  slideFontName,
  SlideFontItems,
  SlideMarkButton,
} from "./studio-slides-text-toolbar.tsx";

/** What the Text section changes: the same tools the toolbar uses. */
export interface SlideTextFormatTools {
  readonly box: StudioSlideTextElement;
  readonly format: SlideTextFormatState;
  readonly onToggleMark: (mark: SlideTextMark) => void;
  readonly onColor: (color: string) => void;
  readonly onToggleBullets: () => void;
  readonly onBoxText: (changes: SlideBoxTextChanges) => void;
}

const smallestFontSize = 8;
const largestFontSize = 160;

/**
 * The Format panel's Text section, as in the design: font and size, colour
 * and alignment, and line spacing. In a narrow pane, where the toolbar has no
 * room for them, it also holds bold, italic, underline and bullets.
 */
export function StudioSlidesTextFormat({
  tools,
  theme,
  canEdit,
  withMarks,
}: {
  readonly tools: SlideTextFormatTools;
  readonly theme: StudioSlideTheme;
  readonly canEdit: boolean;
  readonly withMarks: boolean;
}) {
  const { box, format, onBoxText } = tools;
  const disabled = !canEdit;
  const family = box.fontFamily ?? "sans";
  const lineHeight = box.lineHeight ?? 1.35;
  const shownColour =
    format.color === null ? null : (format.color ?? box.color ?? theme.foreground);
  return (
    <FormatSection label="Text" heading="Text">
      <div className="flex gap-2">
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                type="button"
                variant="outline"
                size="md"
                aria-label={`Font, ${slideFontName(family, theme)}`}
                disabled={disabled}
                className="h-7 min-w-0 flex-[2] basis-0 justify-between gap-1 px-2 text-[13px]/[18px] font-normal [&_svg]:size-2.5 [&_svg]:text-muted-foreground"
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
        <NumberField
          name="Font size"
          layout="outlined"
          value={box.fontSize ?? 20}
          disabled={disabled}
          onCommit={(size) =>
            onBoxText({
              fontSize: Math.round(Math.min(largestFontSize, Math.max(smallestFontSize, size))),
            })
          }
        />
      </div>
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <ColourField
            name="Text colour"
            color={shownColour}
            theme={theme}
            disabled={disabled}
            onColor={tools.onColor}
          />
        </div>
        <SegmentedControl<StudioSlideTextAlign>
          aria-label="Alignment"
          value={box.align ?? "left"}
          disabled={disabled}
          onValueChange={(align) => {
            if (align !== null) {
              onBoxText({ align });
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
      </div>
      <FormatRow label="Line spacing">
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="md"
                aria-label={`Line spacing, ${lineHeight}`}
                disabled={disabled}
                className="h-7 gap-1 px-2 text-[13px]/[18px] font-normal text-foreground [&_svg]:size-2.5 [&_svg]:text-muted-foreground"
              />
            }
          >
            {lineHeight}
            <ChevronDownIcon aria-hidden="true" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-28">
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
          </DropdownMenuContent>
        </DropdownMenu>
      </FormatRow>
      {withMarks ? (
        <div className="flex gap-0.5">
          {(["bold", "italic", "underline"] as const).map((mark) => (
            <SlideMarkButton
              key={mark}
              mark={mark}
              pressed={format[mark]}
              disabled={disabled}
              onPress={tools.onToggleMark}
            />
          ))}
          <SlideBulletsButton
            pressed={format.bullets}
            disabled={disabled}
            onPress={tools.onToggleBullets}
          />
        </div>
      ) : null}
    </FormatSection>
  );
}
