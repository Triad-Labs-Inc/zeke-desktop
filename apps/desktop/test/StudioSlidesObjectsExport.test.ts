import { assert, describe, it } from "@effect/vitest";
import {
  defaultStudioSlideTheme,
  type StudioSlideElement,
  type StudioSlidesDeck,
} from "@zeke/shared/studioSlides";
import { Effect } from "effect";
import { framePicturesXml } from "../src/main/studio/studioPptxPostProcess.ts";
import { exportSlidesToPptxEffect } from "../src/main/studio/studioSlidesPptxExport.ts";
import { openSafeZip } from "../src/office/ooxmlZip.ts";

const pngDataUrl =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

const deckOf = (elements: ReadonlyArray<StudioSlideElement>): StudioSlidesDeck => ({
  schemaVersion: 2,
  width: 1280,
  height: 720,
  theme: defaultStudioSlideTheme,
  slides: [{ id: "s1", elements }],
});

const slideXml = (elements: ReadonlyArray<StudioSlideElement>) =>
  Effect.gen(function* () {
    const exported = yield* exportSlidesToPptxEffect({
      title: "Objects",
      deck: deckOf(elements),
      charts: [],
      resolvedAssets: { photo: { dataUrl: pngDataUrl, mimeType: "image/png" } },
    });
    const zip = openSafeZip(exported.bytes);
    return yield* Effect.promise(() => zip.readEntryText("ppt/slides/slide1.xml"));
  });

/** The `<p:pic>` whose description is `alt`. */
const pictureXml = (xml: string, alt: string): string => {
  const at = xml.indexOf(`descr="${alt}"`);
  assert.isAbove(at, -1, `no picture described "${alt}"`);
  return xml.slice(xml.lastIndexOf("<p:pic>", at), xml.indexOf("</p:pic>", at));
};

describe("PowerPoint export of lines and pictures", () => {
  it.effect("keeps a line's arrow ends", () =>
    Effect.gen(function* () {
      const xml = yield* slideXml([
        {
          id: "arrow",
          kind: "shape",
          shape: "line",
          x: 100,
          y: 100,
          width: 300,
          height: 0,
          stroke: "#C2603F",
          arrowEnd: true,
        },
        {
          id: "both",
          kind: "shape",
          shape: "line",
          x: 100,
          y: 300,
          width: 300,
          height: 0,
          arrowStart: true,
          arrowEnd: true,
        },
      ]);
      assert.strictEqual(xml.match(/<a:tailEnd type="triangle"\/>/g)?.length, 2);
      assert.strictEqual(xml.match(/<a:headEnd type="triangle"\/>/g)?.length, 1);
    }),
  );

  it.effect("keeps a picture's crop, its description, rounded corners and border", () =>
    Effect.gen(function* () {
      const xml = yield* slideXml([
        {
          id: "cropped",
          kind: "image",
          assetId: "photo",
          x: 96,
          y: 96,
          width: 300,
          height: 200,
          crop: { left: 0.25, top: 0.1, right: 0.25, bottom: 0.3 },
          alt: "The team at the offsite",
        },
        {
          id: "framed",
          kind: "image",
          assetId: "photo",
          x: 500,
          y: 96,
          width: 400,
          height: 200,
          fit: "cover",
          borderRadius: 20,
          stroke: "#C2603F",
          strokeWidth: 4,
          alt: "Framed",
        },
      ]);

      const cropped = pictureXml(xml, "The team at the offsite");
      assert.include(cropped, '<a:srcRect l="25000" r="25000" t="10000" b="30000"/>');
      // The cropped part fills the box: 300 × 200 slide units, 9525 EMU each
      // (inches are kept to four places).
      assert.match(cropped, /<a:ext cx="2857500" cy="19049\d\d"\/>/);
      assert.include(cropped, '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>');

      const framed = pictureXml(xml, "Framed");
      // A 20-unit radius on a 200-unit short side is a tenth: adj 10000.
      assert.include(
        framed,
        '<a:prstGeom prst="roundRect"><a:avLst><a:gd name="adj" fmla="val 10000"/></a:avLst></a:prstGeom>',
      );
      // 4 slide units are 3 pt, 38100 EMU.
      assert.include(
        framed,
        '<a:ln w="38100"><a:solidFill><a:srgbClr val="C2603F"/></a:solidFill></a:ln>',
      );
    }),
  );
});

/** A picture as PptxGenJS writes it, named `name`. */
const picture = (name: string) =>
  `<p:pic><p:nvPicPr><p:cNvPr id="2" name="${name}" descr=""/></p:nvPicPr><p:spPr><a:xfrm/> <a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`;

describe("PowerPoint export of a picture's border", () => {
  it.effect("writes no border for a zero width", () =>
    Effect.gen(function* () {
      const xml = yield* slideXml([
        {
          id: "unbordered",
          kind: "image",
          assetId: "photo",
          x: 96,
          y: 96,
          width: 300,
          height: 200,
          stroke: "#C2603F",
          strokeWidth: 0,
          alt: "No border",
        },
      ]);
      assert.notInclude(pictureXml(xml, "No border"), "<a:ln");
    }),
  );
});

describe("PowerPoint export of a contained picture's border", () => {
  it.effect("borders the whole box, as the editor and PDF do, not the smaller picture", () =>
    Effect.gen(function* () {
      // The square picture is drawn 200 × 200 in the middle of a 400 × 200 box.
      const xml = yield* slideXml([
        {
          id: "contained",
          kind: "image",
          assetId: "photo",
          x: 96,
          y: 96,
          width: 400,
          height: 200,
          borderRadius: 20,
          stroke: "#C2603F",
          strokeWidth: 4,
          alt: "Contained",
        },
      ]);
      const contained = pictureXml(xml, "Contained");
      assert.notInclude(contained, "<a:ln");
      // Inches are kept to four places.
      assert.match(contained, /<a:ext cx="190\d{4}" cy="190\d{4}"\/>/);
      const frameAt = xml.indexOf('<a:srgbClr val="C2603F"/>');
      assert.isAbove(frameAt, -1);
      const frame = xml.slice(xml.lastIndexOf("<p:sp>", frameAt), xml.indexOf("</p:sp>", frameAt));
      // 400 × 200 slide units at 9525 EMU each, unfilled and 3 pt wide.
      assert.match(frame, /<a:ext cx="38\d{5}" cy="190\d{4}"\/>/);
      assert.include(frame, 'prst="roundRect"');
      assert.include(frame, '</a:prstGeom><a:noFill/><a:ln w="38100">');
    }),
  );
});

describe("picture frames in the post-process step", () => {
  it("frames only the pictures it names and caps the corner at a half side", () => {
    const xml = `${picture("StudioPicture-1-1")}${picture("Image 2")}`;
    const framed = framePicturesXml(
      xml,
      new Map([["StudioPicture-1-1", { cornerAdjust: 80_000 }]]),
    );
    assert.include(framed, '<a:gd name="adj" fmla="val 50000"/>');
    assert.include(framed, picture("Image 2"));
    assert.strictEqual(framePicturesXml(xml, new Map()), xml);
  });

  it("borders a round picture and keeps it round", () => {
    const round = picture("StudioPicture-1-1").replace('prst="rect"', 'prst="ellipse"');
    const framed = framePicturesXml(
      round,
      new Map([
        [
          "StudioPicture-1-1",
          { cornerAdjust: 20_000, border: { color: "c2603f", widthEmu: 38_100 } },
        ],
      ]),
    );
    assert.include(
      framed,
      '<a:prstGeom prst="ellipse"><a:avLst/></a:prstGeom><a:ln w="38100"><a:solidFill><a:srgbClr val="C2603F"/></a:solidFill></a:ln>',
    );
  });
});
