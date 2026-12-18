import { describe, expect, it } from "vitest";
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
    const old = Array.from({ length: keptUnusedAssets + 4 }, (_, i) => `old-${i}`);
    const pictures = createStudioSlidesSessionAssets(old.map(ref));
    pictures.adopt(old.map(ref));
    expect(pictures.planSave({ shown: new Set(), history: new Set() }).remove).toEqual(
      old.slice(0, 4),
    );
    // While that save is out, a picture it removes would need declaring again.
    expect(pictures.requiredOps(new Set(["old-0"]))).toBe(1);
    pictures.cancelSave();
    expect(pictures.requiredOps(new Set(["old-0"]))).toBe(0);
  });
});
