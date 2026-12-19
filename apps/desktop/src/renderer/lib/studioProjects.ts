import type { StudioChat, StudioLibraryFile, StudioProject } from "@zeke/shared";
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
