import type { UnavailableUnsentView } from "@zeke/shared";
import { useId, useState } from "react";
import { messagesCount } from "../lib/sendQueueLine.ts";
import type { MessagesController } from "../lib/useMessages.ts";
import { MessageText } from "./message-text.tsx";
import { Button } from "./ui/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "./ui/dialog.tsx";

/** The messages of one channel, under its workspace's and its own name. */
interface Group {
  readonly key: string;
  readonly accountId: string;
  readonly title: string;
  readonly rows: Array<UnavailableUnsentView>;
}

/** `rows` by account, workspace and channel, in the order of each group's first message. */
function groupsOf(rows: ReadonlyArray<UnavailableUnsentView>): ReadonlyArray<Group> {
  const groups = new Map<string, Group>();
  for (const row of rows) {
    const key = `${row.accountId} ${row.workspaceId} ${row.channelId}`;
    const known = groups.get(key);
    if (known !== undefined) {
      known.rows.push(row);
      continue;
    }
    const workspace = row.workspaceName === "" ? "A workspace" : row.workspaceName;
    const channel = row.channelName === "" ? "a channel" : `#${row.channelName}`;
    groups.set(key, {
      key,
      accountId: row.accountId,
      title: `${workspace}, ${channel}`,
      rows: [row],
    });
  }
  return [...groups.values()];
}

/**
 * A button that opens "Messages not sent": the person's messages that
 * Zeke could not send because their channel or workspace is gone for
 * them (`unavailableUnsent` in the messages view), so they show in no
 * channel any more. Grouped by workspace and channel, each with Delete,
 * and Delete all, which asks once more. Their text can be selected and
 * copied by hand (the window never touches the clipboard). Try again
 * stays in the channel, should the person get it back. With `accountId`,
 * only that account's; renders nothing when there are none.
 */
export function MessagesNotSentButton({
  messages,
  accountId,
  label,
}: {
  messages: MessagesController;
  accountId?: string;
  /** The button's text, such as "See messages not sent". */
  label: string;
}) {
  const rows = (messages.view?.unavailableUnsent ?? []).filter(
    (row) => accountId === undefined || row.accountId === accountId,
  );
  const [confirming, setConfirming] = useState(false);
  if (rows.length === 0) {
    return null;
  }
  const groups = groupsOf(rows);

  const deleteRows = async (toDelete: ReadonlyArray<UnavailableUnsentView>) => {
    // One call per account: the main process checks each message is that
    // account's, and not sent because its channel is gone.
    for (const owner of new Set(toDelete.map((row) => row.accountId))) {
      await messages.act(() =>
        window.zeke.deleteUnavailableUnsent(
          owner,
          toDelete.filter((row) => row.accountId === owner).map((row) => row.clientMessageId),
        ),
      );
    }
  };

  return (
    <Dialog onOpenChange={() => setConfirming(false)}>
      <DialogTrigger render={<Button variant="link" className="h-auto px-0 py-0" />}>
        {label}
      </DialogTrigger>
      <DialogContent className="max-h-[80vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Messages not sent</DialogTitle>
          <DialogDescription>
            Zeke could not send these because you are no longer in their channel or workspace. They
            are only on this computer. Copy what you want to keep, then delete them.
          </DialogDescription>
        </DialogHeader>
        {groups.map((group) => (
          <NotSentGroup
            key={group.key}
            group={group}
            onOpenLink={messages.openLink}
            onDelete={(row) => deleteRows([row])}
          />
        ))}
        <DialogFooter>
          {confirming ? (
            <>
              <Button variant="outline" onClick={() => setConfirming(false)}>
                Cancel
              </Button>
              <Button pendingAnnouncement="Deleting" onClick={() => deleteRows(rows)}>
                Delete {messagesCount(rows.length)} for good
              </Button>
            </>
          ) : (
            <Button variant="outline" onClick={() => setConfirming(true)}>
              Delete all
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function NotSentGroup({
  group,
  onOpenLink,
  onDelete,
}: {
  group: Group;
  onOpenLink: (url: string) => void;
  onDelete: (row: UnavailableUnsentView) => Promise<void>;
}) {
  const titleId = useId();
  return (
    <section aria-labelledby={titleId} className="flex flex-col gap-2">
      <h3 id={titleId} className="font-semibold">
        {group.title}
      </h3>
      <ul className="flex flex-col divide-y">
        {group.rows.map((row) => (
          <NotSentRow
            key={row.clientMessageId}
            row={row}
            onOpenLink={onOpenLink}
            onDelete={onDelete}
          />
        ))}
      </ul>
    </section>
  );
}

function NotSentRow({
  row,
  onOpenLink,
  onDelete,
}: {
  row: UnavailableUnsentView;
  onOpenLink: (url: string) => void;
  onDelete: (row: UnavailableUnsentView) => Promise<void>;
}) {
  const textId = useId();
  return (
    <li className="flex items-start gap-3 py-2">
      <div id={textId} className="min-w-0 flex-1 select-text">
        <MessageText text={row.text} onOpenLink={onOpenLink} />
      </div>
      <Button
        variant="ghost"
        className="px-2 py-0.5"
        aria-describedby={textId}
        pendingAnnouncement="Deleting"
        onClick={() => onDelete(row)}
      >
        Delete
      </Button>
    </li>
  );
}
