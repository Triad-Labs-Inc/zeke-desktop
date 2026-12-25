import type { StudioProject } from "@zeke/shared";
import { formatAttachmentLimitNotice, mergeAttachments } from "./studioFileActions.ts";
import { draftKeyOf, newChatDraftKey, type StudioStoreState } from "./studioStoreTypes.ts";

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
