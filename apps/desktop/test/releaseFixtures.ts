import { macBucketKeyOf, macReleaseFiles } from "@zeke/shared/desktopDownloads";
import { bucketVersionsOf, feedText, readFeed, ReleaseRefused } from "../scripts/release-rules.ts";

// What the release scripts' tests share.

export const arm64Zip = { url: "Zeke-1.2.0-arm64-mac.zip", sha512: "YXJtNjQ=", size: 100 };
export const x64Zip = { url: "Zeke-1.2.0-x64-mac.zip", sha512: "eDY0", size: 200 };

/** The sentence of the `ReleaseRefused` that `run` throws; fails when it throws none. */
export const refusal = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    if (error instanceof ReleaseRefused) return error.message;
    throw error;
  }
  throw new Error("Expected a refusal.");
};

/** What the bucket's listing of `keys` says, as a release and a withdrawal read it. */
export const bucketOf = (...keys: ReadonlyArray<string>) => bucketVersionsOf(keys);

/** The bucket's key of version `version`'s withdrawal marker. */
export const markerKeyOf = (version: string) =>
  macBucketKeyOf(macReleaseFiles.withdrawnMarker(version));

/** A published feed of `version`. */
export const feedOf = (version: string) =>
  readFeed(
    feedText({
      version,
      files: [
        { ...arm64Zip, url: `Zeke-${version}-arm64-mac.zip` },
        { ...x64Zip, url: `Zeke-${version}-x64-mac.zip` },
      ],
      releaseDate: "2026-11-29T00:00:00.000Z",
    }),
    "a feed",
  );
