import { describe, expect, it } from "vitest";
import { studioMaxAssetOpsPerSave } from "../src/renderer/lib/studioSlidesAssetChoice.ts";
import {
  createStudioSlidesSessionAssets,
  keptUnusedAssets,
} from "../src/renderer/lib/studioSlidesSessionAssets.ts";

const ref = (assetId: string) => ({ assetId, libraryFileId: `lib-${assetId}` });

describe("the slides session's pictures", () => {
  it("removes unused pictures in the order it first saw them, as later saves do", () => {
    const old = Array.from({ length: keptUnusedAssets + 4 }, (_, i) => `old-${i}`);
    const pictures = createStudioSlidesSessionAssets([ref("late")]);
    // A version that declares the opened picture last, adopted twice so none is wanted.
    pictures.adopt([...old, "late"].map(ref));
    pictures.adopt([...old, "late"].map(ref));
    expect(pictures.planSave({ shown: new Set(), history: new Set() }).remove).toEqual([
      "late",
      ...old.slice(0, 4),
    ]);
  });

  it("counts a failed save's removals as still declared", () => {
    const old = Array.from(
      { length: keptUnusedAssets + studioMaxAssetOpsPerSave },
      (_, i) => `old-${i}`,
    );
    const pictures = createStudioSlidesSessionAssets(old.map(ref));
    pictures.adopt(old.map(ref));
    const removed = old.slice(0, studioMaxAssetOpsPerSave);
    expect(pictures.planSave({ shown: new Set(), history: new Set() }).remove).toEqual(removed);
    // While that save is out, showing what it removes needs declaring each again.
    expect(pictures.fitsOneSave(new Set(removed), new Set())).toBe(false);
    pictures.cancelSave();
    expect(pictures.fitsOneSave(new Set(removed), new Set())).toBe(true);
  });

  it("keeps a picture whose file is gone only while a slide shows it", () => {
    const pictures = createStudioSlidesSessionAssets([ref("gone"), ref("kept")]);
    pictures.markUnavailable(["gone"]);
    const whileShown = pictures.planSave({ shown: new Set(["gone"]), history: new Set() });
    expect(whileShown.remove).toEqual([]);
    pictures.commitSave();
    // Undo may bring it back, but a declaration of a gone file would stop every save.
    const unshown = pictures.planSave({ shown: new Set(), history: new Set(["gone", "kept"]) });
    expect(unshown.remove).toEqual(["gone"]);
    pictures.commitSave();
    // Shown again, it is declared again.
    expect(pictures.planSave({ shown: new Set(["gone"]), history: new Set() }).declare).toEqual([
      ref("gone"),
    ]);
  });
});
