import { channelNameFromSlack, spacedChannelName } from "@zeke/shared/channelNames";
import { type FormEvent, useId, useState } from "react";
import { ordinaryChannels } from "../lib/conversations.ts";
import { peopleCount, type WorkspaceChannels } from "../lib/useChannels.ts";
import type { SlackController, SlackWorkspace } from "../lib/useSlack.ts";
import type { SlackChannelRow } from "./slack-channel-rows.tsx";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "./ui/alert-dialog.tsx";
import { Button } from "./ui/button.tsx";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog.tsx";
import { RadioGroup, RadioGroupItem } from "./ui/radio-group.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.tsx";

/** The value of "A new channel" in the link dialog; never a channel id. */
const newChannel = "new";

/**
 * The link dialog: a new channel named after the Slack one, or a channel
 * that exists. A private Slack channel offers only the person's private
 * channels; a channel already linked is never offered. When none can take
 * the link, "A channel that already exists" is greyed with the reason. For
 * an existing channel it says how many people will read what is copied.
 * It closes at once on Link channel; the row shows the link being saved,
 * and the focus goes back to its switch (`finalFocus`).
 */
export function LinkDialog({
  row,
  view,
  slack,
  zekeChannels,
  finalFocus,
  onClose,
}: {
  row: SlackChannelRow | undefined;
  view: SlackWorkspace;
  slack: SlackController;
  zekeChannels: WorkspaceChannels | undefined;
  finalFocus: () => HTMLElement | null;
  onClose: () => void;
}) {
  return (
    <Dialog
      open={row !== undefined}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="sm:max-w-[460px]" finalFocus={finalFocus}>
        {row === undefined ? null : (
          // Keyed by the row, so each opening starts from "A new channel".
          <LinkForm
            key={row.id}
            row={row}
            view={view}
            slack={slack}
            zekeChannels={zekeChannels}
            onClose={onClose}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function LinkForm({
  row,
  view,
  slack,
  zekeChannels,
  onClose,
}: {
  row: SlackChannelRow;
  view: SlackWorkspace;
  slack: SlackController;
  zekeChannels: WorkspaceChannels | undefined;
  onClose: () => void;
}) {
  const choiceLabelId = useId();
  const noneReasonId = useId();
  const [choice, setChoice] = useState<string>(newChannel);
  const [existingId, setExistingId] = useState<string | null>(null);
  const candidates = ordinaryChannels(zekeChannels?.channels ?? []).filter(
    (channel) =>
      channel.isInChannel &&
      (channel.slack ?? null) === null &&
      (!row.isPrivate || channel.visibility === "private"),
  );
  const noCandidates = candidates.length === 0;
  const existing = candidates.find((channel) => channel.id === existingId);
  const ready = choice === newChannel || existing !== undefined;

  const save = (event: FormEvent) => {
    event.preventDefault();
    if (!ready) return;
    const target =
      choice === newChannel || existing === undefined
        ? ({ kind: "new" } as const)
        : ({ kind: "existing", channelId: existing.id } as const);
    onClose();
    void slack.act(() =>
      window.zeke.linkSlackChannel(view.accountId, view.workspaceId, row.id, target),
    );
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>Link {spacedChannelName(row.name)}</DialogTitle>
        <DialogDescription id={choiceLabelId}>Where should it appear in Zeke?</DialogDescription>
      </DialogHeader>
      <form onSubmit={save} className="flex flex-col gap-[18px]">
        <RadioGroup
          aria-labelledby={choiceLabelId}
          value={choice}
          onValueChange={(value) => setChoice(value ?? newChannel)}
          className="gap-3"
        >
          <label className="flex items-center gap-2.5 text-sm/5">
            <RadioGroupItem value={newChannel} />
            <span>
              A new channel, {spacedChannelName(channelNameFromSlack(row.name))}
              {row.isPrivate ? <span className="sr-only">, private</span> : null}
            </span>
          </label>
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-2.5">
              <label
                className={
                  noCandidates
                    ? "flex shrink-0 items-center gap-2.5 text-sm/5 text-muted-foreground"
                    : "flex shrink-0 items-center gap-2.5 text-sm/5"
                }
              >
                <RadioGroupItem
                  value="existing"
                  disabled={noCandidates}
                  aria-describedby={noCandidates ? noneReasonId : undefined}
                />
                <span>A channel that already exists</span>
              </label>
              <Select
                value={existingId}
                onValueChange={(value) => {
                  setExistingId(value);
                  if (value !== null) setChoice("existing");
                }}
                placeholder="Choose a channel"
                disabled={noCandidates}
              >
                <SelectTrigger aria-label="Channel to link" size="sm" className="min-w-0 flex-1">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {candidates.map((channel) => (
                    <SelectItem key={channel.id} value={channel.id}>
                      {spacedChannelName(channel.name)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {noCandidates ? (
              <p id={noneReasonId} className="pl-[26px] text-xs/4 text-muted-foreground">
                {row.isPrivate
                  ? "You are in no private channel that is not linked already."
                  : "You are in no channel that is not linked already."}
              </p>
            ) : null}
          </div>
        </RadioGroup>
        {row.isPrivate ? (
          <p className="text-[13px]/[19px] text-muted-foreground">
            A private Slack channel can only be linked to a private channel.
          </p>
        ) : null}
        {choice === "existing" && existing !== undefined ? (
          <p role="status" className="text-[13px]/[19px]">
            Everyone in {spacedChannelName(existing.name)} can read what is copied:{" "}
            {peopleCount(existing.memberCount)}.
          </p>
        ) : null}
        <p className="border-t pt-3.5 text-[13px]/[19px] text-muted-foreground">
          New messages go both ways straight away. The last 180 days are copied in the background.
        </p>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" type="button" />}>Cancel</DialogClose>
          <Button type="submit" disabled={!ready}>
            Link channel
          </Button>
        </DialogFooter>
      </form>
    </>
  );
}

/**
 * "Stop syncing # name?": turns the row's link off once confirmed; the
 * focus goes back to its switch (`finalFocus`), which stays focusable
 * while the unlink saves.
 */
export function StopSyncingDialog({
  row,
  view,
  slack,
  finalFocus,
  onClose,
}: {
  row: SlackChannelRow | undefined;
  view: SlackWorkspace;
  slack: SlackController;
  finalFocus: () => HTMLElement | null;
  onClose: () => void;
}) {
  return (
    <AlertDialog
      open={row !== undefined}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <AlertDialogContent finalFocus={finalFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>Stop syncing {spacedChannelName(row?.name ?? "")}?</AlertDialogTitle>
          <AlertDialogDescription>
            Messages already in Zeke stay. New messages stop going either way. The channel stays in
            Zeke as a normal channel.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            action={() => {
              const link = row?.link ?? null;
              if (row === undefined || link === null) {
                return Promise.resolve(true);
              }
              return slack.act(() =>
                window.zeke.unlinkSlackChannel(view.accountId, view.workspaceId, row.id, link.id),
              );
            }}
          >
            Stop syncing
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
