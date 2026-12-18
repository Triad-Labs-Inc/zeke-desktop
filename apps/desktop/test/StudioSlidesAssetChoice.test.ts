import { studioMaxDocumentAssets, studioMaxDocumentPatchOps } from "@zeke/shared";
import { describe, expect, it } from "vitest";
import {
  chooseDeclaredAssets,
  fitAssetChangesToPatch,
} from "../src/renderer/lib/studioSlidesAssetChoice.ts";

const ids = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, i) => `${prefix}-${i + 1}`);

describe("the pictures a save declares", () => {
  it("keeps every shown and wanted picture, and only the newest spare ones", () => {
    const known = ids("p", 10);
    expect(
      chooseDeclaredAssets({
        known,
        shown: new Set(["p-1"]),
        keepable: new Set(known),
        wanted: new Set(["p-2", "p-3"]),
        spare: 2,
      }),
    ).toEqual(["p-1", "p-2", "p-3", "p-9", "p-10"]);
  });

  it("keeps a wanted picture however many newer spare ones there are", () => {
    const known = ["wanted", ...ids("spare", 40)];
    expect(
      chooseDeclaredAssets({
        known,
        shown: new Set(),
        keepable: new Set(known),
        wanted: new Set(["wanted"]),
        spare: 16,
      }),
    ).toEqual(["wanted", ...ids("spare", 40).slice(-16)]);
  });

  it("never declares more than a document holds, the shown pictures first", () => {
    const shown = ids("shown", studioMaxDocumentAssets - 1);
    const wanted = ids("wanted", 5);
    expect(
      chooseDeclaredAssets({
        known: [...wanted, ...shown],
        shown: new Set(shown),
        keepable: new Set([...wanted, ...shown]),
        wanted: new Set(wanted),
        spare: 16,
      }),
    ).toEqual(["wanted-5", ...shown]);
  });

  it("fills the last room with wanted pictures before newer spare ones", () => {
    const shown = ids("shown", studioMaxDocumentAssets - 2);
    const known = [...shown, "wanted", "spare-1", "spare-2"];
    expect(
      chooseDeclaredAssets({
        known,
        shown: new Set(shown),
        keepable: new Set(known),
        wanted: new Set(["wanted"]),
        spare: 16,
      }),
    ).toEqual([...shown, "wanted", "spare-2"]);
  });

  it("declares a picture it may not keep only when the deck shows it", () => {
    expect(
      chooseDeclaredAssets({
        known: ["gone-shown", "gone-wanted", "gone-spare", "declared"],
        shown: new Set(["gone-shown"]),
        keepable: new Set(["declared"]),
        wanted: new Set(["gone-wanted"]),
        spare: 16,
      }),
    ).toEqual(["gone-shown", "declared"]);
  });
});

describe("the picture changes one patch holds", () => {
  it("sends shown pictures and the removals that make room, then the newest others that fit", () => {
    const shown = ids("shown", 90);
    const taken = ids("taken", 20);
    const fitted = fitAssetChangesToPatch({
      declaredCount: studioMaxDocumentAssets,
      declare: [...taken, ...shown],
      mustRemove: [],
      remove: ids("old", 200),
      shown: new Set(shown),
    });
    // Each taken picture declared in a full document needs a removal too: 9 fit.
    expect(fitted.declare).toEqual([...taken.slice(-9), ...shown]);
    expect(fitted.remove).toEqual(ids("old", 100));
    expect(fitted.declare.length + fitted.remove.length).toBe(studioMaxDocumentPatchOps - 1);

    const roomy = fitAssetChangesToPatch({
      declaredCount: 10,
      declare: taken,
      mustRemove: [],
      remove: ids("old", 200),
      shown: new Set(),
    });
    expect(roomy.declare).toEqual(taken);
    expect(roomy.remove).toEqual(ids("old", studioMaxDocumentPatchOps - 1 - taken.length));
  });

  it("always sends the removals of unshown pictures whose file is gone, which also make room", () => {
    const shown = ids("shown", 40);
    const gone = ids("gone", 150);
    const fitted = fitAssetChangesToPatch({
      declaredCount: studioMaxDocumentAssets,
      declare: [...ids("taken", 20), ...shown],
      mustRemove: gone,
      remove: ids("old", 100),
      shown: new Set(shown),
    });
    // The 150 removals make room for 150 declarations, but the patch holds only 9 more.
    expect(fitted.declare).toEqual([...ids("taken", 20).slice(-9), ...shown]);
    expect(fitted.remove).toEqual(gone);
    expect(fitted.declare.length + fitted.remove.length).toBe(studioMaxDocumentPatchOps - 1);
  });
});
