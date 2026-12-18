import { useEffect, useState } from "react";
import type { AudienceSlide, AudienceWindowApi } from "../../slidesPresenterIpc.ts";
import { StudioSlideCanvas } from "../components/studio/studio-slide-canvas.tsx";
import { presentationKeyAction } from "../lib/presentationKeys.ts";

/**
 * The audience window: the slide on screen, filling the display, and
 * nothing else. A click, the arrow keys or Space move on; Escape ends.
 */
export function AudienceView({ api }: { readonly api: AudienceWindowApi }) {
  const [shown, setShown] = useState<AudienceSlide | null>(null);

  useEffect(() => {
    let current = true;
    const stop = api.onSlideChanged(setShown);
    void api.load().then((loaded) => {
      if (current && loaded !== null) {
        setShown((already) => already ?? loaded);
      }
    });
    return () => {
      current = false;
      stop();
    };
  }, [api]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const action = presentationKeyAction(event);
      if (action === null) {
        return;
      }
      event.preventDefault();
      if (action === "end") {
        api.end();
      } else if (action === "next") {
        api.step(1);
      } else if (action === "previous") {
        api.step(-1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [api]);

  return (
    <main
      aria-label="Slides"
      onClick={() => api.step(1)}
      className="flex h-screen w-screen cursor-none items-center justify-center overflow-hidden bg-black [container-type:size]"
    >
      {shown !== null ? (
        <div className="aspect-video" style={{ width: "min(100cqw, calc(100cqh * 16 / 9))" }}>
          <StudioSlideCanvas
            slide={shown.slide}
            theme={shown.theme}
            charts={shown.charts}
            resolvedAssets={shown.resolvedAssets}
            className="h-full w-full"
          />
        </div>
      ) : null}
    </main>
  );
}
