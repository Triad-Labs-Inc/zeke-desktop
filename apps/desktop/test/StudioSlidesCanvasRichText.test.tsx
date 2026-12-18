import { renderStudioSlideSvg, type StudioSlidesDeck } from "@zeke/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { assert, describe, it } from "vitest";
import { StudioSlideCanvas } from "../src/renderer/components/studio/studio-slide-canvas.tsx";
import {
  makeExportDeckV1,
  makeOpsDeckV1,
  makeRichDeck,
  makeViewerDeckV1,
  migrateV1Deck,
} from "./studioSlidesFixtures.ts";

const sha256 = async (text: string): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
};

// Recorded with the version 1 canvas and SVG renderer before the format changed.
const version1RenderHashes: Record<string, ReadonlyArray<{ react: string; svg: string }>> = {
  export: [
    {
      react: "e007cc6e81aa116e5727d6446f15f75282200f9f9834a2a8df1be67038730cf9",
      svg: "d6c1884cb4453268fbf71d47ad49f1a05d6a7a18e843de3e1a3c672af3bd2871",
    },
    {
      react: "062e94413fb58f49498b3d45d4b17276e01389438b739447cb2d18ea657982d5",
      svg: "674fdeb045e98ac009ceac1603b5bbb83c897b248ccd558b49286781f2266073",
    },
    {
      react: "7a1e7d8e50ece9674c34aae42c056235fd742c47bc0a9a1ed684d2bd9f930ece",
      svg: "caff4f5b13e67a7cef5fa0b6ef41367f280ca6d00129a531fcd310f316be68e5",
    },
  ],
  ops: [
    {
      react: "4f6c108d814a39ac1cc520ea1d0e94d5530b3a54522e948e3dad0722c0b08445",
      svg: "90b1b6a9f9254e7aeab7e65369851262b9a96dc9e157409010a2b6ca18e65b4a",
    },
    {
      react: "efc16d5b9c6d3df514ea31d51bbfdc16afeea1b457cfc1e61b1108a6962fdb44",
      svg: "4e6bbf842dfc7276ad14c6859a8f25bda56540073358567bef1d6f6f57b19229",
    },
    {
      react: "7f178ffa8d5939d2635add5d3a1f68cca82ea81c499710fb066a98ce076eff28",
      svg: "affdc73075ea28a1d988b2fe1ac07b36c21e1b8ff21a6c3a870cf31d8612fd49",
    },
    {
      react: "5add27fe19b24f83e4a20b2ee2750b34d5d4183286896e9c5c3429e05b98ef5e",
      svg: "26c4ab00c67b42a7be6a82afc0139bb48bda24c98d38476f9796dcf5e4503f6a",
    },
    {
      react: "5415f9eb57eb132be5e863c6a4c183d44c9671bca207e1d40becb6ae7783e24a",
      svg: "01b86e802d91bcff8d82c604ed74b30a49309cadf744c588d8ac951f3a357cee",
    },
  ],
  viewer: [
    {
      react: "0570aba4559b362850c97ac30d1fed8d164a9f993f522278fd499ab413ed6a28",
      svg: "6809341a4d5cb7f5bcbbded44b847298f154b7724e0ed34e417f76c09911b6b6",
    },
    {
      react: "d9fc8f8b6e9a76b8aedfc06531e3f157a49462169e8629805fc83b0e842db0a6",
      svg: "00127f59bc4a0ad88a253d248e25dd78597138edcfd8cde24ba39f31fb5b2de6",
    },
    {
      react: "81ad3c8f1ff53543919628ad8be987c121e904e70af3b3427b52e5788462e243",
      svg: "f558dfec9aa34b7cdb874020cce69346b26ef6330544b03f33db12beeb962834",
    },
    {
      react: "d982087f74c56e69022062ab954e14245b928a2eee1dfcd77561e7280b741c8e",
      svg: "b07d27edadfbdb623dbd8a93cd4b44161ae193bb8e98197d75b159d1978638d9",
    },
    {
      react: "930fcefaf4dd3ce045e15d1bf3ccd804b6bbf2e425a62e9384c89e31b7ddf686",
      svg: "66bb661a21c00f9c4d60a30c79d7c615a21974b3c31339f639805061b12bb7c8",
    },
  ],
};

describe("Slides canvas with deck format 2", () => {
  it("draws every migrated version 1 fixture exactly as version 1 did, in the canvas and the SVG", async () => {
    const decks: Record<string, StudioSlidesDeck> = {
      export: migrateV1Deck(makeExportDeckV1("asset-png", "asset-svg")),
      ops: migrateV1Deck(makeOpsDeckV1("asset-a", "chart-rev")),
      viewer: migrateV1Deck(makeViewerDeckV1("chart-rev")),
    };
    for (const [name, deck] of Object.entries(decks)) {
      const hashes: Array<{ react: string; svg: string }> = [];
      for (const [slideIndex, slide] of deck.slides.entries()) {
        hashes.push({
          react: await sha256(
            renderToStaticMarkup(
              <StudioSlideCanvas
                slide={slide}
                theme={deck.theme}
                charts={[]}
                resolvedAssets={{}}
              />,
            ),
          ),
          svg: await sha256(
            renderStudioSlideSvg({
              slide,
              theme: deck.theme,
              charts: [],
              resolvedAssets: {},
              slideIndex,
            }),
          ),
        });
      }
      assert.deepStrictEqual(hashes, version1RenderHashes[name], name);
    }
  });

  it("draws rich text in the canvas with the element's place in the layer order", () => {
    const deck = makeRichDeck();
    const markup = renderToStaticMarkup(
      <StudioSlideCanvas
        slide={deck.slides[0]!}
        theme={deck.theme}
        charts={[]}
        resolvedAssets={{}}
      />,
    );
    assert.include(
      markup,
      `<tspan font-style="italic" text-decoration="underline" fill="#C2603F">Lead</tspan>`,
    );
    assert.include(markup, `<tspan font-weight="700">Bullet</tspan>`);
    const textAt = markup.indexOf(`data-element-id="rich-body"`);
    const coverAt = markup.indexOf(`data-element-id="cover"`);
    assert.isAbove(coverAt, textAt);
    assert.isBelow(markup.lastIndexOf("<tspan"), coverAt);
  });
});
