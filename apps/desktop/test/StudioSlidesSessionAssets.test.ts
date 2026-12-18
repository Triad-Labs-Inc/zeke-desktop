import { studioMaxDocumentAssets } from "@zeke/shared";
import { describe, expect, it } from "vitest";
import { studioMaxAssetOpsPerSave } from "../src/renderer/lib/studioSlidesAssetChoice.ts";
import {
  createStudioSlidesSessionAssets,
  keptUnusedAssets,
} from "../src/renderer/lib/studioSlidesSessionAssets.ts";

const ref = (assetId: string) => ({ assetId, libraryFileId: `lib-${assetId}` });
const fresh = (count: number) => Array.from({ length: count }, (_, i) => `new-${i}`);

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

  it("counts each picture a save in flight leaves unshown as one main may drop", () => {
    const all = Array.from({ length: studioMaxDocumentAssets }, (_, i) => `p-${i}`);
    const pictures = createStudioSlidesSessionAssets(all.map(ref));
    const unshown = all.slice(0, studioMaxAssetOpsPerSave + 1);
    const shown = new Set(all.slice(unshown.length));
    pictures.planSave({ shown, history: new Set(all) });
    // Each may come back undeclared, so bringing them all back may not fit.
    expect(pictures.fitsOneSave(new Set(all), shown)).toBe(false);
    expect(pictures.fitsOneSave(new Set(all.slice(1)), shown)).toBe(true);
    // Main kept them: they fit again.
    pictures.commitSave(all.map(ref), new Set());
    expect(pictures.fitsOneSave(new Set(all), shown)).toBe(true);
    // Main dropped them: they still do not.
    pictures.planSave({ shown, history: new Set(all) });
    pictures.commitSave([...shown].map(ref), new Set());
    expect(pictures.fitsOneSave(new Set(all), shown)).toBe(false);
  });

  it("keeps a picture whose file is gone only while a slide shows it", () => {
    const pictures = createStudioSlidesSessionAssets([ref("gone"), ref("kept")]);
    pictures.markUnavailable(["gone"]);
    const whileShown = pictures.planSave({ shown: new Set(["gone"]), history: new Set() });
    expect(whileShown.remove).toEqual([]);
    pictures.commitSave([ref("gone"), ref("kept")], new Set());
    // Undo may bring it back, but main drops a gone file nothing shows; spare room removes it.
    const unshown = pictures.planSave({ shown: new Set(), history: new Set(["gone", "kept"]) });
    expect(unshown.remove).toEqual(["gone"]);
    pictures.commitSave([ref("kept")], new Set());
    // Shown again, it is declared again.
    expect(pictures.planSave({ shown: new Set(["gone"]), history: new Set() }).declare).toEqual([
      ref("gone"),
    ]);
  });

  it("leaves unshown pictures whose file is gone past what a save holds to main, which drops them", () => {
    const all = Array.from({ length: studioMaxDocumentAssets }, (_, i) => `p-${i}`);
    const pictures = createStudioSlidesSessionAssets(all.map(ref));
    const gone = all.slice(0, studioMaxAssetOpsPerSave + 1);
    pictures.markUnavailable(gone);
    const stillShown = new Set(all.slice(gone.length));
    expect(pictures.fitsOneSave(stillShown, new Set(all))).toBe(true);
    const plan = pictures.planSave({ shown: stillShown, history: new Set() });
    expect(plan.remove).toEqual(gone.slice(0, studioMaxAssetOpsPerSave));
    expect(plan.declare).toEqual([]);
    // Main dropped the one the patch had no room to remove; no later save removes it again.
    pictures.commitSave([...stillShown].map(ref), new Set());
    expect(pictures.planSave({ shown: stillShown, history: new Set() }).remove).toEqual([]);
  });

  it("makes room for new pictures with gone ones first, each counted until main drops it", () => {
    const all = Array.from({ length: studioMaxDocumentAssets }, (_, i) => `p-${i}`);
    const pictures = createStudioSlidesSessionAssets(all.map(ref));
    const gone = all.slice(0, 150);
    pictures.markUnavailable(gone);
    const kept = all.slice(gone.length);
    // 99 declarations and their 99 removals fill a save; 100 do not fit.
    expect(pictures.fitsOneSave(new Set([...kept, ...fresh(99)]), new Set(all))).toBe(true);
    expect(pictures.fitsOneSave(new Set([...kept, ...fresh(100)]), new Set(all))).toBe(false);
    for (const id of fresh(99)) pictures.take(ref(id), { mimeType: "image/png", dataUrl: "" });
    const plan = pictures.planSave({ shown: new Set([...kept, ...fresh(99)]), history: new Set() });
    expect(plan.remove).toEqual(gone.slice(0, 100));
    expect(plan.declare.map((asset) => asset.assetId)).toEqual(fresh(99));
  });

  it("removes newer gone pictures before an older unshown one whose file still exists", () => {
    const live = Array.from({ length: keptUnusedAssets + 4 }, (_, i) => `live-${i}`);
    const gone = Array.from({ length: studioMaxAssetOpsPerSave }, (_, i) => `gone-${i}`);
    const shown = Array.from(
      { length: studioMaxDocumentAssets - live.length - gone.length },
      (_, i) => `shown-${i}`,
    );
    const pictures = createStudioSlidesSessionAssets([...live, ...shown, ...gone].map(ref));
    pictures.markUnavailable(gone);
    pictures.take(ref("new"), { mimeType: "image/png", dataUrl: "" });
    // The full document needs room for one more; the save has room for all but one gone.
    const plan = pictures.planSave({ shown: new Set([...shown, "new"]), history: new Set() });
    expect(plan.declare).toEqual([ref("new")]);
    expect(plan.remove).toEqual(gone.slice(0, studioMaxAssetOpsPerSave - 1));
    // Main dropped every gone one; the oldest unused live ones were due to go all along.
    pictures.commitSave([...live, ...shown, "new"].map(ref), new Set());
    const next = pictures.planSave({ shown: new Set([...shown, "new"]), history: new Set() });
    expect(next.remove).toEqual(live.slice(0, 4));
  });
});
