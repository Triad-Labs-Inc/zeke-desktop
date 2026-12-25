import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { foldersUpFrom } from "./ownPermissions.ts";

const canonical = (folder: string): string => {
  try {
    return realpathSync.native(folder);
  } catch {
    return folder;
  }
};

const readPath = (file: string, prefix: string, from: string): string | null => {
  if (!existsSync(file)) return null;
  const line = readFileSync(file, "utf8").trim();
  return line.startsWith(prefix) ? path.resolve(from, line.slice(prefix.length).trim()) : null;
};

/**
 * Every folder Git writes in for a checkout: its own Git folder and, for a linked
 * worktree, the one it shares with the main checkout, found from the folder itself as
 * Git does. Empty outside a repository; throws when a repository can't be read.
 */
export const gitFoldersOf = (folder: string): ReadonlyArray<string> => {
  const dotGit = foldersUpFrom(folder)
    .map((each) => path.join(each, ".git"))
    .find((each) => existsSync(each));
  if (dotGit === undefined) return [];
  const isFile = lstatSync(canonical(dotGit)).isFile();
  const own = isFile ? readPath(dotGit, "gitdir:", path.dirname(dotGit)) : dotGit;
  if (own === null) throw new Error("This folder's Git files can't be read.");
  const shared = readPath(path.join(own, "commondir"), "", own);
  // An agent goes by the place too: `<shared>/worktrees/<name>`, whatever `commondir` says.
  const above = path.dirname(own);
  const folders = [
    dotGit,
    own,
    ...(shared === null ? [] : [shared]),
    ...(isFile && path.basename(above) === "worktrees" ? [path.dirname(above)] : []),
  ];
  return [...new Set([...folders, ...folders.map(canonical)])];
};
