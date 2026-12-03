import { type KeyboardEvent, type PointerEvent, useRef } from "react";
import { cn } from "../../lib/utils.ts";

/**
 * A player's seek bar, and a slider to assistive technology
 * (`role="slider"`, its value the time in words). A press or a drag
 * anywhere on it seeks; the left and right arrows move `stepMillis`, Home
 * and End to either end. With no length known (`durationMillis` null) it
 * shows the track alone and seeks nothing.
 *
 * Two tones (`tone`):
 * - `video`, on a video's dark bar in both themes: a 4-pixel track (white
 *   at 28%), the part played filled white, a 12-pixel white thumb at the
 *   play head.
 * - `card`, in a sound's row on a card: a 4-pixel track in `--input` (the
 *   design's "selected" grey, #E9E9E7 and #34312F in dark), the part
 *   played in `--media-played`, and a 10-pixel thumb of that colour, shown
 *   only while it plays (`playing`), is pointed at or has the focus.
 *
 * Not shadcn's `Slider`: UI SDK has no slider part, and a list of messages
 * can mount many players, so it is plain elements, named for what it does.
 */
export function SeekBar({
  currentMillis,
  durationMillis,
  label,
  valueText,
  stepMillis,
  onSeek,
  tone = "video",
  playing = false,
  className,
}: {
  currentMillis: number;
  durationMillis: number | null;
  /** The slider's name: "Seek engine.mp4". */
  label: string;
  /** The value in words: "0:42 of 2:04". */
  valueText: string;
  stepMillis: number;
  onSeek: (millis: number) => void;
  tone?: "video" | "card";
  /** In the `card` tone, whether its player plays: the thumb shows then. */
  playing?: boolean;
  className?: string;
}) {
  const card = tone === "card";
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
        "group/seek flex h-3 min-w-0 flex-1 cursor-pointer touch-none items-center rounded-full outline-none",
        "focus-visible:outline-2 focus-visible:outline-offset-2",
        card ? "focus-visible:outline-ring" : "focus-visible:outline-white",
        !known && "cursor-default",
        className,
      )}
    >
      <div
        ref={track}
        className={cn("relative h-1 w-full rounded-full", card ? "bg-input" : "bg-white/28")}
      >
        <div
          className={cn(
            "absolute inset-y-0 left-0 rounded-full",
            card ? "bg-media-played" : "bg-white",
          )}
          style={{ width: `${fraction * 100}%` }}
        />
        {known ? (
          <div
            data-seek-thumb=""
            data-shown={!card || playing ? "" : undefined}
            className={cn(
              "pointer-events-none absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full",
              card
                ? cn(
                    "size-2.5 bg-media-played",
                    !playing &&
                      "opacity-0 group-hover/seek:opacity-100 group-focus-visible/seek:opacity-100",
                  )
                : "size-3 bg-white",
            )}
            style={{ left: `${fraction * 100}%` }}
          />
        ) : null}
      </div>
    </div>
  );
}
