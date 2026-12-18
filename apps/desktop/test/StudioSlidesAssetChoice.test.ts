import { studioMaxDocumentAssets } from "@zeke/shared";
import { describe, expect, it } from "vitest";
import { chooseDeclaredAssets } from "../src/renderer/lib/studioSlidesAssetChoice.ts";

const ids = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, i) => `${prefix}-${i + 1}`);

describe("the pictures a save declares", () => {
  it("keeps every shown and wanted picture, and only the newest spare ones", () => {
    const known = ids("p", 10);
    expect(
      chooseDeclaredAssets({
        known,
        shown: new Set(["p-1"]),
        wanted: new Set(["p-2", "p-3"]),
        spare: 2,
      }),
    ).toEqual(["p-1", "p-2", "p-3", "p-9", "p-10"]);
  });

  it("keeps a wanted picture however many newer spare ones there are", () => {
    const known = ["wanted", ...ids("spare", 40)];
    expect(
      chooseDeclaredAssets({ known, shown: new Set(), wanted: new Set(["wanted"]), spare: 16 }),
    ).toEqual(["wanted", ...ids("spare", 40).slice(-16)]);
  });

  it("never declares more than a document holds, the shown pictures first", () => {
    const shown = ids("shown", studioMaxDocumentAssets - 1);
    const wanted = ids("wanted", 5);
    expect(
      chooseDeclaredAssets({
        known: [...wanted, ...shown],
        shown: new Set(shown),
        wanted: new Set(wanted),
        spare: 16,
      }),
    ).toEqual(["wanted-5", ...shown]);
  });
});
