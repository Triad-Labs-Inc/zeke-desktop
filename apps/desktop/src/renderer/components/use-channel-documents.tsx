import { FileTextIcon } from "lucide-react";
import { useState } from "react";
import { channelsOf, selectedChannelOf, type ChannelsController } from "../lib/useChannels.ts";
import { messagesOf, type MessagesController } from "../lib/useMessages.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { allWorkspaces, findSelectedEntry } from "../lib/workspaces.ts";
import { isConversation } from "../lib/conversations.ts";
import { ChannelDocuments, type DocumentDraft } from "./channel-documents.tsx";
import { Button } from "./ui/button.tsx";

export type Editing = {
  draft: DocumentDraft;
  pending: boolean;
  conflict: boolean;
  problem: string;
};

// Keep unsaved edits and pending writes across panel remounts. A late response
// can finish only the exact save still held for that account and channel.
export function useChannelDocuments(
  workspaces: WorkspacesController["view"],
  channels: ChannelsController,
  messages: MessagesController,
) {
  const [open, setOpen] = useState<{ key: string; expanded: boolean }>();
  const [edits, setEdits] = useState(new Map<string, Editing>());
  const entry = findSelectedEntry(workspaces);
  const shown = entry && channelsOf(channels, entry);
  const channel = selectedChannelOf(shown);
  if (edits.size > 0) {
    const prefixes = allWorkspaces(workspaces).map(
      (item) => item.accountId + " " + item.workspace.id + " ",
    );
    const current = shown && shown.accountId + " " + shown.workspaceId + " ";
    const removed = [...edits.keys()].filter(
      (key) =>
        !prefixes.some((prefix) => key.startsWith(prefix)) ||
        (current &&
          key.startsWith(current) &&
          shown?.status === "loaded" &&
          !shown.channels.some((item) => item.isInChannel && current + item.id === key)),
    );
    if (removed.length > 0) {
      const kept = new Map(edits);
      for (const key of removed) kept.delete(key);
      setEdits(kept);
    }
  }
  const close = () => setOpen(undefined);
  if (
    !entry ||
    !channel?.isInChannel ||
    isConversation(channel) ||
    messagesOf(messages, entry, channel)?.thread
  )
    return { button: null, panel: null, expanded: false, close };
  const key = entry.accountId + " " + entry.workspace.id + " " + channel.id;
  const visible = open?.key === key;
  const expanded = visible && open.expanded;
  function change(next: Editing | undefined, expected?: Editing) {
    setEdits((previous) => {
      if (expected && previous.get(key) !== expected) return previous;
      const updated = new Map(previous);
      if (next) updated.set(key, next);
      else updated.delete(key);
      return updated;
    });
  }
  const button = (
    <Button
      size="md"
      variant={visible ? "secondary" : "ghost"}
      aria-expanded={visible}
      onClick={() => setOpen(visible ? undefined : { key, expanded: false })}
    >
      <FileTextIcon />
      Docs
    </Button>
  );
  const panel = visible ? (
    <ChannelDocuments
      key={key}
      editing={edits.get(key)}
      change={change}
      expanded={expanded}
      toggleExpanded={() => setOpen({ key, expanded: !expanded })}
      accountId={entry.accountId}
      workspaceId={entry.workspace.id}
      channelId={channel.id}
      channelName={channel.name}
      close={close}
      openLink={messages.openLink}
    />
  ) : null;
  return { button, panel, expanded, close };
}
