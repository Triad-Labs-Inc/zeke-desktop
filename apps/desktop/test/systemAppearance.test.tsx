// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { followSystemAppearance } from "../src/renderer/lib/systemAppearance.ts";

/** A stand-in for the MediaQueryList jsdom lacks, whose `matches` the test can flip. */
function stubMatchMedia(initiallyDark: boolean) {
  const target = new EventTarget();
  const media = Object.assign(target, { matches: initiallyDark });
  vi.stubGlobal("matchMedia", (query: string) => {
    expect(query).toBe("(prefers-color-scheme: dark)");
    return media;
  });
  return {
    setDark(dark: boolean) {
      media.matches = dark;
      media.dispatchEvent(new Event("change"));
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  document.documentElement.classList.remove("dark");
});

describe("followSystemAppearance", () => {
  it("sets the dark class from the system and follows its changes", () => {
    const system = stubMatchMedia(true);
    const html = document.documentElement;

    const stop = followSystemAppearance();
    expect(html.classList.contains("dark")).toBe(true);

    system.setDark(false);
    expect(html.classList.contains("dark")).toBe(false);

    system.setDark(true);
    expect(html.classList.contains("dark")).toBe(true);

    stop();
    system.setDark(false);
    expect(html.classList.contains("dark")).toBe(true);
  });

  it("leaves the class off when the system is light", () => {
    stubMatchMedia(false);
    const stop = followSystemAppearance();
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    stop();
  });
});
