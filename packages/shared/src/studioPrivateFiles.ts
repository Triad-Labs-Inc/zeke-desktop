/**
 * Pure, Effect-free rules for the private files (such as `.env`) copied into
 * new Studio worktrees, shared by Main (which copies them) and the window
 * (which says what will be copied).
 */

/** The file at the root of a repo's main folder that lists what to copy. */
export const studioWorktreeIncludeFile = ".worktreeinclude";
/** The most files copied into one worktree, and the most one choice names. */
export const studioMaxPrivateFiles = 200;
export const studioPrivateFilePathMaxLength = 1_024;

/** What a person chose to copy into a repo's new worktrees; paths are from the repo's root. */
export interface StudioPrivateFilesChoiceValue {
  /** Files the person allowed. */
  readonly files: ReadonlyArray<string>;
  /** Files the person left out. */
  readonly skipped: ReadonlyArray<string>;
  /** Whether env files that appear later are copied too, while `copyPrivateFiles` is on. */
  readonly addsNew: boolean;
}

/** The private files a repo's main folder holds now. */
export interface StudioPrivateFilesFound {
  /** `worktreeinclude` when the repo's own list decides, else the env files Zeke found. */
  readonly source: "worktreeinclude" | "env_files";
  readonly files: ReadonlyArray<string>;
  /** Files that would count but can't be copied, such as a link to outside the repo. */
  readonly refused: ReadonlyArray<string>;
  /** `false` when looking stopped early, at a limit. */
  readonly isComplete: boolean;
}

/** `.env`, or `.env.` and anything after it. */
export const isStudioEnvFileName = (name: string): boolean => /^\.env(?:\..+)?$/su.test(name);

const isEnvFile = (file: string): boolean =>
  isStudioEnvFileName(file.slice(file.lastIndexOf("/") + 1));

/** A path from the repo's root that can't leave it or reach into `.git`. */
export const isStudioPrivateFilePath = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= studioPrivateFilePathMaxLength &&
  !value.includes("\0") &&
  !/^[a-z]:/iu.test(value) &&
  value
    .split(/[\\/]/u)
    .every(
      (segment) =>
        segment !== "" && segment !== "." && segment !== ".." && segment.toLowerCase() !== ".git",
    );

export interface StudioPrivateFilesPick {
  readonly copied: ReadonlyArray<string>;
  /** Listed by `.worktreeinclude`, but the person hasn't allowed or declined them yet. */
  readonly needsApproval: ReadonlyArray<string>;
}

/**
 * Which of `files` go into a new worktree. A person's choice for the repo
 * comes before `always` (`copyPrivateFiles`), and `always` covers env files
 * only: `.worktreeinclude` arrives with the repo's commits, so a file it adds
 * waits until the person has decided about it.
 */
export const pickStudioPrivateFiles = (args: {
  readonly source: StudioPrivateFilesFound["source"];
  readonly files: ReadonlyArray<string>;
  readonly choice: StudioPrivateFilesChoiceValue | null;
  readonly always: boolean;
}): StudioPrivateFilesPick => {
  const { choice } = args;
  const allowed = new Set(choice?.files);
  const skipped = new Set(choice?.skipped);
  const addsNew = args.always && (choice === null || choice.addsNew);
  const copied: Array<string> = [];
  const needsApproval: Array<string> = [];
  for (const file of args.files) {
    if (allowed.has(file) || (addsNew && isEnvFile(file) && !skipped.has(file))) {
      copied.push(file);
    } else if (args.source === "worktreeinclude" && !skipped.has(file)) {
      needsApproval.push(file);
    }
  }
  return { copied, needsApproval };
};

/** `a`, `a and b`, `a, b and c`, or `a, b, c and 4 more`. */
export const listStudioPrivateFileNames = (
  files: ReadonlyArray<string>,
  maxShown: number,
): string => {
  const shown = files.length > maxShown ? files.slice(0, maxShown) : files;
  const rest = files.length - shown.length;
  const parts = rest > 0 ? [...shown, `${rest} more`] : shown;
  return parts.length <= 1
    ? (parts[0] ?? "")
    : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
};
