import type {
  StudioChat,
  StudioExecutionMode,
  StudioLibraryFile,
  StudioProject,
  StudioProjectCodebase,
} from "@zeke/shared";
import type { StudioChatSummary } from "../../studioIpc.ts";

/**
 * Pure helpers for Studio projects in the window: the monogram badge's
 * letters and warm tint, and which threads and files belong where.
 */

/**
 * Two letters for a project's badge: a short first word as written
 * ("Q3 Board Prep" → "Q3"), else the first letters of two words
 * ("Launch plan" → "LP"), else the name's first two letters ("Hiring" → "HI").
 */
export const studioProjectMonogram = (name: string): string => {
  const words = name
    .trim()
    .split(/\s+/)
    .map((word) => word.replace(/[^\p{L}\p{N}]/gu, ""))
    .filter((word) => word.length > 0);
  const first = words[0];
  if (first === undefined) {
    return "?";
  }
  if (first.length <= 2) {
    return first.toLocaleUpperCase();
  }
  const second = words[1];
  if (second !== undefined) {
    return `${Array.from(first)[0] ?? ""}${Array.from(second)[0] ?? ""}`.toLocaleUpperCase();
  }
  return Array.from(first).slice(0, 2).join("").toLocaleUpperCase();
};

// Written out in full so Tailwind finds them; the same warm tints as avatars.
const projectTints = [
  "bg-avatar-1",
  "bg-avatar-2",
  "bg-avatar-3",
  "bg-avatar-4",
  "bg-avatar-5",
  "bg-avatar-6",
] as const;

export const studioProjectTintCount = projectTints.length;

/** The badge's background class for `tintIndex` (0–5). */
export const studioProjectTintClass = (tintIndex: number): string =>
  projectTints[tintIndex] ?? projectTints[0];

/** `projectId` when it names an active project, else `null` (no project, or archived). */
export const activeProjectIdOf = (
  projectId: string | null,
  projects: ReadonlyArray<StudioProject>,
): string | null =>
  projectId !== null && projects.some((project) => project.projectId === projectId)
    ? projectId
    : null;

/** The threads of one project, or (`null`) those in no active project. */
export const studioThreadsIn = (
  chats: ReadonlyArray<StudioChatSummary>,
  projectId: string | null,
  projects: ReadonlyArray<StudioProject>,
): ReadonlyArray<StudioChatSummary> =>
  chats.filter((summary) => activeProjectIdOf(summary.chat.projectId, projects) === projectId);

/** Live files of one project. */
export const studioFilesIn = (
  files: ReadonlyArray<StudioLibraryFile>,
  projectId: string,
): ReadonlyArray<StudioLibraryFile> =>
  files.filter((file) => file.deletedAt === null && file.projectId === projectId);

/** A thread's title as the sidebar shows it. */
export const studioThreadTitle = (chat: Pick<StudioChat, "title">): string =>
  chat.title.trim().length > 0 ? chat.title : "New conversation";

/** The folders attached to one project, oldest first. */
export const studioCodebasesIn = (
  codebases: ReadonlyArray<StudioProjectCodebase>,
  projectId: string | null,
): ReadonlyArray<StudioProjectCodebase> =>
  projectId === null ? [] : codebases.filter((codebase) => codebase.projectId === projectId);

/** Personal (unscoped) codebases that do not belong to any project, oldest first. */
export const studioPersonalCodebases = (
  codebases: ReadonlyArray<StudioProjectCodebase>,
): ReadonlyArray<StudioProjectCodebase> =>
  codebases.filter((codebase) => codebase.projectId === null);

/** "1 repo", "3 repos": the sidebar's quiet count beside a project. */
export const studioRepoCountLabel = (count: number): string =>
  count === 1 ? "1 repo" : `${count} repos`;

const executionModeLabels: Readonly<Record<StudioExecutionMode, string>> = {
  worktree: "Worktree",
  main: "Main folder",
  folder: "Folder",
  project_only: "Project only",
};

/** The composer's words for where a thread works. */
export const studioExecutionModeLabel = (mode: StudioExecutionMode): string =>
  executionModeLabels[mode];

/** The modes a codebase allows: a Git checkout's worktree or main folder, else the folder itself. */
export const studioModesFor = (
  codebase: Pick<StudioProjectCodebase, "isGitRepo">,
): ReadonlyArray<StudioExecutionMode> => (codebase.isGitRepo ? ["worktree", "main"] : ["folder"]);

/**
 * A thread's quiet sub-caption in a project with folders attached:
 * "zeke-desktop · worktree", or "Project only".
 */
export const studioThreadCodebaseCaption = (
  chat: Pick<StudioChat, "codebaseId" | "executionMode">,
  codebases: ReadonlyArray<StudioProjectCodebase>,
): string => {
  const codebase =
    chat.codebaseId === null
      ? undefined
      : codebases.find((entry) => entry.codebaseId === chat.codebaseId);
  if (codebase === undefined || chat.executionMode === "project_only") {
    return "Project only";
  }
  return `${codebase.name} · ${chat.executionMode}`;
};
