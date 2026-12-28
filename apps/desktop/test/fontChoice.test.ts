import { readFileSync } from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { fontArgument, fontChoices, fontFromArguments } from "../src/fontChoice.ts";

const read = (file: string) =>
  readFileSync(new URL(`../src/renderer/${file}`, import.meta.url), "utf8");

describe("the font's page argument", () => {
  it("carries every font to the page", () => {
    for (const font of fontChoices) {
      expect(fontFromArguments(["electron", fontArgument(font)])).toBe(font);
    }
  });

  it("means the default when it is missing or unknown", () => {
    expect(fontFromArguments(["electron"])).toBe("default");
    expect(fontFromArguments(["--zeke-font=wingdings"])).toBe("default");
  });
});

describe("the script that runs before the first paint", () => {
  it("sets the font the window opened with, beside the preload's own `zeke`", () => {
    const dataset: Record<string, string> = {};
    const page: Record<string, unknown> = {
      matchMedia: () => ({ matches: false }),
      document: { documentElement: { dataset, classList: { toggle: () => true } } },
    };
    page["window"] = page;
    const context = vm.createContext(page);
    // As the context bridge defines it: a script that declares the name again never runs.
    vm.runInContext(
      `Object.defineProperty(globalThis, "zeke", { value: { font: "mono" }, configurable: false });`,
      context,
    );
    vm.runInContext(read("public/appearance.js"), context);
    expect(dataset["font"]).toBe("mono");
  });
});

describe("the font's styles", () => {
  // `.dark` in theme.css names --font-sans again: a rule without it would
  // lose to it inside the viewers that are always dark.
  it("set the text and title fonts for each choice but the default, in the dark viewers too", () => {
    const styles = read("styles.css");
    for (const font of fontChoices.filter((choice) => choice !== "default")) {
      const start = styles.indexOf(
        `:root[data-font="${font}"],\n:root[data-font="${font}"] .dark {`,
      );
      expect(start).toBeGreaterThan(-1);
      const rule = styles.slice(start, styles.indexOf("\n}", start));
      expect(rule).toContain("--font-sans:");
      expect(rule).toContain("--font-display:");
      expect(rule).not.toContain("--font-mono:");
    }
  });

  it("never reach a chart or the picture of a slide's layout", () => {
    for (const file of ["studio-chart-svg.tsx", "studio-slides-layouts.tsx"]) {
      const source = read(`components/studio/${file}`);
      expect(source).not.toMatch(/var\(--font-|\bfont-(sans|display)\b/);
    }
  });
});
