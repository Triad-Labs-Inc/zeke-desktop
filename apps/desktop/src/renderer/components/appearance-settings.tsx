import type { FontChoice, ThemeChoice } from "@zeke/shared";
import { MinusIcon, PlusIcon } from "lucide-react";
import { useId } from "react";
import { fontChoices, fontLabels } from "../../fontChoice.ts";
import { type AppearanceController, themeLabels } from "../lib/useAppearance.ts";
import { zoomShortcutLabels } from "../lib/useSettings.ts";
import { useWindowZoom } from "../lib/useWindowZoom.ts";
import { cn } from "../lib/utils.ts";
import { Notice } from "./notice.tsx";
import { SettingsCard, SettingsGroup, SettingsRow } from "./settings-rows.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { SegmentedControl, SegmentedControlItem } from "./ui/segmented-control.tsx";

/**
 * Settings' Appearance section, how the window looks on this computer: the
 * theme, as three pictures of the window, the font, as three samples, and the zoom.
 */
export function AppearanceSettings({ appearance }: { appearance: AppearanceController }) {
  return (
    <div className="flex flex-col gap-6">
      <ThemeTiles appearance={appearance} />
      <FontTiles appearance={appearance} />
      <ZoomSettings />
      <Notice text={appearance.notice} />
    </div>
  );
}

const themeChoices: ReadonlyArray<ThemeChoice> = ["system", "light", "dark"];

/** The quiet word beside a picture that is not the chosen one. */
const themeCaptions: Record<ThemeChoice, string> = {
  system: "Auto",
  light: "Paper",
  dark: "Charcoal",
};

// One below another in a narrow window, such as the smallest one zoomed in.
const tilesClass =
  "grid-cols-3 grid-flow-row gap-3.5 rounded-none bg-transparent p-0 max-[760px]:grid-cols-1";

/** A choice drawn as a tile, for the theme's pictures and the font's samples. */
const tileClass = cn(
  "h-auto flex-col items-stretch justify-start gap-2.5 rounded-xl border bg-card p-3 text-left whitespace-normal text-foreground",
  "hover:not-data-checked:border-border-strong",
  // The chosen tile: its outline twice as strong, never a stripe.
  "data-checked:border-primary data-checked:bg-card-fill data-checked:shadow-[0_0_0_1px_var(--primary)]",
);

/**
 * The Theme group: System, Light and Dark as a radio group of
 * pictures of the window, the chosen one outlined with "Active" beside
 * its name. Choosing one changes the theme at once.
 * Arrow keys move the choice, as in any radio group.
 */
function ThemeTiles({ appearance }: { appearance: AppearanceController }) {
  const titleId = useId();
  const chosen = appearance.view?.theme ?? "system";
  const choose = (theme: ThemeChoice | null) => {
    if (theme !== null) {
      void appearance.act(() => window.zeke.setTheme(theme));
    }
  };
  return (
    <SettingsGroup label="Theme" labelId={titleId}>
      <SegmentedControl<ThemeChoice>
        aria-labelledby={titleId}
        value={chosen}
        onValueChange={choose}
        className={tilesClass}
      >
        {themeChoices.map((theme) => (
          <SegmentedControlItem
            key={theme}
            value={theme}
            aria-label={themeLabels[theme]}
            className={tileClass}
          >
            <ThemePicture theme={theme} />
            <span className="flex min-w-0 items-center justify-between gap-2">
              <span className="truncate text-detail font-semibold">{themeLabels[theme]}</span>
              {theme === chosen ? (
                <Badge
                  aria-hidden="true"
                  className="shrink overflow-hidden px-[7px] py-px font-semibold"
                >
                  Active
                </Badge>
              ) : (
                <span aria-hidden="true" className="text-xs text-muted-foreground">
                  {themeCaptions[theme]}
                </span>
              )}
            </span>
          </SegmentedControlItem>
        ))}
      </SegmentedControl>
    </SettingsGroup>
  );
}

/** Each font by name, so a sample shows its own whichever the window is in. */
const fontSampleClass: Record<FontChoice, string> = {
  default: "font-[Geist_Variable,sans-serif]",
  opendyslexic: "font-[OpenDyslexic,sans-serif]",
  mono: "font-mono",
};

/**
 * The Font group, like {@link ThemeTiles}: each choice shows the
 * letters that are easiest to mix up, in its own font.
 */
function FontTiles({ appearance }: { appearance: AppearanceController }) {
  const titleId = useId();
  const descriptionId = useId();
  const choose = (font: FontChoice | null) => {
    if (font !== null) {
      void appearance.act(() => window.zeke.setFont(font));
    }
  };
  return (
    <SettingsGroup label="Font" labelId={titleId}>
      <SegmentedControl<FontChoice>
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        value={appearance.view?.font ?? "default"}
        onValueChange={choose}
        className={tilesClass}
      >
        {fontChoices.map((font) => (
          <SegmentedControlItem
            key={font}
            value={font}
            aria-label={fontLabels[font]}
            className={tileClass}
          >
            <span aria-hidden="true" className={cn("truncate text-xl", fontSampleClass[font])}>
              Aa Il1 O0
            </span>
            <span className="truncate text-detail font-semibold">{fontLabels[font]}</span>
          </SegmentedControlItem>
        ))}
      </SegmentedControl>
      <p id={descriptionId} className="text-detail text-muted-foreground">
        Code, slides, charts and whiteboards keep their own fonts.
      </p>
    </SettingsGroup>
  );
}

/**
 * The Zoom group: the View menu's zoom, where someone who needs larger text
 * looks for it. Nothing shows until the main process has said the size.
 */
function ZoomSettings() {
  const { zoom, change } = useWindowZoom();
  const titleId = useId();
  const descriptionId = useId();
  if (zoom === undefined) {
    return null;
  }
  const keys = zoomShortcutLabels();
  return (
    <SettingsGroup label="Zoom">
      <SettingsCard className="py-0">
        <SettingsRow
          titleId={titleId}
          descriptionId={descriptionId}
          title="Size of everything"
          description={`Text and controls together. Also ${keys.in} and ${keys.out}.`}
          stacks
        >
          <div
            role="group"
            aria-labelledby={titleId}
            aria-describedby={descriptionId}
            className="flex shrink-0 items-center gap-1.5"
          >
            <Button variant="outline" size="sm" onClick={() => change("reset")}>
              Reset
            </Button>
            <Button
              variant="outline"
              size="icon-sm"
              aria-label="Zoom out"
              disabled={!zoom.canZoomOut}
              focusableWhenDisabled
              onClick={() => change("out")}
            >
              <MinusIcon />
            </Button>
            <span role="status" className="min-w-11 text-center text-detail tabular-nums">
              {zoom.percent}%
            </span>
            <Button
              variant="outline"
              size="icon-sm"
              aria-label="Zoom in"
              disabled={!zoom.canZoomIn}
              focusableWhenDisabled
              onClick={() => change("in")}
            >
              <PlusIcon />
            </Button>
          </div>
        </SettingsRow>
      </SettingsCard>
    </SettingsGroup>
  );
}

/**
 * The colors of each theme's picture. Fixed, not the window's tokens: each
 * picture shows its own theme whichever theme the window is in (the
 * greys of `theme.css`).
 */
const palettes = {
  light: {
    page: "bg-[#ffffff]",
    side: "bg-[#f6f6f8]",
    line: "border-[#e3e5ea]",
    ink: "bg-[#1f2024]",
    soft: "bg-[#c5c8d0]",
    faint: "bg-[#e3e5ea]",
  },
  dark: {
    page: "bg-[#151619]",
    side: "bg-[#1c1d21]",
    line: "border-[#2b2d34]",
    ink: "bg-[#ecedef]",
    soft: "bg-[#41444e]",
    faint: "bg-[#2b2d34]",
  },
} as const;

/** A small picture of the window in `theme`: System's is half light, half dark. */
function ThemePicture({ theme }: { theme: ThemeChoice }) {
  if (theme === "system") {
    return (
      <span aria-hidden="true" className="flex h-[82px] overflow-hidden rounded-md border">
        <SystemHalf palette={palettes.light} background={palettes.light.side} />
        <SystemHalf palette={palettes.dark} background={palettes.dark.page} />
      </span>
    );
  }
  const palette = palettes[theme];
  return (
    <span
      aria-hidden="true"
      className={cn("flex h-[82px] gap-2 rounded-md border p-2.5", palette.page, palette.line)}
    >
      <span className={cn("w-9 shrink-0 rounded-[4px] border", palette.side, palette.line)} />
      <span className="flex min-w-0 flex-1 flex-col gap-1.5 pt-1">
        <span className={cn("h-1.5 w-[58px] max-w-full rounded-[3px]", palette.ink)} />
        <span className={cn("h-[5px] w-[84px] max-w-full rounded-[3px]", palette.soft)} />
        <span className={cn("h-[5px] w-[68px] max-w-full rounded-[3px]", palette.faint)} />
      </span>
    </span>
  );
}

function SystemHalf({
  palette,
  background,
}: {
  palette: (typeof palettes)[keyof typeof palettes];
  background: string;
}) {
  return (
    <span className={cn("flex min-w-0 flex-1 flex-col gap-[5px] p-2.5", background)}>
      <span className={cn("h-1.5 w-[34px] max-w-full rounded-[3px]", palette.ink)} />
      <span className={cn("h-[5px] w-12 max-w-full rounded-[3px]", palette.soft)} />
    </span>
  );
}
