/**
 * Pure, Effect-free contracts for a coding thread's minimum GitHub loop:
 * commit, push, open a pull request, read its checks and review comments,
 * and merge it after an explicit confirmation. Main runs the person's own
 * `git` and `gh`; nothing here carries a credential.
 */

export type StudioPrCheckStatus = "passed" | "pending" | "failed" | "skipped";

export interface StudioPrCheck {
  readonly name: string;
  readonly status: StudioPrCheckStatus;
  readonly url: string | null;
}

export interface StudioPrComment {
  readonly id: string;
  readonly author: string;
  /** The file an inline review comment is on; `null` for a conversation comment. */
  readonly path: string | null;
  readonly line: number | null;
  readonly body: string;
  readonly url: string | null;
  readonly createdAt: string;
}

export type StudioPrState = "open" | "merged" | "closed";

export interface StudioChatPullRequest {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly state: StudioPrState;
  readonly isDraft: boolean;
  readonly headSha: string | null;
  /** The PR's actual target branch on GitHub (e.g. a parent feature branch for stacked PRs). */
  readonly baseBranch?: string | null;
  /** GitHub's word for it: `MERGEABLE`, `CONFLICTING`, or `UNKNOWN`. */
  readonly mergeable: string | null;
  readonly checks: ReadonlyArray<StudioPrCheck>;
  readonly comments: ReadonlyArray<StudioPrComment>;
}

export type StudioPrUnavailableReason =
  "no_git" | "no_gh" | "not_authenticated" | "no_remote" | "on_default_branch";

export interface StudioChatPrStatus {
  /** Whether pull requests can be opened and tracked here. Commit and push work either way. */
  readonly available: boolean;
  readonly unavailableReason: StudioPrUnavailableReason | null;
  readonly branch: string | null;
  readonly baseBranch: string | null;
  readonly hasUncommittedChanges: boolean;
  readonly aheadCount: number;
  readonly behindCount: number;
  /** Whether the branch has been pushed and tracks a remote branch. */
  readonly hasUpstream: boolean;
  readonly pr: StudioChatPullRequest | null;
}

export const studioPrMergeMethods = ["squash", "merge", "rebase"] as const;
export type StudioPrMergeMethod = (typeof studioPrMergeMethods)[number];

/** Longest commit message, PR title, and PR body Studio passes on. */
export const studioCommitMessageMaxLength = 10_000;
export const studioPrTitleMaxLength = 256;
export const studioPrBodyMaxLength = 60_000;

export const studioStaleMergeMessage =
  "New commits were pushed to this PR since you checked. Refresh and confirm again.";

export const studioGhSetupHint =
  "Install and sign in to GitHub CLI (gh auth login) to open and track PRs here.";

const unavailableTexts: Readonly<Record<StudioPrUnavailableReason, string>> = {
  no_git: "This thread doesn't work in a Git checkout.",
  no_gh: studioGhSetupHint,
  not_authenticated: studioGhSetupHint,
  no_remote: "This repository has no remote to push to yet.",
  on_default_branch: "This thread works on the main branch. Start a worktree thread to open a PR.",
};

/** A calm line for why pull requests are not available here, or `null` when they are. */
export const studioPrUnavailableText = (reason: StudioPrUnavailableReason | null): string | null =>
  reason === null ? null : unavailableTexts[reason];

const maxFeedbackComments = 12;
const maxFeedbackCommentChars = 600;

/** Every line marked as quoted: `studioPersonsWords.ts` takes the rest of a message as the person's own. */
const quoteLines = (text: string): string =>
  text
    // A message box turns each of these into a line of its own.
    .replace(/\r\n?|[\v\f\u0085\u2028\u2029]/gu, "\n")
    .split("\n")
    .map((line) => `  > ${line}`)
    .join("\n");

const quoteBody = (body: string): string => {
  const trimmed = body.trim().replace(/\s+\n/gu, "\n");
  const short =
    trimmed.length > maxFeedbackCommentChars
      ? `${trimmed.slice(0, maxFeedbackCommentChars).trimEnd()}…`
      : trimmed;
  return quoteLines(short);
};

/**
 * The follow-up message Address feedback puts in the thread's message box:
 * the failing checks and the review comments, for the agent in this
 * worktree to fix. `null` when there is nothing to address.
 */
export const buildStudioAddressFeedbackPrompt = (pr: StudioChatPullRequest): string | null => {
  const failing = pr.checks.filter((check) => check.status === "failed");
  const comments = pr.comments.filter((comment) => comment.body.trim().length > 0);
  if (failing.length === 0 && comments.length === 0) {
    return null;
  }
  const parts: Array<string> = [`Please address the feedback on PR #${pr.number}.`];
  if (failing.length > 0) {
    parts.push(
      ["Failing checks:", ...failing.map((check) => quoteLines(check.name))].join("\n") +
        "\nFind out why each one fails and fix it.",
    );
  }
  if (comments.length > 0) {
    const shown = comments.slice(-maxFeedbackComments);
    parts.push(
      [
        "Review comments:",
        ...shown.map((comment) => {
          const where =
            comment.path !== null
              ? ` on ${comment.path}${comment.line !== null ? `:${comment.line}` : ""}`
              : "";
          return `${quoteLines(`${comment.author}${where}:`)}\n${quoteBody(comment.body)}\n`;
        }),
      ]
        .join("\n")
        .trimEnd(),
    );
  }
  parts.push("Fix what still applies, then summarize what you changed.");
  return parts.join("\n\n");
};
