import type { StudioSlideTheme } from "@zeke/shared/studioSlides";
import { type KeyboardEvent, useState } from "react";
import { customTextColor } from "./studio-slides-text-actions.ts";

/** The deck theme's six colours, in the design's order: text, muted, border, surface, accent, background. */
export const slideThemeColours = (theme: StudioSlideTheme) => [
  { name: "Text", color: theme.foreground },
  { name: "Muted text", color: theme.mutedForeground },
  { name: "Border", color: theme.border },
  { name: "Surface", color: theme.surface },
  { name: "Accent", color: theme.accent },
  { name: "Background", color: theme.background },
];

/** The colours chosen lately, newest first, kept while the picker that shows them stays mounted. */
export const useRecentColours = () => {
  const [recent, setRecent] = useState<ReadonlyArray<string>>([]);
  const remember = (color: string) =>
    setRecent((colors) =>
      [color, ...colors.filter((c) => c.toLowerCase() !== color.toLowerCase())].slice(0, 6),
    );
  return { recent, remember };
};

/**
 * What a colour popover holds: the theme's colours, recent ones, any custom
 * value, and None where a colour may be left out.
 */
export function SlideColourChoices({
  theme,
  shown,
  recent = [],
  onColor,
  onNone,
}: {
  readonly theme: StudioSlideTheme;
  /** The colour now, pressed among the swatches; null for none or mixed. */
  readonly shown: string | null;
  readonly recent?: ReadonlyArray<string>;
  readonly onColor: (color: string) => void;
  readonly onNone?: () => void;
}) {
  const [custom, setCustom] = useState("");
  const swatch = (name: string, color: string) => (
    <button
      key={`${name}${color}`}
      type="button"
      aria-label={`${name}, ${color}`}
      aria-pressed={shown?.toLowerCase() === color.toLowerCase()}
      onClick={() => onColor(color)}
      className="size-[26px] shrink-0 rounded-[6px] border border-border outline-offset-2 outline-foreground aria-pressed:outline-2 focus-visible:outline-2 focus-visible:outline-ring"
      style={{ backgroundColor: color }}
    />
  );
  const onCustomKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      const color = customTextColor(custom);
      if (color !== null) {
        onColor(color);
        setCustom("");
      }
    }
  };
  return (
    <>
      <span className="font-semibold text-muted-foreground">Theme colours</span>
      <div className="flex gap-2">
        {slideThemeColours(theme).map(({ name, color }) => swatch(name, color))}
      </div>
      {recent.length > 0 ? (
        <>
          <span className="font-semibold text-muted-foreground">Recent</span>
          <div className="flex gap-2">{recent.map((color) => swatch("Recent", color))}</div>
        </>
      ) : null}
      <div className="h-px shrink-0 bg-border" />
      {onNone !== undefined ? (
        <button
          type="button"
          aria-pressed={shown === null}
          onClick={onNone}
          className="rounded-[5px] px-1 py-0.5 text-left text-[13px]/[18px] text-foreground hover:bg-muted aria-pressed:font-semibold focus-visible:outline-2 focus-visible:outline-ring"
        >
          None
        </button>
      ) : null}
      <label className="flex items-center justify-between gap-2 text-[13px]/[18px] text-foreground">
        Custom colour…
        <input
          aria-label="Custom colour"
          value={custom}
          placeholder={shown ?? (onNone !== undefined ? "" : "Mixed")}
          spellCheck={false}
          onChange={(event) => setCustom(event.target.value)}
          onKeyDown={onCustomKeyDown}
          className="w-20 bg-transparent text-right font-mono text-[12px] text-muted-foreground outline-none placeholder:text-muted-foreground"
        />
      </label>
    </>
  );
}
