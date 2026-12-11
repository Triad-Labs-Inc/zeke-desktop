import { useMemo, useState } from "react";
import { type ConversationDocs, conversationDocsOf, docsTabPlaceOf } from "./conversationDocs.ts";
import type { ChannelEntry } from "./useChannels.ts";
import type { WorkspaceDocs } from "./useDocs.ts";
import type { AccountWorkspace } from "./workspaces.ts";

export type ConversationTab = "messages" | "docs";

export interface ConversationDocsTab {
  /** What the Docs tab lists, or `null` when the place on screen has no Docs tab. */
  readonly docs: ConversationDocs | null;
  /** The tab on screen: Messages unless the person picked Docs here and it still shows. */
  readonly tab: ConversationTab;
  readonly select: (tab: ConversationTab) => void;
}

/**
 * The Messages and Docs tabs of the channel or conversation on screen. The
 * pick is kept for one place only: another channel starts on Messages, and
 * a place whose last shared doc goes back to Messages with its tab.
 * `MainArea` keeps it, so a page that shows Docs is not marked read and
 * offers no find.
 */
export function useConversationDocsTab(
  entry: AccountWorkspace | undefined,
  channel: ChannelEntry | undefined,
  workspaceDocs: WorkspaceDocs | undefined,
): ConversationDocsTab {
  const key =
    entry === undefined || channel === undefined
      ? null
      : `${entry.accountId} ${entry.workspace.id} ${channel.id}`;
  const [picked, setPicked] = useState<{
    readonly key: string | null;
    readonly tab: ConversationTab;
  }>({ key, tab: "messages" });
  // Another place: Messages again, React's way to follow a value without an effect.
  if (picked.key !== key) {
    setPicked({ key, tab: "messages" });
  }
  const viewerId = entry?.accountId;
  const docs = useMemo(
    () =>
      channel === undefined || viewerId === undefined
        ? null
        : conversationDocsOf(
            docsTabPlaceOf(channel, viewerId),
            workspaceDocs?.docs ?? [],
            viewerId,
          ),
    [channel, viewerId, workspaceDocs?.docs],
  );
  // Its last shared doc went: the tab went with it, so a doc shared again later
  // does not pull the person away from the messages.
  if (docs === null && picked.key === key && picked.tab === "docs") {
    setPicked({ key, tab: "messages" });
  }
  return {
    docs,
    tab: docs !== null && picked.key === key && picked.tab === "docs" ? "docs" : "messages",
    select: (tab) => setPicked({ key, tab }),
  };
}
