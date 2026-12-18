import type { StudioSlidesCommand } from "@zeke/shared/studioSlidesCommands";
import { studioSlideLayoutNames } from "@zeke/shared/studioSlidesLayouts";
import type { StudioSlide, StudioSlideTheme } from "@zeke/shared/studioSlides";
import type { ReactNode } from "react";
import { ColourField, FormatRow, FormatSection } from "./studio-slides-format-fields.tsx";

/**
 * The Format panel's Slide tab: the slide's background colour. A slide with
 * no colour of its own shows the theme's background, and follows the theme.
 */
export function SlideFormat({
  slide,
  slideNumber,
  theme,
  canEdit,
  apply,
  menus,
}: {
  readonly slide: StudioSlide;
  readonly slideNumber: number;
  readonly theme: StudioSlideTheme;
  readonly canEdit: boolean;
  readonly apply: (commands: ReadonlyArray<StudioSlidesCommand>) => boolean;
  /** The Layout and Theme menus, where a narrow toolbar has no room for them. */
  readonly menus?: ReactNode;
}) {
  const own = slide.background?.color;
  const setBackground = (color: string | null) =>
    apply([{ type: "set_background", slideId: slide.id, color }]);
  return (
    <div className="flex flex-col py-1.5">
      <h3 className="px-4 pb-1.5 pt-2.5 text-[14px]/5 font-semibold text-foreground">
        Slide {slideNumber}
      </h3>
      <FormatSection label="Background" heading="Background">
        <FormatRow label="Colour">
          <ColourField
            name="Background colour"
            color={own ?? theme.background}
            theme={theme}
            disabled={!canEdit}
            onColor={setBackground}
            reset={{
              label: "Theme background",
              pressed: own === undefined,
              onReset: () => setBackground(null),
            }}
          />
        </FormatRow>
      </FormatSection>
      <FormatSection label="Layout" heading="Layout" last>
        <p className="text-[13px]/[18px] text-foreground">
          {slide.layout !== undefined ? studioSlideLayoutNames[slide.layout] : "None"}
        </p>
        {menus === undefined ? (
          <p className="text-muted-foreground">
            Change it from the Layout menu or the slide's menu. It only adds missing boxes.
          </p>
        ) : (
          <div className="-ml-2 flex items-center gap-0.5">{menus}</div>
        )}
      </FormatSection>
    </div>
  );
}
