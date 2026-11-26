// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { followSystemAppearance } from "../src/renderer/lib/systemAppearance.ts";
import appearanceScript from "../src/renderer/public/appearance.js?raw";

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

/**
 * Runs public/appearance.js, which the page loads as a classic script. Not a
 * <script> element: jsdom would run it in its own window, which the
 * matchMedia stub does not reach.
 */
function runAppearanceScript() {
  // oxlint-disable-next-line typescript/no-implied-eval
  new Function(appearanceScript).call(undefined);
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

describe("appearance.js", () => {
  it("sets the dark class when the system is dark", () => {
    stubMatchMedia(true);
    runAppearanceScript();
    expect(document.documentElement.classList.contains("dark")).toBe(true);
  });

  it("leaves the class off when the system is light", () => {
    stubMatchMedia(false);
    runAppearanceScript();
    expect(document.documentElement.classList.contains("dark")).toBe(false);
  });
});
