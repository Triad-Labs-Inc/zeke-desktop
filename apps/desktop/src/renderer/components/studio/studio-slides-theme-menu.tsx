import type { StudioSlideTheme } from "@zeke/shared/studioSlides";
import { builtInStudioSlideTheme, studioSlideBuiltInThemes } from "@zeke/shared/studioSlidesThemes";
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup } from "../ui/dropdown-menu.tsx";
import {
  SlidePickerHeading,
  SlidePickerTile,
  SlidePickerTrigger,
} from "./studio-slides-picker.tsx";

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
      <SlidePickerTrigger>Theme</SlidePickerTrigger>
      <DropdownMenuContent align="end" className="w-[300px] rounded-[10px] p-3">
        <DropdownMenuGroup>
          <SlidePickerHeading>Theme · applies to every slide</SlidePickerHeading>
          <div className="flex flex-wrap gap-2.5">
            {studioSlideBuiltInThemes.map(({ id, name, theme: t }) => (
              <SlidePickerTile
                key={id}
                name={name}
                current={id === current}
                className="w-[122px]"
                onChoose={() => onChoose(t)}
              >
                <span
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
              </SlidePickerTile>
            ))}
          </div>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
