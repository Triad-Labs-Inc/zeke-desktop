import type { StudioSlideTheme } from "@zeke/shared/studioSlides";
import { builtInStudioSlideTheme, studioSlideBuiltInThemes } from "@zeke/shared/studioSlidesThemes";
import { ChevronDownIcon } from "lucide-react";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu.tsx";

/** The colours a theme's sample shows, as the design's four swatches. */
const sampleColours = ["foreground", "mutedForeground", "accent", "border"] as const;

/**
 * The toolbar's Theme menu: the four built-in themes, each a sample of its
 * background, font and colours. Choosing one recolours what follows the
 * theme on every slide, as one undo step.
 */
export function SlideThemeMenu({
  theme,
  onChoose,
}: {
  readonly theme: StudioSlideTheme;
  readonly onChoose: (theme: StudioSlideTheme) => void;
}) {
  const current = builtInStudioSlideTheme(theme)?.id;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="md"
            className="h-[30px] gap-1 px-2 text-[13px] font-normal text-foreground/75 [&_svg]:size-2.5"
          />
        }
      >
        Theme
        <ChevronDownIcon aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-[300px] rounded-[10px] p-3">
        <DropdownMenuGroup>
          <DropdownMenuLabel className="px-0 pt-0 pb-2.5 text-[12px]/4 font-semibold tracking-normal normal-case text-muted-foreground">
            Theme · applies to every slide
          </DropdownMenuLabel>
          <div className="flex flex-wrap gap-2.5">
            {studioSlideBuiltInThemes.map((builtIn) => {
              const isCurrent = builtIn.id === current;
              const t = builtIn.theme;
              return (
                <DropdownMenuItem
                  key={builtIn.id}
                  label={builtIn.name}
                  aria-current={isCurrent ? "true" : undefined}
                  onClick={() => onChoose(t)}
                  className={cn(
                    "w-[122px] flex-col items-stretch gap-1 p-0 text-[12px]/4 text-foreground data-highlighted:bg-transparent",
                    "data-highlighted:[&>span:first-child]:outline-2 data-highlighted:[&>span:first-child]:outline-ring",
                    isCurrent
                      ? "font-semibold [&>span:first-child]:outline-2 [&>span:first-child]:outline-offset-1 [&>span:first-child]:outline-foreground"
                      : "",
                  )}
                >
                  <span
                    aria-hidden="true"
                    className="flex h-[68px] flex-col gap-1 rounded-[4px] border border-border p-2"
                    style={{ backgroundColor: t.background }}
                  >
                    <span
                      className="text-[12px]/4 font-bold"
                      style={{ color: t.foreground, fontFamily: t.sansFont }}
                    >
                      Aa
                    </span>
                    <span className="flex gap-[3px]">
                      {sampleColours.map((key) => (
                        <span
                          key={key}
                          className="size-3 shrink-0"
                          style={{ backgroundColor: t[key] }}
                        />
                      ))}
                    </span>
                  </span>
                  <span className="truncate">{builtIn.name}</span>
                </DropdownMenuItem>
              );
            })}
          </div>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
