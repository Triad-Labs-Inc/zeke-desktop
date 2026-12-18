// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AudienceView } from "../src/renderer/present/audience-view.tsx";
import { formatPresenterTime } from "../src/renderer/present/presenter-timer.ts";
import { PresenterView } from "../src/renderer/present/presenter-view.tsx";
import type {
  AudienceWindowApi,
  PresenterViewLoad,
  PresenterWindowApi,
} from "../src/slidesPresenterIpc.ts";
import { makeViewerDeckV1, migrateV1Deck } from "./studioSlidesFixtures.ts";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const deck = migrateV1Deck(makeViewerDeckV1("chart-q4-rev"));
const loaded: PresenterViewLoad = {
  title: "Q4 Review",
  deck,
  charts: [],
  resolvedAssets: {},
  startIndex: 1,
  index: 1,
};

const fakePresenterWindow = () => {
  const slideListeners = new Set<(index: number) => void>();
  const api = {
    load: vi.fn<PresenterWindowApi["load"]>(async () => loaded),
    onSlideChanged: (listener: (index: number) => void) => {
      slideListeners.add(listener);
      return () => slideListeners.delete(listener);
    },
    step: vi.fn<PresenterWindowApi["step"]>(),
    jump: vi.fn<PresenterWindowApi["jump"]>(),
    swapScreens: vi.fn<PresenterWindowApi["swapScreens"]>(),
    end: vi.fn<PresenterWindowApi["end"]>(),
  } satisfies PresenterWindowApi;
  return {
    api,
    show: (index: number) => {
      for (const listener of slideListeners) listener(index);
    },
  };
};

describe("formatPresenterTime", () => {
  it("writes minutes and seconds, and hours past one", () => {
    expect(formatPresenterTime(0)).toBe("00:00");
    expect(formatPresenterTime(252_000)).toBe("04:12");
    expect(formatPresenterTime(3_852_000)).toBe("1:04:12");
  });
});

describe("<PresenterView>", () => {
  it("shows the timer, where the deck is, the next slide and the notes in large type", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const presenterWindow = fakePresenterWindow();
    render(<PresenterView api={presenterWindow.api} />);
    await screen.findByText("Speaker note for slide two.");
    expect(screen.getByRole("main", { name: "Presenter view" }).textContent).toContain(
      "Q4 Review · slide 2 of 5",
    );
    expect(screen.getByRole("heading", { name: "Next · 3" })).toBeTruthy();

    const timer = screen.getByRole("timer", { name: "Time presenting" });
    expect(timer.textContent).toBe("00:00");
    act(() => {
      vi.advanceTimersByTime(65_000);
    });
    expect(timer.textContent).toBe("01:05");
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(timer.textContent).toBe("01:05");
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect(timer.textContent).toBe("00:00");
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    expect(timer.textContent).toBe("00:02");

    // The main process says which slide shows.
    act(() => presenterWindow.show(4));
    expect(screen.getByText("End of the deck")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Next ›" }).hasAttribute("disabled")).toBe(true);
  });

  it("moves on with the keys, a click on the slide and its buttons, and ends with Escape", async () => {
    const presenterWindow = fakePresenterWindow();
    render(<PresenterView api={presenterWindow.api} />);
    await screen.findByText("Speaker note for slide two.");
    for (const key of ["ArrowRight", "ArrowDown", " ", "PageDown"]) {
      fireEvent.keyDown(document.body, { key });
    }
    expect(presenterWindow.api.step).toHaveBeenCalledTimes(4);
    expect(presenterWindow.api.step).toHaveBeenLastCalledWith(1);
    fireEvent.keyDown(document.body, { key: "ArrowLeft" });
    expect(presenterWindow.api.step).toHaveBeenLastCalledWith(-1);
    fireEvent.keyDown(document.body, { key: "End" });
    expect(presenterWindow.api.jump).toHaveBeenLastCalledWith("last");
    fireEvent.keyDown(document.body, { key: "Home" });
    expect(presenterWindow.api.jump).toHaveBeenLastCalledWith("first");
    fireEvent.click(screen.getByRole("button", { name: "Slide 2, click for the next" }));
    expect(presenterWindow.api.step).toHaveBeenLastCalledWith(1);
    fireEvent.click(screen.getByRole("button", { name: "‹ Previous" }));
    expect(presenterWindow.api.step).toHaveBeenLastCalledWith(-1);

    fireEvent.click(screen.getByRole("button", { name: "Swap screens" }));
    expect(presenterWindow.api.swapScreens).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document.body, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "End Esc" }));
    expect(presenterWindow.api.end).toHaveBeenCalledTimes(2);
  });
});

describe("<AudienceView>", () => {
  it("shows only the slide, and moves with a click or the keys, Home and End included", async () => {
    const slide = deck.slides[0]!;
    const api = {
      load: vi.fn<AudienceWindowApi["load"]>(async () => ({
        slide,
        theme: deck.theme,
        charts: [],
        resolvedAssets: {},
      })),
      onSlideChanged: () => () => undefined,
      step: vi.fn<AudienceWindowApi["step"]>(),
      jump: vi.fn<AudienceWindowApi["jump"]>(),
      end: vi.fn<AudienceWindowApi["end"]>(),
    } satisfies AudienceWindowApi;
    const { container } = render(<AudienceView api={api} />);
    await screen.findByRole("img", { name: slide.title ?? "" });
    expect(container.querySelectorAll("svg[data-slide-id]")).toHaveLength(1);
    expect(container.textContent).not.toContain("Speaker");
    fireEvent.click(screen.getByRole("main", { name: "Slides" }));
    fireEvent.keyDown(document.body, { key: "ArrowLeft" });
    fireEvent.keyDown(document.body, { key: "End" });
    fireEvent.keyDown(document.body, { key: "Home" });
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(api.step.mock.calls).toEqual([[1], [-1]]);
    expect(api.jump.mock.calls).toEqual([["last"], ["first"]]);
    expect(api.end).toHaveBeenCalledTimes(1);
  });
});
