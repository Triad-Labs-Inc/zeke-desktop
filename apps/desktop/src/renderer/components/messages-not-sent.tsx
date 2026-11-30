import type { GoneUnsentView } from "@zeke/shared";
import { placeOfRememberedName } from "@zeke/shared/conversationTitles";
import { goneDeleteBatch, messagesCount } from "@zeke/shared/unsentMessages";
import { useId, useState } from "react";
import { threadExcerpt, withExcerpt } from "../lib/threads.ts";
import type { MessagesController } from "../lib/useMessages.ts";
import { FileTileList } from "./composer-files.tsx";
import { MessageText } from "./message-text.tsx";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "./ui/alert-dialog.tsx";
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
  readonly rows: Array<GoneUnsentView>;
}

/** `rows` by account, workspace and channel, in the order of each group's first message. */
function groupsOf(rows: ReadonlyArray<GoneUnsentView>): ReadonlyArray<Group> {
  const groups = new Map<string, Group>();
  for (const row of rows) {
    const key = `${row.accountId} ${row.workspaceId} ${row.channelId}`;
    const known = groups.get(key);
    if (known !== undefined) {
      known.rows.push(row);
      continue;
    }
    const workspace = row.workspaceName === "" ? "A workspace" : row.workspaceName;
    const channel = placeOfRememberedName(row.channelName) ?? "a channel";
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
 * The calls that delete `rows`: one per account (the main process checks
 * each message is that account's, and gone), in batches of at most
 * `goneDeleteBatch`, the most one call may name.
 */
export function deleteBatchesOf(
  rows: ReadonlyArray<GoneUnsentView>,
): ReadonlyArray<{ readonly accountId: string; readonly clientMessageIds: Array<string> }> {
  const batches: Array<{ readonly accountId: string; readonly clientMessageIds: Array<string> }> =
    [];
  for (const accountId of new Set(rows.map((row) => row.accountId))) {
    const ids = rows.filter((row) => row.accountId === accountId).map((row) => row.clientMessageId);
    for (let start = 0; start < ids.length; start += goneDeleteBatch) {
      batches.push({ accountId, clientMessageIds: ids.slice(start, start + goneDeleteBatch) });
    }
  }
  return batches;
}

/**
 * A button that opens "Messages not sent": the person's messages that
 * show in no channel (`goneUnsent` in the messages view): those Zeke could
 * not send because their channel or workspace is gone for them, and those
 * refused in a conversation they hid, which say why and offer Try again.
 * A reply says so, with the start of the message it answered.
 * Grouped by workspace and channel, each with Delete, and Delete all,
 * which asks once more in an alert dialog, like every other destructive
 * confirmation. Their text can be selected and copied by hand (the window
 * never touches the clipboard). A message comes back to its channel, with
 * Try again, if the person gets the channel back. With `accountId`, only
 * that account's; renders nothing when there are none.
 *
 * The dialog is controlled, so it stays on the page while open even once
 * the last message is deleted, and closes then by itself, handing the
 * focus to the nearest element that stays on the page.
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
  const rows = (messages.view?.goneUnsent ?? []).filter(
    (row) => accountId === undefined || row.accountId === accountId,
  );
  const [open, setOpen] = useState(false);
  const empty = rows.length === 0;
  if (open && empty) {
    // The last message was deleted (here or elsewhere): nothing to show.
    setOpen(false);
  }
  if (empty && !open) {
    return null;
  }
  const groups = groupsOf(rows);

  const deleteRows = async (toDelete: ReadonlyArray<GoneUnsentView>) => {
    for (const batch of deleteBatchesOf(toDelete)) {
      await messages.act(() =>
        window.zeke.deleteGoneUnsent(batch.accountId, batch.clientMessageIds),
      );
    }
  };

  const tryAgain = async (row: GoneUnsentView) => {
    await messages.act(() =>
      window.zeke.retryUnsentMessage(
        row.accountId,
        row.workspaceId,
        row.channelId,
        row.clientMessageId,
      ),
    );
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      {/*
       * Gone before the dialog closes when nothing is left, so the dialog
       * hands the focus to the nearest element that stays, rather than to
       * a button about to leave the page.
       */}
      {empty ? null : (
        <DialogTrigger render={<Button variant="link" className="h-auto px-0 py-0" />}>
          {label}
        </DialogTrigger>
      )}
      <DialogContent className="max-h-[80vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Messages not sent</DialogTitle>
          <DialogDescription>
            Zeke could not send these, most often because you are no longer in their channel or
            workspace. They are only on this computer. Copy what you want to keep, then delete them.
          </DialogDescription>
        </DialogHeader>
        {groups.map((group) => (
          <NotSentGroup
            key={group.key}
            group={group}
            onOpenLink={messages.openLink}
            onDelete={(row) => deleteRows([row])}
            onTryAgain={tryAgain}
          />
        ))}
        {empty ? null : (
          <DialogFooter>
            <AlertDialog>
              <AlertDialogTrigger render={<Button variant="outline" />}>
                Delete all
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Delete all messages not sent?</AlertDialogTitle>
                  <AlertDialogDescription>
                    They are only on this computer. Zeke cannot bring them back.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>Cancel</AlertDialogCancel>
                  <AlertDialogAction action={() => deleteRows(rows)}>
                    Delete {messagesCount(rows.length)} for good
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}

function NotSentGroup({
  group,
  onOpenLink,
  onDelete,
  onTryAgain,
}: {
  group: Group;
  onOpenLink: (url: string) => void;
  onDelete: (row: GoneUnsentView) => Promise<void>;
  onTryAgain: (row: GoneUnsentView) => Promise<void>;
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
            onTryAgain={onTryAgain}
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
  onTryAgain,
}: {
  row: GoneUnsentView;
  onOpenLink: (url: string) => void;
  onDelete: (row: GoneUnsentView) => Promise<void>;
  onTryAgain: (row: GoneUnsentView) => Promise<void>;
}) {
  const textId = useId();
  return (
    <li className="flex items-start gap-3 py-2">
      <div className="min-w-0 flex-1">
        {row.reply === null ? null : (
          <p className="text-xs/[18px] text-muted-foreground wrap-anywhere">
            {withExcerpt("A reply in a thread", threadExcerpt(row.reply))}
          </p>
        )}
        <div id={textId} className="select-text">
          {row.text === "" ? null : <MessageText text={row.text} onOpenLink={onOpenLink} />}
          <FileTileList files={row.files ?? []} />
        </div>
        {row.problem === null ? null : (
          <p className="text-xs/[18px] text-muted-foreground">{row.problem}</p>
        )}
      </div>
      {row.canTryAgain ? (
        <Button
          variant="outline"
          className="px-2 py-0.5"
          aria-describedby={textId}
          pendingAnnouncement="Sending"
          onClick={() => onTryAgain(row)}
        >
          Try again
        </Button>
      ) : null}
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
