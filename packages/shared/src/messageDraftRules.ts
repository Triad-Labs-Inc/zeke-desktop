/**
 * The limits and refusals of the drafts kept on the server, without Effect,
 * so the desktop window and the mobile app read them too. The Schemas, and
 * how an app saves, sends and forgets a draft, are in `MessageDrafts.ts`.
 */

/** The most drafts one person keeps in one workspace, those in places they may not write now too. */
export const maxMessageDrafts = 100;

/** The refusal of a new draft past {@link maxMessageDrafts}. */
export const messageDraftLimitRefusal = `You have ${maxMessageDrafts} drafts in this workspace, the most Zeke keeps. Send or delete one first.`;

/** The refusal of a draft where the person may not write now. */
export const messageDraftPlaceRefusal =
  "You can't write here now, so this draft was not saved to your account.";

/** Whether a draft's text holds nothing to keep: saving it deletes the draft. */
export const isEmptyDraftText = (text: string) => text.trim() === "";
