import {
  defaultStudioSlideTheme,
  type StudioSlide,
  studioSlideHeight,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import { newStudioSlideImage, newStudioSlideTextBox } from "@zeke/shared/studioSlidesObjects";
import { describe, expect, it } from "vitest";
import { slideSvg } from "../src/cardContents/slidePicture.ts";

/** A slide as a whiteboard's card draws it: whole in itself, and nothing hidden in it. */

const fontUrl = "data:font/woff2;base64,AAAA";
const imageId = "50000000-0000-4000-8000-00000000000a";
const slide: StudioSlide = {
  id: "s",
  title: "Plan",
  elements: [
    {
      ...newStudioSlideTextBox("text"),
      paragraphs: [{ runs: [{ text: `<script>alert(1)</script>` }] }],
    },
    newStudioSlideImage("picture", imageId, { width: 10, height: 10 }),
  ],
};
const part = { kind: "slide", slide, theme: { ...defaultStudioSlideTheme }, number: 3 } as const;

describe("a slide on a card", () => {
  it("is one picture that loads nothing: its pictures and font are inside it", () => {
    const dataUrl = "data:image/webp;base64,AAAA";
    const svg = slideSvg(part, { [imageId]: { dataUrl, mimeType: "image/webp" } }, fontUrl);
    expect(svg).toContain(`width="${studioSlideWidth}" height="${studioSlideHeight}"`);
    expect(svg).toContain(dataUrl);
    expect(svg).toMatch(/@font-face\{font-family:"Manrope Variable"[^}]*url\(data:/);
    expect(svg).not.toMatch(/(?:href|src|url)[=(]"?(?:https?:|\/|zeke)/);
    expect(svg).not.toContain("<script");
  });

  it("draws without a picture that could not be read", () => {
    expect(slideSvg(part, {}, fontUrl)).toMatch(/^<svg[\s\S]*<\/svg>$/);
  });
});
