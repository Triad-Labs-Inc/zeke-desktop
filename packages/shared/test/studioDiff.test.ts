import { describe, expect, it } from "vitest";
import {
  buildStudioSplitRows,
  parseUnifiedDiff,
  splitStudioTextLines,
  studioDiffFileName,
  synthesizeAddedFileDiff,
} from "../src/studioDiff.ts";
import {
  buildStudioAddressFeedbackPrompt,
  type StudioChatPullRequest,
  studioPrUnavailableText,
} from "../src/studioPrLoop.ts";

const modifiedPatch = [
  "diff --git a/src/app.ts b/src/app.ts",
  "index 1111111..2222222 100644",
  "--- a/src/app.ts",
  "+++ b/src/app.ts",
  "@@ -1,4 +1,5 @@ export function app() {",
  " const a = 1;",
  "-const b = 2;",
  "+const b = 3;",
  "+const c = 4;",
  " const d = 5;",
  " ",
  "@@ -20,2 +21,2 @@",
  "-old tail",
  "+new tail",
  " end",
  "",
].join("\n");

describe("parseUnifiedDiff", () => {
  it("numbers old and new lines across hunks", () => {
    const parsed = parseUnifiedDiff(modifiedPatch);
    expect(parsed.binary).toBe(false);
    expect(parsed.additions).toBe(3);
    expect(parsed.deletions).toBe(2);
    expect(parsed.hunks).toHaveLength(2);
    const [first, second] = parsed.hunks;
    expect(first!.header).toBe("@@ -1,4 +1,5 @@ export function app() {");
    expect(first!.lines).toEqual([
      { kind: "context", oldLine: 1, newLine: 1, text: "const a = 1;" },
      { kind: "del", oldLine: 2, newLine: null, text: "const b = 2;" },
      { kind: "add", oldLine: null, newLine: 2, text: "const b = 3;" },
      { kind: "add", oldLine: null, newLine: 3, text: "const c = 4;" },
      { kind: "context", oldLine: 3, newLine: 4, text: "const d = 5;" },
      { kind: "context", oldLine: 4, newLine: 5, text: "" },
    ]);
    expect(second!.oldStart).toBe(20);
    expect(second!.newStart).toBe(21);
    expect(second!.lines.map((line) => [line.kind, line.oldLine, line.newLine])).toEqual([
      ["del", 20, null],
      ["add", null, 21],
      ["context", 21, 22],
    ]);
  });

  it("skips no-newline markers and reads single-line hunk headers", () => {
    const parsed = parseUnifiedDiff(
      [
        "--- a/x.txt",
        "+++ b/x.txt",
        "@@ -1 +1 @@",
        "-before",
        "\\ No newline at end of file",
        "+after",
        "\\ No newline at end of file",
      ].join("\n"),
    );
    expect(parsed.hunks).toHaveLength(1);
    expect(parsed.hunks[0]!.oldLines).toBe(1);
    expect(parsed.hunks[0]!.lines).toEqual([
      { kind: "del", oldLine: 1, newLine: null, text: "before" },
      { kind: "add", oldLine: null, newLine: 1, text: "after" },
    ]);
  });

  it("reads a rename with no line changes, a deleted file, and an empty patch", () => {
    const rename = parseUnifiedDiff(
      [
        "diff --git a/old name.txt b/new name.txt",
        "similarity index 100%",
        "rename from old name.txt",
        "rename to new name.txt",
        "",
      ].join("\n"),
    );
    expect(rename.hunks).toEqual([]);
    expect(rename.binary).toBe(false);

    const deleted = parseUnifiedDiff(
      [
        "deleted file mode 100644",
        "--- a/gone.txt",
        "+++ /dev/null",
        "@@ -1,2 +0,0 @@",
        "-one",
        "-two",
        "",
      ].join("\n"),
    );
    expect(deleted.deletions).toBe(2);
    expect(deleted.hunks[0]!.lines.every((line) => line.newLine === null)).toBe(true);

    expect(parseUnifiedDiff("")).toEqual({ binary: false, hunks: [], additions: 0, deletions: 0 });
  });

  it("marks binary files and gives them no hunks", () => {
    const parsed = parseUnifiedDiff(
      [
        "diff --git a/logo.png b/logo.png",
        "index 1..2 100644",
        "Binary files a/logo.png and b/logo.png differ",
        "",
      ].join("\n"),
    );
    expect(parsed.binary).toBe(true);
    expect(parsed.hunks).toEqual([]);
  });

  it("keeps the lines of a hunk cut short by a truncated read, and CRLF text", () => {
    const parsed = parseUnifiedDiff("@@ -1,10 +1,10 @@\r\n line one\r\n-two\r\n+TWO");
    expect(parsed.hunks[0]!.lines.map((line) => line.text)).toEqual(["line one", "two", "TWO"]);
  });
});

describe("synthesizeAddedFileDiff", () => {
  it("shows a new text file as one all-added hunk", () => {
    const added = synthesizeAddedFileDiff("notes with spaces.md", "one\ntwo\n");
    expect(added.hunks).toHaveLength(1);
    expect(added.hunks[0]!.header).toBe("@@ -0,0 +1,2 @@");
    expect(added.hunks[0]!.lines).toEqual([
      { kind: "add", oldLine: null, newLine: 1, text: "one" },
      { kind: "add", oldLine: null, newLine: 2, text: "two" },
    ]);
    expect(added.patch).toContain("+++ b/notes with spaces.md");
    expect(added.patch).not.toContain("No newline");
    // Its own patch parses back to the same hunks.
    expect(parseUnifiedDiff(added.patch).hunks).toEqual(added.hunks);
  });

  it("notes a missing final newline and shows an empty file with no hunks", () => {
    const noNewline = synthesizeAddedFileDiff("a.txt", "only");
    expect(noNewline.patch).toContain("\\ No newline at end of file");
    expect(parseUnifiedDiff(noNewline.patch).hunks).toEqual(noNewline.hunks);
    expect(synthesizeAddedFileDiff("empty.txt", "").hunks).toEqual([]);
  });

  it("counts lines the way Git does", () => {
    expect(splitStudioTextLines("")).toEqual([]);
    expect(splitStudioTextLines("a")).toEqual(["a"]);
    expect(splitStudioTextLines("a\n")).toEqual(["a"]);
    expect(splitStudioTextLines("a\r\nb\n\n")).toEqual(["a", "b", ""]);
  });
});

describe("buildStudioSplitRows", () => {
  it("pairs removed lines with the added lines after them, and context on both sides", () => {
    const hunk = parseUnifiedDiff(modifiedPatch).hunks[0]!;
    const rows = buildStudioSplitRows(hunk);
    expect(rows.map((row) => [row.left?.text ?? null, row.right?.text ?? null])).toEqual([
      ["const a = 1;", "const a = 1;"],
      ["const b = 2;", "const b = 3;"],
      [null, "const c = 4;"],
      ["const d = 5;", "const d = 5;"],
      ["", ""],
    ]);
  });

  it("leaves the new side empty for removed-only runs", () => {
    const hunk = parseUnifiedDiff("@@ -1,3 +1,1 @@\n-a\n-b\n c\n").hunks[0]!;
    expect(
      buildStudioSplitRows(hunk).map((row) => [row.left?.text, row.right?.text ?? null]),
    ).toEqual([
      ["a", null],
      ["b", null],
      ["c", "c"],
    ]);
  });

  it("names a file by its last segment", () => {
    expect(studioDiffFileName("src/lib/app.ts")).toBe("app.ts");
    expect(studioDiffFileName("README.md")).toBe("README.md");
  });
});

const pr = (overrides: Partial<StudioChatPullRequest> = {}): StudioChatPullRequest => ({
  number: 7,
  title: "Fix the scroll jump",
  url: "https://github.com/example/repo/pull/7",
  state: "open",
  isDraft: false,
  headSha: "abc1234",
  mergeable: "MERGEABLE",
  checks: [],
  comments: [],
  ...overrides,
});

describe("buildStudioAddressFeedbackPrompt", () => {
  it("names failing checks and quotes review comments with where they are", () => {
    const prompt = buildStudioAddressFeedbackPrompt(
      pr({
        checks: [
          { name: "check", status: "passed", url: null },
          { name: "typecheck", status: "failed", url: null },
        ],
        comments: [
          {
            id: "1",
            author: "greptile-apps[bot]",
            path: "src/scroll.ts",
            line: 12,
            body: "This can be undefined.\nGuard it.",
            url: null,
            createdAt: "2026-01-01T00:00:00Z",
          },
        ],
      }),
    );
    expect(prompt).toContain("PR #7");
    expect(prompt).toContain("  > typecheck");
    expect(prompt).not.toContain("> check\n");
    expect(prompt).toContain("  > greptile-apps[bot] on src/scroll.ts:12:");
    expect(prompt).toContain("  > This can be undefined.\n  > Guard it.");
  });

  it("is null with nothing to address", () => {
    expect(
      buildStudioAddressFeedbackPrompt(
        pr({ checks: [{ name: "check", status: "passed", url: null }] }),
      ),
    ).toBeNull();
  });

  it("explains why pull requests aren't available, calmly", () => {
    expect(studioPrUnavailableText(null)).toBeNull();
    expect(studioPrUnavailableText("no_gh")).toBe(
      "Install and sign in to GitHub CLI (gh auth login) to open and track PRs here.",
    );
    expect(studioPrUnavailableText("on_default_branch")).toContain("worktree thread");
  });
});
