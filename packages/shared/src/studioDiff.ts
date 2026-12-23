/**
 * Pure, Effect-free contracts and helpers for a coding thread's uncommitted
 * changes: Main inspects Git and parses its unified diff here, and the window
 * renders the same structured hunks as a Unified or Split view.
 */

export type StudioGitFileStatus = "added" | "modified" | "deleted" | "renamed" | "untracked";

export interface StudioGitChangedFile {
  /** Path relative to the working folder, with `/` separators. */
  readonly path: string;
  /** The path before a rename; `null` otherwise. */
  readonly oldPath: string | null;
  readonly status: StudioGitFileStatus;
  readonly additions: number;
  readonly deletions: number;
  readonly binary: boolean;
  /** `true` when line counts for a large/uncounted new file were capped or skipped. */
  readonly countPartial?: boolean;
  readonly staged: boolean;
  readonly unstaged: boolean;
}

export interface StudioChatDiffSummary {
  /** `false` for a thread with no Git checkout: no Git or PR chrome shows for it. */
  readonly hasGitRepo: boolean;
  /** Live remote presence from `git remote` when inspected; refreshes on open, turn end, and focus. */
  readonly hasRemote?: boolean;
  readonly workingFolder: string | null;
  readonly branch: string | null;
  readonly baseBranch: string | null;
  readonly totalAdditions: number;
  readonly totalDeletions: number;
  readonly files: ReadonlyArray<StudioGitChangedFile>;
  /** More files changed than the list keeps. */
  readonly truncated: boolean;
  /** `true` when one or more new files exceeded the line-counting budget. */
  readonly countsPartial?: boolean;
  readonly clean: boolean;
  readonly inspectedAt: string;
}

export type StudioDiffLineKind = "context" | "add" | "del";

export interface StudioDiffLine {
  readonly kind: StudioDiffLineKind;
  readonly oldLine: number | null;
  readonly newLine: number | null;
  readonly text: string;
}

export interface StudioDiffHunk {
  /** The `@@ -a,b +c,d @@ context` line as Git wrote it. */
  readonly header: string;
  readonly oldStart: number;
  readonly oldLines: number;
  readonly newStart: number;
  readonly newLines: number;
  readonly lines: ReadonlyArray<StudioDiffLine>;
}

export interface StudioChatFileDiff {
  readonly path: string;
  readonly oldPath: string | null;
  readonly status: StudioGitFileStatus;
  readonly additions: number;
  readonly deletions: number;
  readonly binary: boolean;
  /** The diff was longer than Studio reads, so only its start is here. */
  readonly truncated: boolean;
  readonly patch: string;
  readonly hunks: ReadonlyArray<StudioDiffHunk>;
}

export const emptyStudioDiffSummary = (inspectedAt: string): StudioChatDiffSummary => ({
  hasGitRepo: false,
  workingFolder: null,
  branch: null,
  baseBranch: null,
  totalAdditions: 0,
  totalDeletions: 0,
  files: [],
  truncated: false,
  clean: true,
  inspectedAt,
});

export interface ParsedUnifiedDiff {
  readonly binary: boolean;
  readonly hunks: ReadonlyArray<StudioDiffHunk>;
  readonly additions: number;
  readonly deletions: number;
}

const hunkHeaderPattern = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u;

const isBinaryMarker = (line: string): boolean =>
  (line.startsWith("Binary files ") && line.endsWith(" differ")) || line === "GIT binary patch";

/**
 * Parses one file's unified diff (`git diff` output) into hunks with old and
 * new line numbers. Lines before the first `@@` (the `diff --git`, `index`,
 * `---`, `+++` and rename headers) are skipped; `\ No newline at end of file`
 * markers never become lines. A hunk cut short (a truncated read) keeps the
 * lines it has.
 */
export const parseUnifiedDiff = (patch: string): ParsedUnifiedDiff => {
  const hunks: Array<StudioDiffHunk> = [];
  let binary = false;
  let additions = 0;
  let deletions = 0;
  let current: {
    header: string;
    oldStart: number;
    oldLines: number;
    newStart: number;
    newLines: number;
    lines: Array<StudioDiffLine>;
    oldRemaining: number;
    newRemaining: number;
    oldNext: number;
    newNext: number;
  } | null = null;
  const flush = () => {
    if (current !== null) {
      const { header, oldStart, oldLines, newStart, newLines, lines } = current;
      hunks.push({ header, oldStart, oldLines, newStart, newLines, lines });
      current = null;
    }
  };
  const rawLines = patch.split("\n");
  // A trailing newline leaves one empty element that is not a diff line.
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }
  for (const rawLine of rawLines) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const header = hunkHeaderPattern.exec(line);
    if (header !== null) {
      flush();
      const oldStart = Number(header[1]);
      const oldLines = header[2] === undefined ? 1 : Number(header[2]);
      const newStart = Number(header[3]);
      const newLines = header[4] === undefined ? 1 : Number(header[4]);
      current = {
        header: line,
        oldStart,
        oldLines,
        newStart,
        newLines,
        lines: [],
        oldRemaining: oldLines,
        newRemaining: newLines,
        oldNext: oldStart,
        newNext: newStart,
      };
      continue;
    }
    if (current === null || (current.oldRemaining <= 0 && current.newRemaining <= 0)) {
      // Outside a hunk: file headers, or the next file's `diff --git` in a combined patch.
      if (isBinaryMarker(line)) {
        binary = true;
      }
      if (current !== null && !line.startsWith("\\")) {
        flush();
      }
      continue;
    }
    const marker = line.charAt(0);
    const text = line.slice(1);
    if (marker === "+") {
      current.lines.push({ kind: "add", oldLine: null, newLine: current.newNext, text });
      current.newNext += 1;
      current.newRemaining -= 1;
      additions += 1;
    } else if (marker === "-") {
      current.lines.push({ kind: "del", oldLine: current.oldNext, newLine: null, text });
      current.oldNext += 1;
      current.oldRemaining -= 1;
      deletions += 1;
    } else if (marker === " " || line.length === 0) {
      // Some tools strip the single space of an empty context line.
      current.lines.push({
        kind: "context",
        oldLine: current.oldNext,
        newLine: current.newNext,
        text,
      });
      current.oldNext += 1;
      current.newNext += 1;
      current.oldRemaining -= 1;
      current.newRemaining -= 1;
    }
    // `\ No newline at end of file` and anything else is not a line of the file.
  }
  flush();
  return { binary, hunks, additions, deletions };
};

/** Splits file text into lines the way Git counts them: a final newline ends, not starts, a line. */
export const splitStudioTextLines = (text: string): ReadonlyArray<string> => {
  if (text.length === 0) {
    return [];
  }
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
};

/**
 * A new (untracked) text file as Git would show it once added: one all-added
 * hunk, and the patch text for copying.
 */
export const synthesizeAddedFileDiff = (
  filePath: string,
  text: string,
): { readonly patch: string; readonly hunks: ReadonlyArray<StudioDiffHunk> } => {
  const lines = splitStudioTextLines(text);
  if (lines.length === 0) {
    return {
      patch: `diff --git a/${filePath} b/${filePath}\nnew file\n--- /dev/null\n+++ b/${filePath}\n`,
      hunks: [],
    };
  }
  const header = `@@ -0,0 +1,${lines.length} @@`;
  const endsWithoutNewline = !text.endsWith("\n");
  const patch = [
    `diff --git a/${filePath} b/${filePath}`,
    "new file",
    "--- /dev/null",
    `+++ b/${filePath}`,
    header,
    ...lines.map((line) => `+${line}`),
    ...(endsWithoutNewline ? ["\\ No newline at end of file"] : []),
    "",
  ].join("\n");
  return {
    patch,
    hunks: [
      {
        header,
        oldStart: 0,
        oldLines: 0,
        newStart: 1,
        newLines: lines.length,
        lines: lines.map((line, index) => ({
          kind: "add" as const,
          oldLine: null,
          newLine: index + 1,
          text: line,
        })),
      },
    ],
  };
};

/** One row of a side-by-side diff: the old line on the left, the new on the right. */
export interface StudioSplitDiffRow {
  readonly left: StudioDiffLine | null;
  readonly right: StudioDiffLine | null;
}

/**
 * Pairs a hunk's lines side by side: context lines sit on both sides, and each
 * run of removed lines pairs, in order, with the added lines that follow it;
 * the longer side's extra lines face an empty cell.
 */
export const buildStudioSplitRows = (hunk: StudioDiffHunk): ReadonlyArray<StudioSplitDiffRow> => {
  const rows: Array<StudioSplitDiffRow> = [];
  const lines = hunk.lines;
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    if (line.kind === "context") {
      rows.push({ left: line, right: line });
      index += 1;
      continue;
    }
    const dels: Array<StudioDiffLine> = [];
    const adds: Array<StudioDiffLine> = [];
    while (index < lines.length && lines[index]!.kind === "del") {
      dels.push(lines[index]!);
      index += 1;
    }
    while (index < lines.length && lines[index]!.kind === "add") {
      adds.push(lines[index]!);
      index += 1;
    }
    const count = Math.max(dels.length, adds.length);
    for (let pair = 0; pair < count; pair += 1) {
      rows.push({ left: dels[pair] ?? null, right: adds[pair] ?? null });
    }
  }
  return rows;
};

/** The last segment of a changed file's path, for the file strip. */
export const studioDiffFileName = (filePath: string): string => {
  const slash = filePath.lastIndexOf("/");
  return slash === -1 ? filePath : filePath.slice(slash + 1);
};
