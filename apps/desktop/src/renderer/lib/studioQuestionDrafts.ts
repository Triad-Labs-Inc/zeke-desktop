import type { StudioScope } from "@zeke/shared";

/**
 * Half-filled answers to agents' questions, kept until they are sent. They
 * live in the window's `sessionStorage`: a reload keeps them, closing the
 * window does not, and nothing else ever reads them. Storage that is blocked
 * or full only means an answer is not kept.
 */

const prefix = "zeke.studio.question-draft:";

const keyOf = ({ accountId, workspaceId }: StudioScope, questionId: string): string =>
  prefix + JSON.stringify([accountId, workspaceId, questionId]);

const parsed = (raw: string | null): unknown => {
  try {
    return raw === null ? undefined : JSON.parse(raw);
  } catch {
    return undefined;
  }
};

export const readQuestionDraft = (scope: StudioScope, questionId: string): unknown => {
  try {
    return parsed(window.sessionStorage.getItem(keyOf(scope, questionId)));
  } catch {
    return undefined;
  }
};

export const keepQuestionDraft = (
  scope: StudioScope,
  questionId: string,
  drafts: unknown,
): void => {
  try {
    window.sessionStorage.setItem(keyOf(scope, questionId), JSON.stringify(drafts));
  } catch {
    // It is still in the card, for as long as that shows.
  }
};

const forgetWhere = (
  isForgotten: (accountId: unknown, workspaceId: unknown, questionId: unknown) => boolean,
): void => {
  try {
    for (const key of Object.keys(window.sessionStorage)) {
      const place = key.startsWith(prefix) ? parsed(key.slice(prefix.length)) : undefined;
      if (Array.isArray(place) && isForgotten(place[0], place[1], place[2])) {
        window.sessionStorage.removeItem(key);
      }
    }
  } catch {
    // Nothing was kept either.
  }
};

/** Forgets every answer of a workspace but those to `questionIds`, which are still open. */
export const keepQuestionDraftsTo = (scope: StudioScope, questionIds: ReadonlySet<string>): void =>
  forgetWhere(
    (accountId, workspaceId, questionId) =>
      accountId === scope.accountId &&
      workspaceId === scope.workspaceId &&
      !(typeof questionId === "string" && questionIds.has(questionId)),
  );

export const forgetQuestionDraft = (scope: StudioScope, questionId: string): void => {
  try {
    window.sessionStorage.removeItem(keyOf(scope, questionId));
  } catch {
    // Nothing was kept either.
  }
};

/** Forgets what was filled in with any account but `accountIds`, those still signed in here. */
export const keepQuestionDraftsOf = (accountIds: Iterable<string>): void => {
  const kept = new Set<unknown>(accountIds);
  forgetWhere((accountId) => !kept.has(accountId));
};
