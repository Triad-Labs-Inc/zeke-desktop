import { useMemo, useSyncExternalStore } from "react";
import type { KeptDraft } from "../../draftsIpc.ts";
import { type ChannelEntry, knownChannelOf, type WorkspaceChannels } from "./useChannels.ts";
import type { WindowDrafts } from "./windowDrafts.ts";
import type { AccountWorkspace } from "./workspaces.ts";

/** A draft of the workspace on screen, with the channel or conversation it is in. */
export interface ListedDraft extends KeptDraft {
  readonly channel: ChannelEntry;
}

/** What the list needs of a draft's words: no row shows more. */
const shownLength = 300;

/** A draft's words on one line. */
export const draftLine = (text: string) =>
  text
    .slice(0, shownLength * 4)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, shownLength);

/**
 * The drafts of `entry` in places the person can write in now, newest
 * first: one in a channel they left shows again if they come back.
 */
export const draftsIn = (
  kept: ReadonlyArray<KeptDraft>,
  entry: AccountWorkspace,
  shown: WorkspaceChannels | undefined,
): ReadonlyArray<ListedDraft> =>
  kept.flatMap((draft) => {
    const { accountId, workspaceId, channelId } = draft.box;
    if (accountId !== entry.accountId || workspaceId !== entry.workspace.id) {
      return [];
    }
    const channel = knownChannelOf(shown, channelId);
    return channel?.isInChannel === true ? [{ ...draft, channel }] : [];
  });

/** Follows {@link draftsIn}: it changes once the typing pauses, never at a key. */
export function useDrafts(
  drafts: WindowDrafts,
  entry: AccountWorkspace,
  shown: WorkspaceChannels | undefined,
): ReadonlyArray<ListedDraft> {
  const kept = useSyncExternalStore(drafts.subscribe, drafts.kept);
  return useMemo(() => draftsIn(kept, entry, shown), [kept, entry, shown]);
}
