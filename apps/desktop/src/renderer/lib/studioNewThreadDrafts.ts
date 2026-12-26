import type { StudioProject } from "@zeke/shared";
import { formatAttachmentLimitNotice, mergeAttachments } from "./studioFileActions.ts";
import { draftKeyOf, newChatDraftKey, type StudioStoreState } from "./studioStoreTypes.ts";

/** Starter prompts the composer is filled with; the person edits before sending. */
export const studioStarterPrompts = {
  deck: "Draft a 6-slide deck about ",
  sheet: "Build a spreadsheet that tracks ",
  brief: "Write a one-page brief about ",
} as const;

/** Whether a draft holds nothing the person wrote: empty, or a starter as it was filled in. */
export const isUntouchedStudioDraft = (draft: string) =>
  draft.trim() === "" || Object.values(studioStarterPrompts).some((prompt) => prompt === draft);

/** `text` under the words already `waiting` in a message box, which stay. */
export const withWordsAdded = (waiting: string, text: string) =>
  isUntouchedStudioDraft(waiting) || waiting === text ? text : `${waiting}\n\n${text}`;

/**
 * Unsent new threads of projects that are no longer active: their words and
 * attachments join the new thread in no project, the one place left to find
 * them. Changes nothing while every project with a draft is there.
 */
export const withoutVanishedDrafts = (
  prev: Pick<StudioStoreState, "draftsByChat" | "pendingAttachmentsByChat">,
  projects: ReadonlyArray<StudioProject>,
): Partial<StudioStoreState> => {
  const places = new Set(projects.map(({ projectId }) => draftKeyOf(null, projectId)));
  const isGone = (key: string) => key.startsWith(draftKeyOf(null, "")) && !places.has(key);
  const goneDrafts = Object.keys(prev.draftsByChat).filter(isGone);
  const goneAttachments = Object.keys(prev.pendingAttachmentsByChat).filter(isGone);
  if (goneDrafts.length === 0 && goneAttachments.length === 0) {
    return {};
  }
  const draftsByChat = { ...prev.draftsByChat };
  for (const key of goneDrafts) {
    draftsByChat[newChatDraftKey] = [draftsByChat[newChatDraftKey] ?? "", draftsByChat[key] ?? ""]
      .filter((text) => text.trim().length > 0)
      .join("\n\n");
    delete draftsByChat[key];
  }
  const pendingAttachmentsByChat = { ...prev.pendingAttachmentsByChat };
  const skippedNames: Array<string> = [];
  for (const key of goneAttachments) {
    const joined = mergeAttachments(
      pendingAttachmentsByChat[newChatDraftKey] ?? [],
      pendingAttachmentsByChat[key] ?? [],
    );
    pendingAttachmentsByChat[newChatDraftKey] = joined.merged;
    skippedNames.push(...joined.skippedNames);
    delete pendingAttachmentsByChat[key];
  }
  return {
    draftsByChat,
    pendingAttachmentsByChat,
    ...(skippedNames.length > 0 ? { actionError: formatAttachmentLimitNotice(skippedNames) } : {}),
  };
};
