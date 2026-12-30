import type { WorkspaceSnapshot } from "./workspaceController.ts";

/**
 * What each screen of the workspace shell shows of the workspace, for
 * `useWorkspacePart`: the screen is drawn again only when one of these
 * changes. The tabs stay mounted under an open chat, so whatever a screen
 * does not show (typing, above all) stays out of its part. A part names the
 * snapshot's own values: one made here would be new on every notice.
 */

/** What the rows of Home and the DMs tab are made of. */
const rowsPart = ({
  accountId,
  status,
  conversations,
  hiddenConversations,
  readState,
  notify,
  live,
}: WorkspaceSnapshot) => ({
  accountId,
  status,
  conversations,
  hiddenConversations,
  readState,
  notify,
  presence: live.presence,
  presenceKnown: live.presenceKnown,
});

export const homePart = (snapshot: WorkspaceSnapshot) => ({
  ...rowsPart(snapshot),
  workspaceId: snapshot.workspaceId,
  channels: snapshot.channels,
  liveStatus: snapshot.live.status,
  problem: snapshot.problem,
});

export const dmsPart = rowsPart;

/** What the tab bar's badges count. */
export const tabsPart = ({
  channels,
  conversations,
  hiddenConversations,
  readState,
  notify,
}: WorkspaceSnapshot) => ({ channels, conversations, hiddenConversations, readState, notify });

export const inboxPart = ({ accountId, members, live }: WorkspaceSnapshot) => ({
  accountId,
  members,
  liveStatus: live.status,
});

/** The people, and which of them is the person: Threads, and who may be added to a Space. */
export const peoplePart = ({ accountId, members }: WorkspaceSnapshot) => ({ accountId, members });

/** Who the person is, for what they may do with a doc. */
export const viewerPart = ({ accountId }: WorkspaceSnapshot) => ({ accountId });

/** Whether the phone is connected, for the dot on the person's own avatar. */
export const liveStatusPart = ({ live }: WorkspaceSnapshot) => ({ liveStatus: live.status });
