import type {
  StudioChat,
  StudioExecutionMode,
  StudioLibraryFile,
  StudioProject,
  StudioProjectCodebase,
} from "@zeke/shared";
import { unreadCountWords } from "@zeke/shared/unreadCounts";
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

/** A thread's quiet second line, and what it names. */
export interface StudioThreadDetail {
  readonly kind: "branch" | "place" | "model";
  readonly text: string;
  /** The shorter form that follows a word such as "Working": the repo, not its branch. */
  readonly short: string;
}

/**
 * The most telling thing known about a thread: the branch it works on, else
 * where it works ("zeke-desktop · worktree"), else its model, else "Project
 * only" in a project with folders. `null` when none is known. `codebases` are
 * the folders it could work in.
 */
export const studioThreadDetail = (
  chat: Pick<StudioChat, "projectId" | "codebaseId" | "executionMode" | "worktreeBranch">,
  codebases: ReadonlyArray<StudioProjectCodebase>,
  modelLabel: string | null,
): StudioThreadDetail | null => {
  const codebase =
    chat.codebaseId === null || chat.executionMode === "project_only"
      ? undefined
      : codebases.find((entry) => entry.codebaseId === chat.codebaseId);
  if (codebase !== undefined) {
    return chat.executionMode === "worktree" && chat.worktreeBranch !== null
      ? { kind: "branch", text: chat.worktreeBranch, short: codebase.name }
      : {
          kind: "place",
          text: `${codebase.name} · ${chat.executionMode}`,
          short: codebase.name,
        };
  }
  if (modelLabel !== null) {
    return { kind: "model", text: modelLabel, short: modelLabel };
  }
  return chat.projectId !== null && codebases.length > 0
    ? { kind: "place", text: "Project only", short: "Project only" }
    : null;
};

/** How much in some threads waits on the person. */
export interface StudioNeedsYou {
  /** Approvals to answer, over all of them. */
  readonly approvals: number;
  /** Threads that were cut off, at rest until the person continues or retries. */
  readonly interrupted: number;
}

/**
 * What `threads` need from the person: for one row, or for whatever hides
 * several (a folded group). It must show wherever they do not.
 */
export const studioNeedsYou = (threads: ReadonlyArray<StudioChatSummary>): StudioNeedsYou => {
  let approvals = 0;
  let interrupted = 0;
  for (const summary of threads) {
    approvals += summary.pendingApprovalCount;
    if (summary.activeRunStatus === null && summary.hasInterruptedRun) {
      interrupted += 1;
    }
  }
  return { approvals, interrupted };
};

/** `needs` in words, for a screen reader: "2 pending approvals, 1 interrupted thread"; `null` for nothing. */
export const studioNeedsYouWords = ({ approvals, interrupted }: StudioNeedsYou): string | null => {
  const parts = [
    ...(approvals > 0
      ? [unreadCountWords(approvals, "pending approval", "pending approvals")]
      : []),
    ...(interrupted > 0
      ? [unreadCountWords(interrupted, "interrupted thread", "interrupted threads")]
      : []),
  ];
  return parts.length > 0 ? parts.join(", ") : null;
};

/**
 * The threads a list shows before "Show N more": the first `limit`, and any
 * further down that is open or needs the person or is at work, so none of
 * those is ever out of sight.
 */
export const studioThreadsAtRest = (
  threads: ReadonlyArray<StudioChatSummary>,
  limit: number,
  selectedChatId: string | null,
): ReadonlyArray<StudioChatSummary> =>
  threads.filter(
    (summary, index) =>
      index < limit ||
      summary.chat.chatId === selectedChatId ||
      summary.activeRunStatus !== null ||
      summary.pendingApprovalCount > 0 ||
      summary.hasInterruptedRun,
  );
