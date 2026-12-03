// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SeekBar } from "../src/renderer/components/ui/seek-bar.tsx";

/** A player's seek bar (`components/ui/seek-bar.tsx`), on its own. */

afterEach(cleanup);

const renderBar = (currentMillis: number, durationMillis: number | null) => {
  const onSeek = vi.fn<(millis: number) => void>();
  render(
    <SeekBar
      currentMillis={currentMillis}
      durationMillis={durationMillis}
      label="Seek engine.mp4"
      valueText="words"
      stepMillis={5000}
      onSeek={onSeek}
    />,
  );
  return { slider: screen.getByRole("slider", { name: "Seek engine.mp4" }), onSeek };
};

describe("A seek bar", () => {
  it("moves five seconds on the arrows, to either end on Home and End, never past them", () => {
    const { slider, onSeek } = renderBar(2000, 124_000);
    expect(slider.getAttribute("aria-valuenow")).toBe("2");
    expect(slider.getAttribute("aria-valuemax")).toBe("124");
    expect(slider.getAttribute("aria-valuetext")).toBe("words");
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    fireEvent.keyDown(slider, { key: "ArrowLeft" });
    fireEvent.keyDown(slider, { key: "End" });
    fireEvent.keyDown(slider, { key: "Home" });
    expect(onSeek.mock.calls.map(([millis]) => millis)).toEqual([7000, 0, 124_000, 0]);
    fireEvent.keyDown(slider, { key: "a" });
    expect(onSeek).toHaveBeenCalledTimes(4);
  });

  it("seeks where it is pressed, by the share of its width", () => {
    const { slider, onSeek } = renderBar(0, 100_000);
    const track = slider.firstElementChild;
    if (!(track instanceof HTMLElement)) throw new Error("No track");
    vi.spyOn(track, "getBoundingClientRect").mockReturnValue(
      DOMRect.fromRect({ x: 100, y: 0, width: 200, height: 4 }),
    );
    fireEvent.pointerDown(slider, { button: 0, clientX: 150, pointerId: 1 });
    fireEvent.pointerDown(slider, { button: 0, clientX: 900, pointerId: 1 });
    fireEvent.pointerDown(slider, { button: 2, clientX: 150, pointerId: 1 });
    expect(onSeek.mock.calls.map(([millis]) => millis)).toEqual([25_000, 100_000]);
  });

  it("seeks nothing and shows no thumb while its length is not known", () => {
    const { slider, onSeek } = renderBar(3000, null);
    expect(slider.getAttribute("aria-disabled")).toBe("true");
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    fireEvent.pointerDown(slider, { button: 0, clientX: 10, pointerId: 1 });
    expect(onSeek).not.toHaveBeenCalled();
    expect(slider.querySelector("[data-seek-thumb]")).toBeNull();
  });

  it("in the card tone, fills the played part in the played colour and shows its thumb only while it plays", () => {
    const onSeek = vi.fn<(millis: number) => void>();
    const { rerender } = render(
      <SeekBar
        tone="card"
        currentMillis={30_000}
        durationMillis={120_000}
        label="Seek hum.mp3"
        valueText="0:30 of 2:00"
        stepMillis={5000}
        onSeek={onSeek}
      />,
    );
    const slider = screen.getByRole("slider", { name: "Seek hum.mp3" });
    const track = slider.firstElementChild!;
    expect(track.className).toContain("bg-input");
    const played = track.firstElementChild;
    const thumb = slider.querySelector("[data-seek-thumb]");
    if (!(played instanceof HTMLElement) || !(thumb instanceof HTMLElement)) {
      throw new Error("No fill or thumb");
    }
    expect(played.className).toContain("bg-media-played");
    expect(played.style.width).toBe("25%");
    // Shown on hover or focus while paused, always while it plays.
    expect(thumb.hasAttribute("data-shown")).toBe(false);
    rerender(
      <SeekBar
        tone="card"
        playing
        currentMillis={30_000}
        durationMillis={120_000}
        label="Seek hum.mp3"
        valueText="0:30 of 2:00"
        stepMillis={5000}
        onSeek={onSeek}
      />,
    );
    expect(thumb.hasAttribute("data-shown")).toBe(true);
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(onSeek).toHaveBeenCalledWith(35_000);
  });
});
