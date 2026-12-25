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

/** Live files of one project. */
export const studioFilesIn = (
  files: ReadonlyArray<StudioLibraryFile>,
  projectId: string,
): ReadonlyArray<StudioLibraryFile> =>
  files.filter((file) => file.deletedAt === null && file.projectId === projectId);

export { studioThreadTitle } from "../../studio/threadTitles.ts";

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

/** A thread that works in no codebase. Main's messages name this choice too. */
export const studioNoCodebaseLabel = "No repo";

const executionModeLabels: Readonly<Record<StudioExecutionMode, string>> = {
  worktree: "Own copy",
  main: "Main folder",
  folder: "Folder",
  project_only: studioNoCodebaseLabel,
};

/** The words under the message box for where in a codebase a thread works. */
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
 * where it works ("zeke-desktop · worktree"), else its model, else "No
 * repo" in a project with folders. `null` when none is known. `codebases` are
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
    ? { kind: "place", text: studioNoCodebaseLabel, short: studioNoCodebaseLabel }
    : null;
};

/** How much in some threads waits on the person. */
export interface StudioNeedsYou {
  /** Approvals to answer, over all of them. */
  readonly approvals: number;
  /** Questions to answer, over all of them. */
  readonly questions: number;
  /** Threads that were cut off, at rest until the person continues or retries. */
  readonly interrupted: number;
  /**
   * Threads inside others whose last run failed. A main thread's own failure
   * is told in its conversation, which the person was in.
   */
  readonly failed: number;
  /** Messages from other threads that a thread at rest reads once the person is there. */
  readonly messages: number;
  /** Threads that went back and forth with another, until the person says whether to keep going. */
  readonly paused: number;
}

export const noStudioNeeds: StudioNeedsYou = {
  approvals: 0,
  questions: 0,
  interrupted: 0,
  failed: 0,
  messages: 0,
  paused: 0,
};

export const addStudioNeeds = (one: StudioNeedsYou, other: StudioNeedsYou): StudioNeedsYou => ({
  approvals: one.approvals + other.approvals,
  questions: one.questions + other.questions,
  interrupted: one.interrupted + other.interrupted,
  failed: one.failed + other.failed,
  messages: one.messages + other.messages,
  paused: one.paused + other.paused,
});

export const studioNeedsAnything = (needs: StudioNeedsYou): boolean =>
  Object.values<number>({ ...needs }).some((count) => count > 0);

/**
 * What one thread needs from the person, itself. It must show wherever the
 * thread does not. `heldMail` is how many messages wait in it for the person.
 */
export const studioNeedsYou = (
  summary: StudioChatSummary,
  heldMail = 0,
  isPaused = false,
): StudioNeedsYou => {
  const { chat, mail } = summary;
  const isAtRest = summary.activeRunStatus === null;
  const interrupted = isAtRest && summary.hasInterruptedRun;
  const failed =
    isAtRest &&
    summary.lastRunStatus === "failed" &&
    chat.parentChatId !== null &&
    mail?.hasPending !== true;
  return {
    approvals: summary.pendingApprovalCount,
    questions: mail?.questionsForPerson ?? 0,
    interrupted: interrupted ? 1 : 0,
    failed: failed ? 1 : 0,
    messages: isAtRest && !interrupted ? heldMail : 0,
    paused: isAtRest && isPaused ? 1 : 0,
  };
};

/** `needs` in words, for a screen reader: "2 pending approvals, 1 interrupted thread"; `null` for nothing. */
export const studioNeedsYouWords = (needs: StudioNeedsYou): string | null => {
  const parts = (
    [
      [needs.approvals, "pending approval", "pending approvals"],
      [needs.questions, "question to answer", "questions to answer"],
      [needs.interrupted, "interrupted thread", "interrupted threads"],
      [needs.failed, "failed thread", "failed threads"],
      [needs.messages, "message waiting for you", "messages waiting for you"],
      [needs.paused, "paused thread", "paused threads"],
    ] as const
  ).flatMap(([count, one, many]) => (count > 0 ? [unreadCountWords(count, one, many)] : []));
  return parts.length > 0 ? parts.join(", ") : null;
};

/**
 * The threads a list shows before "Show N more": the first `limit`, and any
 * further down that must stay in sight (open, at work, or waiting on the
 * person), so none of those is ever hidden.
 */
export const studioThreadsAtRest = <T>(
  threads: ReadonlyArray<T>,
  limit: number,
  staysInSight: (thread: T) => boolean,
): ReadonlyArray<T> => threads.filter((thread, index) => index < limit || staysInSight(thread));
