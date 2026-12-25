import type { StudioPrivateFilesChoice } from "@zeke/shared";
import {
  listStudioPrivateFileNames,
  pickStudioPrivateFiles,
  type StudioPrivateFilesFound,
  studioMaxPrivateFiles,
  studioWorktreeIncludeFile,
} from "@zeke/shared/studioPrivateFiles";

/** What the drawer shows and saves about a repo's private files (`.env`). */

/** The drawer's edits: what the person decided in it, and nothing they didn't touch. */
export interface PrivateFilesEdits {
  /** `true` to copy the file, `false` to leave it out. */
  readonly decisions: ReadonlyMap<string, boolean>;
  /** The "Always" box, once touched. */
  readonly always: boolean | null;
}

export const noPrivateFilesEdits: PrivateFilesEdits = { decisions: new Map(), always: null };

export interface PrivateFilesDrawer {
  readonly found: StudioPrivateFilesFound;
  readonly saved: StudioPrivateFilesChoice | null;
  readonly isNewRepo: boolean;
  readonly edits: PrivateFilesEdits;
  /** The `copyPrivateFiles` setting. */
  readonly setting: boolean;
}

/** Whether files that appear later are copied too, as the drawer stands. */
const addsNewNow = ({ saved, edits, setting }: PrivateFilesDrawer): boolean =>
  edits.always ?? (saved === null ? setting : saved.addsNew);

/** Whether env files that appear later are copied without a word, as the drawer stands. */
export const copiesNewEnvFiles = (drawer: PrivateFilesDrawer): boolean =>
  (drawer.edits.always ?? drawer.setting) && addsNewNow(drawer);

/** The setting is on, but this repo was set up without it. */
export const isApartFromSetting = (drawer: PrivateFilesDrawer): boolean =>
  drawer.setting && drawer.edits.always === null && !addsNewNow(drawer);

/**
 * Whether each file is copied (`true`) or left out (`false`) as the drawer
 * stands; `null` for one of `.worktreeinclude` nobody has decided about.
 */
export const privateFileDecisions = (
  drawer: PrivateFilesDrawer,
): ReadonlyMap<string, boolean | null> => {
  const { found, saved, isNewRepo, edits, setting } = drawer;
  const { copied, needsApproval } = pickStudioPrivateFiles({
    source: found.source,
    files: found.files,
    choice: saved === null ? null : { ...saved, addsNew: addsNewNow(drawer) },
    always: edits.always ?? setting,
  });
  const isCopied = new Set(copied);
  const isWaiting = new Set(needsApproval);
  return new Map(
    found.files.map((file) => [
      file,
      edits.decisions.get(file) ??
        (isNewRepo || isCopied.has(file) ? true : isWaiting.has(file) ? null : false),
    ]),
  );
};

/**
 * The choice to save for the repo, or `undefined` to leave what is saved.
 * Attaching a repo allows what the drawer shows; after that a file its
 * `.worktreeinclude` adds stays undecided until the person decides about it.
 */
export const privateFilesChoiceToSave = (
  drawer: PrivateFilesDrawer,
): StudioPrivateFilesChoice | undefined => {
  const { found, saved, isNewRepo, edits } = drawer;
  if (
    found.files.length === 0 ||
    (!isNewRepo && edits.decisions.size === 0 && edits.always === null)
  ) {
    return undefined;
  }
  const decisions = privateFileDecisions(drawer);
  // A file that is gone for now keeps what was decided about it.
  const withUnseen = (decision: boolean, before: ReadonlyArray<string> | undefined) =>
    [
      ...found.files.filter((file) => decisions.get(file) === decision),
      ...(before ?? []).filter((file) => !decisions.has(file)),
    ].slice(0, studioMaxPrivateFiles);
  return {
    files: withUnseen(true, saved?.files),
    skipped: withUnseen(false, saved?.skipped),
    addsNew: addsNewNow(drawer),
  };
};

/** One line for Settings: what the repo's new worktrees get. */
export const describePrivateFiles = (args: {
  readonly found: StudioPrivateFilesFound;
  readonly choice: StudioPrivateFilesChoice | null;
  readonly setting: boolean;
}): string => {
  const { found, choice, setting } = args;
  const { copied, needsApproval } = pickStudioPrivateFiles({
    source: found.source,
    files: found.files,
    choice,
    always: setting,
  });
  if (found.source === "worktreeinclude") {
    const waiting = needsApproval.length;
    return `Follows the ${studioWorktreeIncludeFile} file in the repo${
      waiting === 0 ? "" : ` · ${waiting} ${waiting === 1 ? "file" : "files"} waiting for your OK`
    }`;
  }
  // Otherwise "Always copy private files" above would seem to cover this repo too.
  const apart = setting && choice !== null && !choice.addsNew ? " · keeps its own choice" : "";
  if (copied.length > 0) {
    return `Copies ${listStudioPrivateFileNames(copied, 3)}${apart}`;
  }
  if (found.files.length === 0 && found.refused.length === 0) {
    return "No private files found";
  }
  return choice === null ? "Copies nothing yet" : `Copies nothing${apart}`;
};
