import { homedir } from "node:os";
import path from "node:path";
import {
  canonicalizePathWithMissingTail,
  isWithinDirectoryCaseInsensitive,
  resolveExistingDirectory,
  walkPathResolvingSymlinks,
} from "./pathContainment.ts";

/**
 * Zeke's own app data, which no agent may open: the saved messages (`cache*.sqlite`), unsent
 * drafts, sign-ins and Studio's store. The Zeke tools are the way in, as they check what the
 * person may read and gave away; a file checks nothing.
 *
 * Holds in every permission mode, but only as far as a harness asks Zeke before it acts:
 * - Claude Code: its file tools and searches always, and any command that names the folder.
 * - Pi: every tool call, with commands as above.
 * - OpenCode: files outside the thread's folder, and commands as above. Files inside it are
 *   read without asking, which matters only to a thread whose folder holds the app data.
 * - Antigravity: what `agy` asks about. In Auto and for its unprompted edits it decides alone.
 * - Codex: edits, wider access and commands it asks about. It reads files with commands, which
 *   its sandbox lets read anywhere, and it asks about few of them outside `supervised`.
 *
 * A command is only text here: one that reaches the folder without naming it (`cd` first, a
 * script, a variable) runs. Only the operating system could stop that, and it sees the agent as
 * the person. So agents are also told not to (`zekeToolInstructions`).
 *
 * Plain Node/TypeScript with zero Electron, Effect, or `node:sqlite` imports.
 */

export interface StudioPrivateFolderInput {
  readonly workDir: string;
  readonly inputsDir?: string | null;
  readonly readOnlyRoots?: ReadonlyArray<string>;
  readonly extraWritableRoots?: ReadonlyArray<string>;
  readonly privateRoots?: ReadonlyArray<string>;
}

/** For the agent, which must not take this for the person's own "no". */
export const privateFolderNote =
  "That is Zeke's own app data, which agents may not open. Read channels, direct messages and Spaces with the Zeke tools instead.";

const spellingsOf = (folder: string): ReadonlyArray<string> => {
  const resolved = path.resolve(folder);
  return Array.from(new Set([resolved, canonicalizePathWithMissingTail(resolved) ?? resolved]));
};

interface PrivateRoot {
  readonly spellings: ReadonlyArray<string>;
  /** The run's own folders in it, which stay open. */
  readonly ownFolders: ReadonlyArray<string>;
}

const privateRootsOf = (input: StudioPrivateFolderInput): ReadonlyArray<PrivateRoot> => {
  const roots = (input.privateRoots ?? []).filter((root) => root.trim().length > 0);
  if (roots.length === 0) return [];
  const own = [
    input.workDir,
    input.inputsDir ?? "",
    ...(input.readOnlyRoots ?? []),
    ...(input.extraWritableRoots ?? []),
  ]
    .filter((folder) => folder.trim().length > 0)
    .flatMap(spellingsOf);
  return roots.map((root) => {
    const spellings = spellingsOf(root);
    return {
      spellings,
      ownFolders: own.filter((folder) =>
        spellings.some(
          (spelling) =>
            isWithinDirectoryCaseInsensitive(spelling, folder) &&
            !isWithinDirectoryCaseInsensitive(folder, spelling),
        ),
      ),
    };
  });
};

const withHome = (candidate: string): string =>
  candidate === "~" || /^~[\\/]/u.test(candidate) ? `${homedir()}${candidate.slice(1)}` : candidate;

/** Where `candidate` leads, both as it is spelled and behind any links on its way. */
const placesOf = (candidate: string, baseCwd: string): ReadonlyArray<string> => {
  const named = withHome(candidate.trim());
  const base = resolveExistingDirectory(baseCwd) ?? path.resolve(baseCwd);
  const walked = walkPathResolvingSymlinks(base, named);
  return [path.resolve(base, named), ...(walked.ok ? [walked.resolvedPath] : [])];
};

/** Whether `candidate` is in Zeke's app data, but not in one of the run's own folders there. */
export const isPrivateStudioPath = (
  input: StudioPrivateFolderInput,
  candidate: string,
  baseCwd: string = input.workDir,
): boolean => {
  const roots = privateRootsOf(input);
  if (roots.length === 0 || candidate.trim().length === 0 || candidate.includes("\0")) return false;
  const places = placesOf(candidate, baseCwd);
  return roots.some(({ spellings, ownFolders }) =>
    places.some(
      (place) =>
        spellings.some((root) => isWithinDirectoryCaseInsensitive(root, place)) &&
        !ownFolders.some((folder) => isWithinDirectoryCaseInsensitive(folder, place)),
    ),
  );
};

/** Whether a search that starts in `folder` walks into Zeke's app data, or starts there. */
export const doesSearchReachPrivateFolder = (
  input: StudioPrivateFolderInput,
  folder: string,
  baseCwd: string = input.workDir,
): boolean => {
  if (isPrivateStudioPath(input, folder, baseCwd)) return true;
  const roots = privateRootsOf(input);
  if (roots.length === 0 || folder.trim().length === 0 || folder.includes("\0")) return false;
  const places = placesOf(folder, baseCwd);
  return roots.some(({ spellings }) =>
    places.some((place) => spellings.some((root) => isWithinDirectoryCaseInsensitive(place, root))),
  );
};

/** The part of a glob before its first wildcard: the folder it starts in. */
export const folderOfGlob = (pattern: string): string => {
  const wildcard = pattern.search(/[*?[{]/u);
  if (wildcard === -1) return pattern;
  const before = pattern.slice(0, wildcard);
  return before.slice(0, Math.max(before.lastIndexOf("/"), before.lastIndexOf("\\")) + 1);
};

/**
 * Where a search in `folder` for files like `glob` starts, as a glob can lead out of the folder;
 * blank when that is the folder itself.
 */
export const startOfGlob = (glob: string, folder: string): string => {
  const start = folderOfGlob(glob);
  return start.trim().length === 0 || path.isAbsolute(start) || /^~[\\/]/u.test(start)
    ? start
    : `${folder}/${start}`;
};

/** A command and a path in one spelling: no quotes or escapes, one kind of slash, one case. */
const plainText = (text: string): string => {
  const home = homedir();
  const isWindows = process.platform === "win32";
  return (isWindows ? text.replace(/\\/gu, "/") : text.replace(/\\(.)/gu, "$1"))
    .replace(/["'`]/gu, "")
    .replace(/\$\{HOME\}|\$HOME\b|\$env:USERPROFILE\b|%USERPROFILE%/giu, () => home)
    .replace(/(^|[\s=:(<>;|&])~(?=\/)/gu, (_match, before: string) => `${before}${home}`)
    .replace(/\\/gu, "/")
    .replace(/\/(?:\.?\/)+/gu, "/")
    .toLowerCase();
};

/** A `..` that leads out of a folder, which the one in `main..topic` or `./...` does not. */
const leadsUp = /(?:^|[^\w.])\.\.(?![\w.])/u;

/** Whether `rest`, a command from a private folder's name on, names only one of the run's own in it. */
const staysInOwnFolder = (rest: string, ownFolders: ReadonlyArray<string>): boolean =>
  ownFolders.some((folder) => {
    if (!rest.startsWith(folder)) return false;
    const after = rest.slice(folder.length);
    // `…/chat-2` is another folder than `…/chat`. Any later `..` counts, as `cd …/chat && cat
    // ../x` leaves it too, and quotes are gone by now, so where a path ends is not certain.
    return /^(?:$|[/\s;|&<>():])/u.test(after) && !leadsUp.test(after);
  });

/**
 * Whether a command names Zeke's app data, or runs in it. Reads the text only, so it stops an
 * agent that goes for the files, not one that hides that it does.
 */
export const doesCommandNamePrivateFolder = (
  input: StudioPrivateFolderInput,
  command: string,
  cwd: string = input.workDir,
): boolean => {
  const roots = privateRootsOf(input);
  if (roots.length === 0) return false;
  if (isPrivateStudioPath(input, cwd)) return true;
  const text = plainText(command);
  return roots.some(({ spellings, ownFolders }) => {
    const own = ownFolders.map(plainText);
    return spellings.some((spelling) => {
      const root = plainText(spelling);
      for (let at = text.indexOf(root); at !== -1; at = text.indexOf(root, at + 1)) {
        const rest = text.slice(at);
        // `…/Zeke-notes` is another folder than `…/Zeke`.
        if (!/^[\w.-]/u.test(rest.slice(root.length)) && !staysInOwnFolder(rest, own)) return true;
      }
      return false;
    });
  });
};

/** The private folders that hold none of the run's own, so that they can be closed whole. */
export const closedPrivateRoots = (input: StudioPrivateFolderInput): ReadonlyArray<string> =>
  Array.from(
    new Set(
      privateRootsOf(input).flatMap(({ spellings, ownFolders }) =>
        ownFolders.length === 0 ? spellings : [],
      ),
    ),
  );
