import { macUpdateFeedUrl } from "@zeke/shared/desktopDownloads";
import plist from "plist";
import { describe, expect, it } from "vitest";
import { appId } from "../src/main/appIdentity.ts";
import {
  holdsOnlyTheApp,
  isAcceptable,
  isAnnouncedApp,
  isFeedFile,
  isFeedRequest,
  isNewerVersion,
  readAnnouncement,
  updatesItself,
} from "../src/main/updates/updateRules.ts";

describe("isNewerVersion", () => {
  it("accepts only a strictly newer version", () => {
    expect(isNewerVersion("0.2.0", "0.1.0")).toBe(true);
    expect(isNewerVersion("0.1.1", "0.1.0")).toBe(true);
    expect(isNewerVersion("1.0.0", "0.9.9")).toBe(true);
    expect(isNewerVersion("0.10.0", "0.9.0")).toBe(true);
    expect(isNewerVersion("0.1.0", "0.1.0")).toBe(false);
    expect(isNewerVersion("0.0.9", "0.1.0")).toBe(false);
  });

  // Releases are plain X.Y.Z, and Squirrel.Mac's downgrade check refuses any other form.
  it("refuses a prerelease, offered or running", () => {
    expect(isNewerVersion("0.2.0-beta.1", "0.1.0")).toBe(false);
    expect(isNewerVersion("0.2.0", "0.2.0-beta.1")).toBe(false);
  });

  it("refuses anything that is not a version written in full", () => {
    for (const candidate of [
      "",
      "9",
      "1.2",
      "v9.9.9",
      "=9.9.9",
      " 9.9.9",
      "9.9.9+build",
      "09.9.9",
      "latest",
    ]) {
      expect(isNewerVersion(candidate, "0.1.0")).toBe(false);
    }
    expect(isNewerVersion("9.9.9", "not a version")).toBe(false);
  });
});

describe("isFeedFile", () => {
  it("accepts a plain file name in the feed's folder, written either way", () => {
    expect(isFeedFile("Zeke-0.2.0-arm64-mac.zip", macUpdateFeedUrl)).toBe(true);
    expect(isFeedFile(`${macUpdateFeedUrl}/Zeke-0.2.0-x64-mac.zip`, macUpdateFeedUrl)).toBe(true);
    // `.` resolves before the comparison.
    expect(isFeedFile("./Zeke-0.2.0-x64-mac.zip", macUpdateFeedUrl)).toBe(true);
  });

  it("refuses another host, scheme or folder", () => {
    const accepted = [
      "https://evil.example/download/mac/Zeke-0.2.0-arm64-mac.zip",
      "http://work.zeke.so/download/mac/Zeke-0.2.0-arm64-mac.zip",
      "//evil.example/Zeke.zip",
      "https://work.zeke.so.evil.example/download/mac/Zeke.zip",
      "https://user@work.zeke.so/download/mac/Zeke.zip",
      "https://work.zeke.so:8443/download/mac/Zeke.zip",
      "https://work.zeke.so/download/macintosh/Zeke.zip",
      "/download/Zeke.zip",
      "/Zeke.zip",
      "file:///Applications/Zeke.zip",
      "javascript:alert(1)",
    ].filter((url) => isFeedFile(url, macUpdateFeedUrl));
    expect(accepted).toEqual([]);
  });

  it("refuses climbing out, escapes, sub-folders, queries and fragments", () => {
    const accepted = [
      "../Zeke.zip",
      "../../Zeke.zip",
      "%2e%2e/Zeke.zip",
      "sub/../../Zeke.zip",
      "..%2FZeke.zip",
      "Zeke%2F..%2F..%2Fx.zip",
      "Zeke%20App.zip",
      "older/Zeke.zip",
      "Zeke.zip?download=1",
      "Zeke.zip#part",
      "",
      ".",
    ].filter((url) => isFeedFile(url, macUpdateFeedUrl));
    expect(accepted).toEqual([]);
  });
});

describe("isFeedRequest", () => {
  it("lets electron-updater fetch the feed and the files beside it", () => {
    expect(
      isFeedRequest(`${macUpdateFeedUrl}/latest-mac.yml?noCache=1jf0s2`, macUpdateFeedUrl),
    ).toBe(true);
    expect(isFeedRequest(`${macUpdateFeedUrl}/Zeke-0.2.0-arm64-mac.zip`, macUpdateFeedUrl)).toBe(
      true,
    );
  });

  // A redirect is a new request, and meets the same refusal.
  it("cancels anything else", () => {
    const allowed = [
      "https://evil.example/download/mac/Zeke-0.2.0-arm64-mac.zip",
      "http://work.zeke.so/download/mac/Zeke-0.2.0-arm64-mac.zip",
      "https://work.zeke.so/download/Zeke-0.2.0-arm64-mac.zip",
      "https://work.zeke.so/download/mac/older/Zeke.zip",
      "https://work.zeke.so/download/mac/",
      "https://work.zeke.so/api/me",
      "http://127.0.0.1:52000/update.zip",
      "file:///Applications/Zeke.app",
      "Zeke-0.2.0-arm64-mac.zip",
      "",
    ].filter((url) => isFeedRequest(url, macUpdateFeedUrl));
    expect(allowed).toEqual([]);
  });
});

describe("readAnnouncement", () => {
  it("reads the version and every file the feed names", () => {
    expect(
      readAnnouncement({
        version: "0.2.0",
        files: [
          { url: "Zeke-0.2.0-arm64-mac.zip", sha512: "x", size: 1 },
          { url: "Zeke-0.2.0-x64-mac.zip", sha512: "y" },
        ],
        path: "Zeke-0.2.0-arm64-mac.zip",
        releaseDate: "2026-11-29",
      }),
    ).toEqual({
      version: "0.2.0",
      fileUrls: ["Zeke-0.2.0-arm64-mac.zip", "Zeke-0.2.0-x64-mac.zip", "Zeke-0.2.0-arm64-mac.zip"],
    });
  });

  it("refuses another shape", () => {
    for (const info of [null, "0.2.0", { version: 2 }, { version: "0.2.0", files: [{ url: 7 }] }]) {
      expect(readAnnouncement(info)).toBeUndefined();
    }
  });
});

describe("isAcceptable", () => {
  const announcement = {
    version: "0.2.0",
    fileUrls: ["Zeke-0.2.0-arm64-mac.zip", "Zeke-0.2.0-x64-mac.zip"],
  };

  it("accepts a newer version whose every file is in the feed's folder", () => {
    expect(isAcceptable(announcement, "0.1.0", macUpdateFeedUrl)).toBe(true);
  });

  it("refuses an older or equal version, a foreign file, or no file", () => {
    expect(isAcceptable(announcement, "0.2.0", macUpdateFeedUrl)).toBe(false);
    expect(isAcceptable(announcement, "0.3.0", macUpdateFeedUrl)).toBe(false);
    expect(
      isAcceptable(
        { ...announcement, fileUrls: [...announcement.fileUrls, "https://evil.example/x.zip"] },
        "0.1.0",
        macUpdateFeedUrl,
      ),
    ).toBe(false);
    expect(isAcceptable({ ...announcement, fileUrls: [] }, "0.1.0", macUpdateFeedUrl)).toBe(false);
  });
});

describe("holdsOnlyTheApp", () => {
  const app = [
    "Zeke.app/",
    "Zeke.app/Contents/",
    "Zeke.app/Contents/Info.plist",
    "Zeke.app/Contents/MacOS/Zeke",
    "Zeke.app/Contents/Resources/app.asar",
  ];

  it("accepts the app alone", () => {
    expect(holdsOnlyTheApp(app, "Zeke")).toBe(true);
  });

  it("refuses anything beside or above the app", () => {
    const accepted = [
      "Other.app/Contents/Info.plist",
      "Zeke.app.evil/x",
      "__MACOSX/Zeke.app/._Info.plist",
      "/Zeke.app/x",
      "Zeke.app/../evil",
      "Zeke.app/Contents/../../evil",
      "Zeke.app/./x",
      "Zeke.app//x",
      "README",
    ].filter((extra) => holdsOnlyTheApp([...app, extra], "Zeke"));
    expect(accepted).toEqual([]);
  });

  // Squirrel.Mac extracts with `ditto` onto a case-insensitive disk, where
  // these would land on one file: unzip's Info.plist might not be the one
  // installed.
  it("refuses two entries that land on the same file of a case-insensitive disk", () => {
    const accepted = [
      "Zeke.app/Contents/info.plist",
      "Zeke.app/Contents/INFO.PLIST",
      "Zeke.app/contents/Info.plist",
      "Zeke.app/CONTENTS/",
      "Zeke.app/Contents/MacOS/zeke",
      "Zeke.app/Contents",
    ].filter((extra) => holdsOnlyTheApp([...app, extra], "Zeke"));
    expect(accepted).toEqual([]);
    // A top-level folder spelt otherwise is outside the app.
    expect(holdsOnlyTheApp([...app, "zeke.app/Contents/Info.plist"], "Zeke")).toBe(false);
  });

  it("refuses two spellings of one name in different Unicode forms", () => {
    const composed = "Zeke.app/Contents/Resources/caf\u00e9.txt";
    const decomposed = "Zeke.app/Contents/Resources/cafe\u0301.txt";
    expect(holdsOnlyTheApp([...app, composed], "Zeke")).toBe(true);
    expect(holdsOnlyTheApp([...app, composed, decomposed], "Zeke")).toBe(false);
  });

  it("refuses a backslash or a control character in a name", () => {
    const accepted = [
      "Zeke.app\\Contents\\Info.plist",
      "Zeke.app/Contents/Info.plist\u0000",
      "Zeke.app/Contents/Info.plist\r",
      "Zeke.app/Contents/x\u007f",
    ].filter((extra) => holdsOnlyTheApp([...app, extra], "Zeke"));
    expect(accepted).toEqual([]);
  });

  it("needs exactly one Info.plist for the app", () => {
    expect(
      holdsOnlyTheApp(
        app.filter((entry) => !entry.endsWith("Info.plist")),
        "Zeke",
      ),
    ).toBe(false);
    expect(holdsOnlyTheApp([...app, "Zeke.app/Contents/Info.plist"], "Zeke")).toBe(false);
    expect(holdsOnlyTheApp([], "Zeke")).toBe(false);
  });
});

/** An app's `Info.plist` with `fields`. */
const infoPlist = (fields: Record<string, string>) =>
  plist.build({ CFBundleName: "Zeke", ...fields });

describe("isAnnouncedApp", () => {
  it("accepts the announced version of our app", () => {
    expect(
      isAnnouncedApp(
        infoPlist({ CFBundleIdentifier: appId, CFBundleShortVersionString: "0.2.0" }),
        "0.2.0",
        appId,
      ),
    ).toBe(true);
  });

  it("refuses another version, another app, or no plist at all", () => {
    expect(
      isAnnouncedApp(
        infoPlist({ CFBundleIdentifier: appId, CFBundleShortVersionString: "0.1.0" }),
        "0.2.0",
        appId,
      ),
    ).toBe(false);
    expect(
      isAnnouncedApp(
        infoPlist({ CFBundleIdentifier: "com.example.other", CFBundleShortVersionString: "0.2.0" }),
        "0.2.0",
        appId,
      ),
    ).toBe(false);
    expect(isAnnouncedApp(infoPlist({ CFBundleIdentifier: appId }), "0.2.0", appId)).toBe(false);
    expect(isAnnouncedApp("not a plist", "0.2.0", appId)).toBe(false);
  });
});

describe("updatesItself", () => {
  const release = { build: "installed", platform: "darwin", hasUpdateAddress: true } as const;

  it("is true for an installed release on macOS", () => {
    expect(updatesItself(release)).toBe(true);
  });

  it("is false for a local build, a development run or another system", () => {
    expect(updatesItself({ ...release, hasUpdateAddress: false })).toBe(false);
    expect(updatesItself({ ...release, build: "development" })).toBe(false);
    expect(updatesItself({ ...release, platform: "linux" })).toBe(false);
  });
});
