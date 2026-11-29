import { macUpdateFeedUrl } from "@zeke/shared/desktopDownloads";
import { describe, expect, it } from "vitest";
import {
  checkWithdrawal,
  leaptOverMarkers,
  markedLiveNotice,
  markerOfOneVersion,
  withdrawalMarkers,
} from "../scripts/release-markers.ts";
import type { Upload } from "../scripts/release-rules.ts";
import { bucketOf, feedOf, markerKeyOf, refusal } from "./releaseFixtures.ts";

/** The keys of marker uploads, each checked to come from the marker file `marker.txt`. */
const keysOf = (uploads: ReadonlyArray<Upload>) =>
  uploads.map(({ key, file, contentType }) => {
    expect([file, contentType]).toEqual(["marker.txt", "text/plain; charset=utf-8"]);
    return key;
  });

describe("checkWithdrawal", () => {
  const bucket = bucketOf("mac/Zeke-1.1.0-mac.yml", "mac/Zeke-1.2.0-arm64-mac.zip");

  it("accepts going back to an earlier version's copy", () => {
    expect(() => checkWithdrawal("1.1.0", feedOf("1.1.0"), feedOf("1.2.0"), bucket)).not.toThrow();
  });

  it("refuses a copy that is not exactly that version's feed", () => {
    expect(
      refusal(() => checkWithdrawal("1.1.0", feedOf("1.0.0"), feedOf("1.2.0"), bucket)),
    ).toContain("is not the feed of version 1.1.0");
    const copy = feedOf("1.1.0");
    const withDiskImage = {
      ...copy,
      files: [...copy.files, { url: "Zeke-1.1.0-x64.dmg", sha512: "eA==", size: 1 }],
    } as const;
    expect(
      refusal(() => checkWithdrawal("1.1.0", withDiskImage, feedOf("1.2.0"), bucket)),
    ).toContain("is not the feed of version 1.1.0");
  });

  it("refuses a version that is not lower than the published one", () => {
    expect(
      refusal(() => checkWithdrawal("1.2.0", feedOf("1.2.0"), feedOf("1.2.0"), bucket)),
    ).toContain("not lower");
    expect(
      refusal(() => checkWithdrawal("1.3.0", feedOf("1.3.0"), feedOf("1.2.0"), bucket)),
    ).toContain("not lower");
  });

  // 1.2.0 was live; a 1.3.0 run saved 1.2.0's copy and stopped before
  // replacing the feed; 1.2.0 was withdrawn to 1.1.0, then 1.4.0 released.
  // The copy is there, but 1.2.0 was explicitly withdrawn.
  it("refuses a version a withdrawal marked, though its copy exists", () => {
    const marked = bucketOf(
      "mac/Zeke-1.1.0-mac.yml",
      "mac/Zeke-1.2.0-mac.yml",
      markerKeyOf("1.2.0"),
      "mac/Zeke-1.3.0-arm64-mac.zip",
      "mac/Zeke-1.4.0-arm64-mac.zip",
    );
    expect(
      refusal(() => checkWithdrawal("1.2.0", feedOf("1.2.0"), feedOf("1.4.0"), marked)),
    ).toContain("was withdrawn, or skipped over by a withdrawal");
    expect(() => checkWithdrawal("1.1.0", feedOf("1.1.0"), feedOf("1.4.0"), marked)).not.toThrow();
  });
});

describe("withdrawalMarkers", () => {
  // 1.1.0, 1.2.0 and 1.3.0 were each live; going back from 1.3.0 to 1.1.0
  // skips over 1.2.0, whose copy 1.3.0's release saved.
  it("marks the live version and every version skipped over, never the target", () => {
    const bucket = bucketOf(
      "mac/Zeke-1.0.0-mac.yml",
      "mac/Zeke-1.1.0-mac.yml",
      "mac/Zeke-1.2.0-mac.yml",
      "mac/Zeke-1.2.0-arm64-mac.zip",
      "mac/Zeke-1.3.0-arm64-mac.zip",
      "mac/Zeke-1.3.0-x64.dmg",
    );
    expect(keysOf(withdrawalMarkers("1.1.0", feedOf("1.3.0"), bucket, "marker.txt"))).toEqual([
      "mac/Zeke-1.2.0-withdrawn",
      "mac/Zeke-1.3.0-withdrawn",
    ]);
  });

  it("leaves out versions above the live one and versions already marked", () => {
    const bucket = bucketOf(
      "mac/Zeke-1.2.0-arm64-mac.zip",
      markerKeyOf("1.2.0"),
      "mac/Zeke-1.3.0-arm64-mac.zip",
      "mac/Zeke-1.5.0-arm64.dmg",
    );
    expect(keysOf(withdrawalMarkers("1.1.0", feedOf("1.3.0"), bucket, "marker.txt"))).toEqual([
      "mac/Zeke-1.3.0-withdrawn",
    ]);
  });

  it("marks the live version even when the listing lacks its files", () => {
    expect(keysOf(withdrawalMarkers("1.1.0", feedOf("1.2.0"), bucketOf(), "marker.txt"))).toEqual([
      "mac/Zeke-1.2.0-withdrawn",
    ]);
  });

  it("reads each marker back where installed apps ask for it", () => {
    expect(
      withdrawalMarkers("1.1.0", feedOf("1.2.0"), bucketOf(), "marker.txt").map(
        ({ publicUrl }) => publicUrl,
      ),
    ).toEqual([`${macUpdateFeedUrl}/Zeke-1.2.0-withdrawn`]);
  });
});

describe("leaptOverMarkers", () => {
  // 1.2.0 is live; a 1.3.0 run uploaded its files and stopped before
  // replacing the feed; now 1.4.0 is released.
  it("marks a version between the live one and the release, which never went live", () => {
    const bucket = bucketOf(
      "mac/Zeke-1.1.0-mac.yml",
      "mac/Zeke-1.1.0-arm64-mac.zip",
      "mac/Zeke-1.2.0-arm64-mac.zip",
      "mac/Zeke-1.3.0-arm64-mac.zip",
      "mac/Zeke-1.3.0-x64.dmg",
    );
    expect(keysOf(leaptOverMarkers("1.4.0", feedOf("1.2.0"), bucket, "marker.txt"))).toEqual([
      "mac/Zeke-1.3.0-withdrawn",
    ]);
  });

  // 1.1.0 and 1.2.0 were live, then 1.2.0 was withdrawn back to 1.1.0,
  // which marked it. A release marks neither the live version nor an
  // earlier one: an earlier live version stays one a withdrawal can go
  // back to.
  it("never marks the live version, an earlier one, or one already marked", () => {
    const bucket = bucketOf(
      "mac/Zeke-1.0.0-arm64-mac.zip",
      "mac/Zeke-1.0.0-mac.yml",
      "mac/Zeke-1.1.0-arm64-mac.zip",
      "mac/Zeke-1.1.0-mac.yml",
      "mac/Zeke-1.2.0-arm64-mac.zip",
      markerKeyOf("1.2.0"),
    );
    expect(leaptOverMarkers("1.3.0", feedOf("1.1.0"), bucket, "marker.txt")).toEqual([]);
  });

  // The feed was removed to pause updates while 1.0.0 was live and 1.1.0
  // was a stopped run. Marking them would leave no version to go back to,
  // and no app on 1.2.0 or later is ever offered a lower one.
  it("marks nothing when no feed is published", () => {
    const bucket = bucketOf(
      "mac/Zeke-0.9.0-mac.yml",
      "mac/Zeke-1.0.0-x64-mac.zip",
      "mac/Zeke-1.1.0-arm64.dmg",
    );
    expect(leaptOverMarkers("1.2.0", undefined, bucket, "marker.txt")).toEqual([]);
  });

  it("never marks the version being released", () => {
    const bucket = bucketOf("mac/Zeke-1.3.0-arm64.dmg");
    expect(leaptOverMarkers("1.3.0", feedOf("1.2.0"), bucket, "marker.txt")).toEqual([]);
  });
});

describe("markerOfOneVersion", () => {
  // 1.2.0 is live; a 1.3.0 run uploaded its files and was cancelled on
  // purpose before replacing the feed.
  const bucket = bucketOf(
    "mac/Zeke-1.1.0-mac.yml",
    "mac/Zeke-1.2.0-arm64-mac.zip",
    "mac/Zeke-1.3.0-arm64-mac.zip",
    "mac/Zeke-1.3.0-x64.dmg",
  );

  it("marks one held version, and nothing else", () => {
    const uploads = markerOfOneVersion("1.3.0", bucket, "marker.txt");
    expect(keysOf(uploads)).toEqual(["mac/Zeke-1.3.0-withdrawn"]);
    expect(uploads.map(({ publicUrl }) => publicUrl)).toEqual([
      `${macUpdateFeedUrl}/Zeke-1.3.0-withdrawn`,
    ]);
    expect(keysOf(markerOfOneVersion("1.1.0", bucket, "marker.txt"))).toEqual([
      "mac/Zeke-1.1.0-withdrawn",
    ]);
  });

  // Someone with the upload token announced 1.3.0: the mark must not wait
  // for a feed they can rewrite again.
  it("marks the version the feed names as any other", () => {
    expect(keysOf(markerOfOneVersion("1.2.0", bucket, "marker.txt"))).toEqual([
      "mac/Zeke-1.2.0-withdrawn",
    ]);
  });

  it("refuses a version the bucket holds no file of, and one that is not plain", () => {
    expect(refusal(() => markerOfOneVersion("1.4.0", bucket, "marker.txt"))).toContain(
      "holds no file of version 1.4.0",
    );
    expect(refusal(() => markerOfOneVersion("1.3.0-beta", bucket, "marker.txt"))).toContain(
      "plain X.Y.Z",
    );
  });

  it("writes nothing for a version marked already", () => {
    const marked = bucketOf("mac/Zeke-1.3.0-arm64-mac.zip", markerKeyOf("1.3.0"));
    expect(markerOfOneVersion("1.3.0", marked, "marker.txt")).toEqual([]);
  });
});

describe("markedLiveNotice", () => {
  it("warns only when the feed names the marked version", () => {
    expect(markedLiveNotice("1.3.0", feedOf("1.3.0"))).toContain(
      "The public feed names version 1.3.0",
    );
    expect(markedLiveNotice("1.3.0", feedOf("1.2.0"))).toBeUndefined();
    expect(markedLiveNotice("1.3.0", undefined)).toBeUndefined();
  });
});
