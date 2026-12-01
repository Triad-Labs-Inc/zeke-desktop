import { macReleaseNotesMaxBytes, macUpdateFeedUrl } from "@zeke/shared/desktopDownloads";
import { decodePublishedReleaseNotes } from "@zeke/shared/PublishedReleaseNotes";
import { Option } from "effect";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkNotesFor,
  dayOfCommitTime,
  publishedNotesOf,
  publishedNotesText,
  readNotesFolder,
  readPublishedNotes,
  releaseNotesUpload,
  versionOfNotesFile,
} from "../scripts/release-notes-rules.ts";
import { uploadLines } from "../scripts/release-rules.ts";
import { refusal } from "./releaseFixtures.ts";

const notesText = (headline: string) => `${headline}\n\n- One change\n`;

const folderOf = (...versions: ReadonlyArray<string>) =>
  readNotesFolder(versions.map((version) => ({ name: `${version}.md`, text: notesText(version) })));

describe("versionOfNotesFile", () => {
  it("reads <release version>.md, and nothing else", () => {
    expect(versionOfNotesFile("0.1.2.md")).toBe("0.1.2");
    for (const name of [
      "0.1.md",
      "v0.1.2.md",
      "0.1.2.txt",
      "0.1.2-beta.md",
      "README.md",
      "0.1.2",
    ]) {
      expect(versionOfNotesFile(name)).toBeUndefined();
    }
  });
});

describe("readNotesFolder and checkNotesFor", () => {
  it("reads every file by version", () => {
    const notes = folderOf("0.1.0", "0.1.1");
    expect([...notes.keys()].toSorted()).toEqual(["0.1.0", "0.1.1"]);
    expect(notes.get("0.1.1")).toEqual({ headline: "0.1.1", changes: ["One change"], fixed: [] });
    expect(() => checkNotesFor("0.1.1", notes)).not.toThrow();
  });

  it("refuses a file that still holds a PLACEHOLDER line", () => {
    expect(
      refusal(() =>
        readNotesFolder([
          { name: "0.1.5.md", text: "0.1.5\n\n- One change\n- PLACEHOLDER: to write\n" },
        ]),
      ),
    ).toContain("release-notes/0.1.5.md still holds a PLACEHOLDER line");
  });

  it("refuses a file not named <release version>.md", () => {
    expect(refusal(() => readNotesFolder([{ name: "README.md", text: notesText("x") }]))).toContain(
      "release-notes/README.md is not named <version>.md",
    );
  });

  it("refuses a file that does not read, naming it and the line", () => {
    expect(
      refusal(() => readNotesFolder([{ name: "0.1.0.md", text: "# Heading\n\n- One\n" }])),
    ).toMatch(/^release-notes\/0\.1\.0\.md does not read as release notes: Line 1 /);
  });

  it("refuses a release whose notes are missing", () => {
    expect(refusal(() => checkNotesFor("0.1.3", folderOf("0.1.2")))).toBe(
      "release-notes/0.1.3.md is missing: every release needs its notes. Add them in a pull request, then tag again.",
    );
  });
});

describe("dayOfCommitTime", () => {
  it("is the day in UTC", () => {
    // 2026-11-29T21:16:36+05:30 is 15:46 UTC the same day.
    expect(dayOfCommitTime(Date.parse("2026-11-29T21:16:36+05:30") / 1000)).toBe("2026-11-29");
    expect(dayOfCommitTime(Date.parse("2026-11-30T02:00:00+05:30") / 1000)).toBe("2026-11-29");
  });
});

describe("publishedNotesOf", () => {
  const days: Record<string, string> = { "0.1.0": "2026-11-28", "0.1.1": "2026-11-29" };
  const dayOf = (version: string) => days[version] ?? null;

  it("holds every version up to the one released, newest first, with its day or null", () => {
    const published = publishedNotesOf(
      "0.1.2",
      folderOf("0.1.0", "0.1.10", "0.1.2", "0.1.1"),
      dayOf,
    );
    expect(published.version).toBe(1);
    expect(published.releases.map(({ version, date }) => [version, date])).toEqual([
      ["0.1.2", null],
      ["0.1.1", "2026-11-29"],
      ["0.1.0", "2026-11-28"],
    ]);
    // What the release writes is what every reader decodes.
    expect(
      Option.getOrUndefined(decodePublishedReleaseNotes(publishedNotesText(published))),
    ).toEqual(published);
  });

  it("keeps the newest two hundred", () => {
    const versions = Array.from({ length: 205 }, (_, index) => `0.0.${index + 1}`);
    const published = publishedNotesOf("0.0.205", folderOf(...versions), dayOf);
    expect(published.releases).toHaveLength(200);
    expect(published.releases.at(-1)?.version).toBe("0.0.6");
  });

  it("leaves out the oldest until the text fits the size limit", () => {
    // The largest notes the format allows: about 5 KiB each.
    const largest = `${"h".repeat(120)}\n\n${Array.from({ length: 12 }, () => `- ${"b".repeat(200)}`).join("\n")}\n\n## Fixed\n\n${Array.from({ length: 12 }, () => `- ${"f".repeat(200)}`).join("\n")}\n`;
    const versions = Array.from({ length: 80 }, (_, index) => `0.0.${index + 1}`);
    const notes = readNotesFolder(versions.map((name) => ({ name: `${name}.md`, text: largest })));
    const published = publishedNotesOf("0.0.80", notes, dayOf);
    const size = new TextEncoder().encode(publishedNotesText(published)).length;
    expect(size).toBeLessThanOrEqual(macReleaseNotesMaxBytes);
    expect(published.releases.length).toBeLessThan(80);
    expect(published.releases[0]?.version).toBe("0.0.80");
    // Only as many left out as needed: one more release (under 6 KB) would not fit.
    expect(size).toBeGreaterThan(macReleaseNotesMaxBytes - 6000);
  });

  it("refuses a version without notes", () => {
    expect(refusal(() => publishedNotesOf("0.2.0", folderOf("0.1.0"), dayOf))).toContain(
      "release-notes/0.2.0.md is missing",
    );
  });

  it("writes the repository's own notes", () => {
    const folder = path.join(import.meta.dirname, "../../../release-notes");
    const notes = readNotesFolder(
      readdirSync(folder).map((name) => ({
        name,
        text: readFileSync(path.join(folder, name), "utf8"),
      })),
    );
    const published = publishedNotesOf("0.1.2", notes, () => null);
    expect(published.releases.map(({ version }) => version)).toEqual(["0.1.2", "0.1.1", "0.1.0"]);
  });
});

describe("readPublishedNotes and releaseNotesUpload", () => {
  const published = publishedNotesOf("0.1.2", folderOf("0.1.1", "0.1.2"), () => null);

  it("uploads this release's notes over the published ones, read back from beside the feed", () => {
    const upload = releaseNotesUpload("0.1.2", published, "notes.json");
    expect(uploadLines([upload])).toBe(
      `mac/release-notes.json\tnotes.json\tapplication/json; charset=utf-8\t${macUpdateFeedUrl}/release-notes.json`,
    );
  });

  it("refuses notes that are not this release's", () => {
    expect(refusal(() => releaseNotesUpload("0.1.3", published, "notes.json"))).toContain(
      "does not start with the notes of version 0.1.3",
    );
  });

  it("refuses a file that does not read as the published notes", () => {
    expect(refusal(() => readPublishedNotes("{", "notes.json"))).toContain("is not JSON");
    expect(
      refusal(() => readPublishedNotes('{"version":2,"releases":[]}', "notes.json")),
    ).toContain("does not read as release-notes.json");
    expect(readPublishedNotes(publishedNotesText(published), "notes.json")).toEqual(published);
  });
});
