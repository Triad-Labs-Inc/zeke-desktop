import { channelNameFromSlack, spacedChannelName } from "@zeke/shared/channelNames";
import type { SlackLinkChoicesView } from "@zeke/shared";
import { type FormEvent, useEffect, useEffectEvent, useId, useState } from "react";
import { useAnnouncedLine } from "../lib/useAnnouncedLine.ts";
import { peopleCount } from "../lib/useChannels.ts";
import type { SlackController, SlackWorkspace } from "../lib/useSlack.ts";
import { type SlackChannelRow, slackBotStateLine } from "./slack-channel-rows.tsx";
import { slackBotReady } from "./slack-connect-bar.tsx";
import { FailureLine } from "./slack-failure-line.tsx";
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

/** What the dialog says when the main process could not be asked at all. */
const slackNotDone = "Zeke could not do that. Try again.";

/** The value of "A new channel" in the link dialog; never a channel id. */
const newChannel = "new";

/**
 * The link dialog: a new channel named after the Slack one, or a channel
 * that exists. Which channels exist for it is the server's answer, read
 * when the dialog opens (`slackLinkChoices`), never the sidebar's own
 * list: only named channels the person is in, in no link, private ones
 * for a private Slack channel. When none can take the link, "A channel
 * that already exists" is greyed with the reason. For an existing channel
 * it says who will read what is copied: everyone in the workspace for a
 * public one, the channel's people for a private one. It closes at once
 * on Link channel; the row shows the link being saved, and the focus goes
 * back to its switch (`finalFocus`).
 *
 * `row` is the row the dialog opened for; `current` is that row as the tab
 * holds it now. It follows `current`: a row made private meanwhile starts
 * the form again with its choices; a row gone, or linked by someone else,
 * closes the dialog through `onGone`.
 */
export function LinkDialog({
  row,
  current,
  view,
  slack,
  finalFocus,
  onClose,
  onGone,
}: {
  row: SlackChannelRow | undefined;
  current: SlackChannelRow | undefined;
  view: SlackWorkspace;
  slack: SlackController;
  finalFocus: () => HTMLElement | null;
  onClose: () => void;
  /** The row went, or someone else linked it (`linked`), while the dialog was open. */
  onGone: (name: string, linked: boolean) => void;
}) {
  const goneNow = useEffectEvent(onGone);
  useEffect(() => {
    if (row === undefined) return;
    if (current === undefined) goneNow(row.name, false);
    else if (current.link !== null) goneNow(row.name, true);
  }, [row, current]);
  const shown = current ?? row;
  return (
    <Dialog
      open={row !== undefined}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="sm:max-w-[460px]" finalFocus={finalFocus}>
        {shown === undefined ? null : (
          // Keyed by the row and whether it is private, so each opening, and
          // a row made private meanwhile, starts from "A new channel".
          <LinkForm
            key={`${shown.id}/${String(shown.isPrivate)}`}
            row={shown}
            view={view}
            slack={slack}
            onClose={onClose}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

/** The link dialog's choices: being read, read, or failed with why. */
type Choices = { readonly kind: "loading" } | SlackLinkChoicesView;

/** Asks the main process for the link dialog's choices; a call that fails says so. */
const readChoices = (
  accountId: string,
  workspaceId: string,
  slackChannelId: string,
): Promise<SlackLinkChoicesView> =>
  window.zeke.slackLinkChoices(accountId, workspaceId, slackChannelId).catch((error: unknown) => {
    console.error("Could not read the link's choices", error);
    return { kind: "failed", notice: slackNotDone, canRetry: true } as const;
  });

function LinkForm({
  row,
  view,
  slack,
  onClose,
}: {
  row: SlackChannelRow;
  view: SlackWorkspace;
  slack: SlackController;
  onClose: () => void;
}) {
  const choiceLabelId = useId();
  const noneReasonId = useId();
  const [choice, setChoice] = useState<string>(newChannel);
  const [existingId, setExistingId] = useState<string | null>(null);
  const [choices, setChoices] = useState<Choices>({ kind: "loading" });
  const { accountId, workspaceId } = view;
  useEffect(() => {
    let stale = false;
    void readChoices(accountId, workspaceId, row.id).then((answer) => {
      if (!stale) setChoices(answer);
    });
    return () => {
      stale = true;
    };
  }, [accountId, workspaceId, row.id]);
  const tryAgain = () => {
    setChoices({ kind: "loading" });
    void readChoices(accountId, workspaceId, row.id).then(setChoices);
  };
  const announceFailure = useAnnouncedLine(choices.kind === "failed");
  const candidates = choices.kind === "choices" ? choices.channels : [];
  const noCandidates = choices.kind === "choices" && candidates.length === 0;
  const existingOff = choices.kind !== "choices" || noCandidates;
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
    void slack.act(() => window.zeke.linkSlackChannel(accountId, workspaceId, row.id, target));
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
                  existingOff
                    ? "flex shrink-0 items-center gap-2.5 text-sm/5 text-muted-foreground"
                    : "flex shrink-0 items-center gap-2.5 text-sm/5"
                }
              >
                <RadioGroupItem
                  value="existing"
                  disabled={existingOff}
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
                placeholder={choices.kind === "loading" ? "Loading channels…" : "Choose a channel"}
                disabled={existingOff}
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
            {choices.kind === "failed" ? (
              choices.canRetry ? (
                <FailureLine
                  className="pl-[26px]"
                  text={choices.notice}
                  announce={announceFailure}
                  onTryAgain={tryAgain}
                />
              ) : (
                <p
                  role={announceFailure ? "alert" : undefined}
                  className="pl-[26px] text-[13px]/[18px] text-destructive"
                >
                  {choices.notice}
                </p>
              )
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
            {existing.visibility === "public"
              ? `Everyone in the workspace can read ${spacedChannelName(existing.name)}, and so what is copied.`
              : `Everyone in ${spacedChannelName(existing.name)} can read what is copied: ${peopleCount(existing.memberCount)}.`}
          </p>
        ) : null}
        <p className="border-t pt-3.5 text-[13px]/[19px] text-muted-foreground">
          New messages go both ways straight away. The last 180 days are copied in the background.
        </p>
        {slackBotReady(view) ? (
          // Only with Zeke Sync approved: an older server, or one with the
          // bot off, sends no bot. A private channel takes it only from a
          // linker whose own account may invite it (`invitesBot`; the tab
          // lists an unlinked private channel only to someone in it). Said
          // as a try: Slack can still refuse it, and the row says after.
          <p className="text-[13px]/[19px] text-muted-foreground">
            {!row.isPrivate || view.connection?.account?.invitesBot === true
              ? `Zeke will try to add Zeke Sync to #${row.name} in Slack.`
              : slackBotStateLine("add-by-hand", row.name)}
          </p>
        ) : null}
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
 * "Stop syncing # name?": turns the row's link off once confirmed, and
 * closes as soon as the server answered (the tab and the connection load
 * again after); the focus goes back to its switch (`finalFocus`), which
 * stays focusable while the unlink saves. `row` is the row it opened for,
 * `current` that row as the tab holds it now: when it goes, or its link
 * is turned off by someone else before the person confirms, the dialog
 * closes through `onGone`.
 */
export function StopSyncingDialog({
  row,
  current,
  view,
  slack,
  finalFocus,
  onClose,
  onGone,
}: {
  row: SlackChannelRow | undefined;
  current: SlackChannelRow | undefined;
  view: SlackWorkspace;
  slack: SlackController;
  finalFocus: () => HTMLElement | null;
  onClose: () => void;
  onGone: (name: string) => void;
}) {
  // The link the person confirmed turning off: its change is theirs, not
  // someone else's. Another opening names another row or link.
  const [sentFor, setSentFor] = useState<string | undefined>(undefined);
  const sent = row !== undefined && sentFor === `${row.id}/${row.link?.id ?? ""}`;
  const goneNow = useEffectEvent(onGone);
  useEffect(() => {
    if (
      row !== undefined &&
      !sent &&
      (current === undefined || current.link?.id !== row.link?.id)
    ) {
      goneNow(row.name);
    }
  }, [row, current, sent]);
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
              setSentFor(`${row.id}/${link.id}`);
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
