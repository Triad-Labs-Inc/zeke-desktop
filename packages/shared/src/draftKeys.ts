/**
 * The key of a message box's draft, in a file that imports nothing, so the
 * desktop main process (its attachments) and the window (its typed text,
 * its attachments' bookkeeping) key one box with one string. A box is a
 * channel's own, or with `parentMessageId` the box of that thread's panel,
 * so the two never share a draft.
 */

/** The four values that name a message box. */
export interface DraftPlaceFields {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly channelId: string;
  readonly parentMessageId: string | null;
}

/** A box's draft key: account, workspace and channel, and the thread's parent for a reply box. */
export const draftKeyOf = (place: DraftPlaceFields): string => {
  const channelKey = `${place.accountId} ${place.workspaceId} ${place.channelId}`;
  return place.parentMessageId === null ? channelKey : `${channelKey} ${place.parentMessageId}`;
};
