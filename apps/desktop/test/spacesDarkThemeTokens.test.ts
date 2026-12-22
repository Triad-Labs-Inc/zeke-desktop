import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The dark theme's tokens for Spaces M1 (#455, boards F32a and F32b): the
 * slide's desk and your own selection on a slide, and the Spaces M1 sources
 * drawing only with tokens.
 * spacesDarkThemeUi.test.tsx checks the screens as they render.
 */

const rendererRoot = path.join(import.meta.dirname, "../src/renderer");
const sourceOf = (file: string) => readFileSync(path.join(rendererRoot, file), "utf8");

/** The declarations of the first `selector { … }` block in `css`. */
const blockOf = (css: string, selector: string): Map<string, string> => {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`No ${selector} block`);
  const body = css.slice(css.indexOf("{", start) + 1, css.indexOf("\n}", start));
  const withoutComments = body.replaceAll(/\/\*[\s\S]*?\*\//g, "");
  return new Map(
    [...withoutComments.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]),
  );
};

describe("The slide's dark tokens (F32b)", () => {
  const styles = sourceOf("styles.css");

  it("gives the slide's desk and your selection their values in either theme", () => {
    const light = blockOf(styles, ":root");
    const dark = blockOf(styles, ".dark");
    expect(Object.fromEntries(dark)).toMatchObject({
      "--slide-stage": "#121110",
      "--slide-selection-ring": "#f2f1ef",
      "--slide-handle": "#f2f1ef",
    });
    expect(Object.fromEntries(light)).toMatchObject({
      "--slide-stage": "#f1f1ef",
      "--slide-selection": "#37352f",
      "--slide-selection-ring": "transparent",
      "--slide-handle": "#ffffff",
    });
    // Your selection's ink is the same in both themes: dark sets no other.
    expect(dark.has("--slide-selection")).toBe(false);
    const inline = blockOf(styles, "@theme inline");
    expect(Object.fromEntries(inline)).toMatchObject({
      "--color-slide-stage": "var(--slide-stage)",
      "--color-slide-selection": "var(--slide-selection)",
      "--color-slide-handle": "var(--slide-handle)",
      "--shadow-slide": "var(--slide-shadow)",
      "--shadow-slide-selection": "0 0 0 1px var(--slide-selection-ring)",
    });
  });
});

const byName = (a: string, b: string) => a.localeCompare(b);
const studio = (prefix: string) =>
  readdirSync(path.join(rendererRoot, "components/studio"))
    .filter((name) => name.startsWith(prefix) && name.endsWith(".tsx"))
    .map((name) => `components/studio/${name}`)
    .toSorted(byName);

describe("Spaces M1 sources in the dark theme", () => {
  // Every colour class in these files reads in both themes, apart from the
  // ones below, each on purpose:
  // - deck content: layout previews draw a light slide in either theme;
  // - always dark: the presentation, presenter and audience views, and the
  //   toasts (bg-toast), whose white text and rings stay on dark;
  // - the slide canvas's fallback, covered edge to edge by the deck's own;
  // - saturated marks: collaborators' name tags and thumbnail dots, white
  //   on their colour, the dots ringed white on the slide they sit on.
  const exceptions: Readonly<Record<string, ReadonlyArray<string>>> = {
    "components/app-shell.tsx": ["bg-black/10", "dark:bg-black/45"],
    "components/private-copy-notice.tsx": ["focus-visible:ring-white/60", "hover:bg-white/10"],
    // Under a rect that paints the whole slide in the deck's background; the
    // canvas markup is pinned by StudioSlidesCanvasRichText's render hashes.
    "components/studio/studio-slide-canvas.tsx": ["bg-white"],
    "components/studio/studio-slides-chart-data.tsx": [
      "dark:shadow-[0_12px_32px_rgb(0_0_0/0.45)]",
      "shadow-[0_12px_32px_rgb(55_53_47/0.16)]",
    ],
    "components/studio/studio-slides-editor.tsx": [
      "border-amber-500/40",
      "dark:text-amber-300",
      "text-amber-700",
    ],
    "components/studio/studio-slides-export.tsx": ["focus-visible:ring-white/60"],
    "components/studio/studio-slides-layouts.tsx": [
      "bg-[#1f2a37]",
      "bg-[#37352f]",
      "bg-[#c9c7c1]",
      "bg-[#d9d3c7]",
      "bg-[#f2f1ef]",
      "bg-[#fbfaf7]",
      "text-[#1f2a37]",
    ],
    "components/studio/studio-slides-presence.tsx": ["border-white", "text-white"],
    "components/studio/studio-slides-present.tsx": ["bg-[#191816]"],
    "components/studio/studio-sheets-presence.tsx": ["text-white"],
    "components/studio/studio-document-banners.tsx": [
      "bg-amber-500/10",
      "dark:text-amber-300",
      "text-amber-600",
    ],
    "present/audience-view.tsx": ["bg-black"],
    "present/presenter-view.tsx": [
      "bg-[#191816]",
      "bg-[#F2F1EF]",
      "border-[#2E2C2A]",
      "border-[#4A4744]",
      "focus-visible:ring-[#F2F1EF]/60",
      "hover:bg-white",
      "hover:bg-white/5",
      "hover:text-[#F2F1EF]",
      "text-[#191816]",
      "text-[#A39F9A]",
      "text-[#F2F1EF]",
    ],
  };
  const files = [
    "components/space-home.tsx",
    "components/spaces-overview.tsx",
    "components/space-members-dialog.tsx",
    "components/create-space-dialog.tsx",
    "components/space-dialogs.tsx",
    "components/space-sidebar-rows.tsx",
    "components/doc-place-dialogs.tsx",
    "components/docs-sidebar.tsx",
    "components/docs-sidebar-rows.tsx",
    "components/docs-sidebar-top-rows.tsx",
    "components/docs-sidebar-toggle.tsx",
    "components/doc-kind-mark.tsx",
    "components/here-now-badge.tsx",
    "components/app-shell.tsx",
    "components/deck-page.tsx",
    "components/deck-page-actions.tsx",
    "components/deck-banners.tsx",
    "components/deck-version-preview.tsx",
    "components/document-bars.tsx",
    "components/document-header.tsx",
    "components/whiteboard-canvas.tsx",
    "components/whiteboard-page.tsx",
    "components/whiteboard-page-actions.tsx",
    "components/sheet-page.tsx",
    "components/sheet-page-actions.tsx",
    "components/sheet-version-preview.tsx",
    "components/doc-history-panel.tsx",
    "components/doc-presence.tsx",
    "components/doc-banners.tsx",
    "components/private-copy-notice.tsx",
    // Comments on slides (#453); the pins, the floating box and the role bar's
    // Comment are studio-slides-comment-*.tsx and studio-slides-role-bar.tsx, below.
    "components/comment-thread.tsx",
    "components/anchored-comments-panel.tsx",
    "components/deck-comments-panel.tsx",
    "components/doc-comments-panel.tsx",
    "components/comments-button.tsx",
    // Comments on cells and ranges (#440); the grid's marks and the role bar's
    // Comment are studio-sheets-comments.tsx and studio-sheets-role-bar.tsx, below.
    "components/sheet-comments-panel.tsx",
    "components/sheet-page-comments.tsx",
    ...studio("studio-slide"),
    ...studio("studio-sheets-"),
    ...studio("studio-publish-"),
    // A Studio deck's Publish to a Space and a Space deck's Take a private copy (#500).
    "components/studio/studio-preview-pane.tsx",
    "components/studio/studio-doc-editor.tsx",
    "components/studio/studio-copied-from-note.tsx",
    "components/studio/studio-document-banners.tsx",
    "present/presenter-view.tsx",
    "present/audience-view.tsx",
  ];
  const palette =
    "gray|slate|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose";
  const colourClass = new RegExp(
    String.raw`(?<![\w\-\[])(?:[a-z\-]+:)*(?:bg|text|border|ring|fill|stroke|outline|shadow|from|to|via|divide|decoration)-(?:white|black|(?:${palette})-\d{2,3}|\[[^\]\s]*(?:#[0-9a-fA-F]{3,8}|rgba?\()[^\]\s]*\])(?:\/\d+)?(?![\w\-])`,
    "g",
  );

  it("scans every file of the comments on slides (#453)", () => {
    expect(files).toEqual(
      expect.arrayContaining([
        "components/comment-thread.tsx",
        "components/anchored-comments-panel.tsx",
        "components/deck-comments-panel.tsx",
        "components/studio/studio-slides-comment-draft.tsx",
        "components/studio/studio-slides-comment-pins.tsx",
        "components/studio/studio-slides-role-bar.tsx",
        "components/studio/studio-slides-selection-frame.tsx",
        "components/studio/studio-slides-list-controls.tsx",
      ]),
    );
  });

  it("scans every file of the comments on cells (#440)", () => {
    expect(files).toEqual(
      expect.arrayContaining([
        "components/comments-button.tsx",
        "components/sheet-comments-panel.tsx",
        "components/sheet-page-comments.tsx",
        "components/sheet-page.tsx",
        "components/sheet-page-actions.tsx",
        "components/studio/studio-sheets-comments.tsx",
        "components/studio/studio-sheets-role-bar.tsx",
      ]),
    );
  });

  it.each(files)("%s uses the theme's tokens, apart from its listed exceptions", (file) => {
    const found = [...new Set(sourceOf(file).match(colourClass) ?? [])].toSorted(byName);
    expect(found).toEqual((exceptions[file] ?? []).toSorted(byName));
  });
});
