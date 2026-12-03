import { cva } from "class-variance-authority";
import { type KeyboardEvent, type PointerEvent, useRef } from "react";
import { cn } from "../../lib/utils.ts";

/**
 * A player's seek bar: a 4-pixel track, the part played filled, a round
 * thumb at the play head, and a slider to assistive technology
 * (`role="slider"`, its value the time in words). A press or a drag
 * anywhere on it seeks; the left and right arrows move `stepMillis`, Home
 * and End to either end. Plain elements: a list of messages can mount
 * many players, and UI SDK has no slider.
 *
 * `tone` is where it sits: `video`, on a video's dark bar in both themes
 * (track white at 28%, the fill and the thumb white); `card`, in a sound's
 * row (the track the selected colour, the fill the mention colour once it
 * plays). With no length known (`durationMillis` null) it shows the track
 * alone and seeks nothing.
 */
const trackVariants = cva("relative h-1 w-full rounded-full", {
  variants: {
    tone: { video: "bg-white/28", card: "bg-accent" },
  },
});

const fillVariants = cva("absolute inset-y-0 left-0 rounded-full", {
  variants: {
    tone: { video: "bg-white", card: "bg-[var(--media-played)]" },
  },
});

const thumbVariants = cva(
  "pointer-events-none absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full",
  {
    variants: {
      tone: { video: "size-3 bg-white", card: "size-2.5 bg-[var(--media-played)]" },
    },
  },
);

export function SeekBar({
  tone,
  currentMillis,
  durationMillis,
  label,
  valueText,
  stepMillis,
  showThumb = true,
  onSeek,
  className,
}: {
  tone: "video" | "card";
  currentMillis: number;
  durationMillis: number | null;
  /** The slider's name: "Seek engine.mp4". */
  label: string;
  /** The value in words: "0:42 of 2:04". */
  valueText: string;
  stepMillis: number;
  /** Whether the thumb shows (a sound's row shows it only once it plays). */
  showThumb?: boolean;
  onSeek: (millis: number) => void;
  className?: string;
}) {
  const track = useRef<HTMLDivElement>(null);
  const known = durationMillis !== null && durationMillis > 0;
  const fraction = known ? Math.min(1, Math.max(0, currentMillis / durationMillis)) : 0;

  const seekTo = (clientX: number) => {
    const box = track.current?.getBoundingClientRect();
    if (!known || box === undefined || box.width <= 0) {
      return;
    }
    const at = Math.min(1, Math.max(0, (clientX - box.left) / box.width));
    onSeek(Math.round(at * durationMillis));
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) {
      return;
    }
    event.currentTarget.setPointerCapture?.(event.pointerId);
    seekTo(event.clientX);
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      seekTo(event.clientX);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!known) {
      return;
    }
    const to =
      event.key === "ArrowLeft" || event.key === "ArrowDown"
        ? currentMillis - stepMillis
        : event.key === "ArrowRight" || event.key === "ArrowUp"
          ? currentMillis + stepMillis
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? durationMillis
              : undefined;
    if (to === undefined) {
      return;
    }
    event.preventDefault();
    onSeek(Math.min(durationMillis, Math.max(0, to)));
  };

  return (
    <div
      role="slider"
      tabIndex={0}
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={known ? Math.round(durationMillis / 1000) : 0}
      aria-valuenow={Math.round(currentMillis / 1000)}
      aria-valuetext={valueText}
      aria-disabled={known ? undefined : true}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onKeyDown={onKeyDown}
      className={cn(
        // A taller box than the track, so the bar is easy to hit.
        "flex h-3 min-w-0 flex-1 cursor-pointer touch-none items-center rounded-full outline-none",
        "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
        tone === "video" && "focus-visible:outline-white",
        !known && "cursor-default",
        className,
      )}
    >
      <div ref={track} className={trackVariants({ tone })}>
        <div className={fillVariants({ tone })} style={{ width: `${fraction * 100}%` }} />
        {known && showThumb ? (
          <div className={thumbVariants({ tone })} style={{ left: `${fraction * 100}%` }} />
        ) : null}
      </div>
    </div>
  );
}
