import type { ChannelVisibility } from "@zeke/shared";
import {
  channelDescriptionMaxLength,
  isChannelName,
  normalizeChannelDescription,
} from "@zeke/shared/channelNames";
import {
  isInviteEmail,
  maxInviteEmailLength,
  normalizeInviteEmail,
} from "@zeke/shared/inviteEmails";
import { HashIcon, LockIcon } from "lucide-react";
import { type FormEvent, type Ref, useId, useImperativeHandle, useRef, useState } from "react";
import type { ChannelsController } from "../lib/useChannels.ts";
import type { WorkspacePageController } from "../lib/useWorkspacePage.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { useMounted } from "../lib/useMounted.ts";
import { ChannelNameField, type DialogOpener, zekeOnlyChannelLine } from "./channels.tsx";
import { Notice } from "./notice.tsx";
import { Button } from "./ui/button.tsx";
import { Checkbox } from "./ui/checkbox.tsx";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog.tsx";
import { Input } from "./ui/input.tsx";
import { Label } from "./ui/label.tsx";
import { SegmentedControl, SegmentedControlItem } from "./ui/segmented-control.tsx";
import { Textarea } from "./ui/textarea.tsx";

/** What each visibility says under the choice. */
const visibilityLines: Readonly<Record<ChannelVisibility, string>> = {
  public: "Anyone in the workspace can find and join it.",
  private: "Only people added to it can see it.",
};

interface CreateChannelDialogProps {
  entry: AccountWorkspace;
  channels: ChannelsController;
  pages: WorkspacePageController;
  slackConnected: boolean;
  canCreateSharedChannel: boolean;
}

/**
 * Create channel, one dialog for every way in (the sidebar's and the
 * rail's menus, Browse channels, #general's first-run card), opened through
 * `ref` (`opener.current?.open()`); `CreateChannelProvider` holds the one
 * the window uses. A name, typed into a channel name's shape as people
 * type (`toChannelName`), an optional description, and Public or Private,
 * which cannot change later. A taken name keeps the dialog open with what
 * was typed and shows the problem; on success the new channel is selected
 * and shown. In a workspace connected to Slack it says the channel is made
 * in Zeke alone (the server never creates one in Slack), and who can link
 * it there; an owner or admin may make a Slack Connect channel instead.
 * Closing it puts focus on `finalFocus` when given.
 */
export function CreateChannelDialog({
  ref,
  finalFocus,
  entry,
  channels,
  pages,
  slackConnected,
  canCreateSharedChannel,
}: CreateChannelDialogProps & {
  ref?: Ref<DialogOpener>;
  finalFocus: () => HTMLElement | null;
}) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [visibility, setVisibility] = useState<ChannelVisibility>("public");
  const [shared, setShared] = useState(false);
  const [recipientEmail, setRecipientEmail] = useState("");
  const [triedName, setTriedName] = useState(false);
  const [triedEmail, setTriedEmail] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [pending, setPending] = useState(false);
  const visibilityLabelId = useId();
  const visibilityLineId = useId();
  const descriptionId = useId();
  const descriptionCountId = useId();
  const emailId = useId();
  const emailHintId = useId();
  const emailProblemId = useId();
  const mounted = useMounted();
  // Counts the openings, so an answer to a Create from an earlier opening
  // neither closes nor blocks this one.
  const openings = useRef(0);
  const emailInvalid = shared && triedEmail && !isInviteEmail(recipientEmail);
  const descriptionLength = description.trim().length;
  const descriptionTooLong = !shared && descriptionLength > channelDescriptionMaxLength;
  const canSubmit =
    !pending && name !== "" && !descriptionTooLong && (!shared || recipientEmail.trim() !== "");

  const changeOpen = (next: boolean) => {
    if (next) {
      openings.current += 1;
      setName("");
      setDescription("");
      setVisibility("public");
      setShared(false);
      setRecipientEmail("");
      setTriedName(false);
      setTriedEmail(false);
      setSubmitted(false);
      setPending(false);
    }
    setOpen(next);
  };

  useImperativeHandle(ref, () => ({ open: () => changeOpen(true) }));

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canSubmit) {
      return;
    }
    const nameValid = isChannelName(name);
    const emailValid = !shared || isInviteEmail(recipientEmail);
    if (!nameValid) {
      setTriedName(true);
    }
    if (!emailValid) {
      setTriedEmail(true);
    }
    if (!nameValid || !emailValid) {
      return;
    }
    const opening = openings.current;
    const saved = normalizeChannelDescription(description);
    setSubmitted(true);
    setPending(true);
    const created = await channels.act(() =>
      shared
        ? window.zeke.createSharedChannel(
            entry.accountId,
            entry.workspace.id,
            name,
            visibility,
            normalizeInviteEmail(recipientEmail),
          )
        : saved === null
          ? window.zeke.createChannel(entry.accountId, entry.workspace.id, name, visibility)
          : window.zeke.createChannel(entry.accountId, entry.workspace.id, name, visibility, saved),
    );
    if (!mounted.current || opening !== openings.current) {
      return;
    }
    setPending(false);
    if (created) {
      setOpen(false);
      // A newly created channel is always an ordinary channel, never a DM,
      // so go Home explicitly even when the dialog was opened from DMs.
      pages.go("home");
    }
  };

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogContent className="sm:max-w-md" finalFocus={finalFocus}>
        <DialogHeader>
          <DialogTitle>Create channel</DialogTitle>
          <DialogDescription className="wrap-anywhere">
            A place in {entry.workspace.name} for one topic, team or project.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={(event) => void submit(event)} className="flex flex-col gap-4" noValidate>
          <ChannelNameField
            value={name}
            onChange={setName}
            showProblem={triedName}
            mark={visibility}
          />
          {shared ? null : (
            <div className="flex flex-col gap-1.5">
              <div className="flex items-baseline justify-between gap-2">
                <Label htmlFor={descriptionId}>
                  Description <span className="font-normal text-muted-foreground">(optional)</span>
                </Label>
                <span
                  id={descriptionCountId}
                  className={
                    descriptionTooLong
                      ? "font-mono text-[11px]/4 text-destructive"
                      : "font-mono text-[11px]/4 text-muted-foreground"
                  }
                >
                  {descriptionLength}/{channelDescriptionMaxLength}
                </span>
              </div>
              <Textarea
                id={descriptionId}
                value={description}
                onValueChange={setDescription}
                placeholder="What is this channel about?"
                rows={2}
                autoResize
                className="max-h-32 min-h-[52px] text-[13px]/5"
                aria-invalid={descriptionTooLong ? true : undefined}
                aria-describedby={descriptionCountId}
              />
              {descriptionTooLong ? (
                <p role="alert" className="text-xs/[18px] text-destructive">
                  A description can be up to {channelDescriptionMaxLength} characters.
                </p>
              ) : null}
            </div>
          )}
          {canCreateSharedChannel || shared ? (
            <label className="flex items-start gap-2.5">
              <Checkbox
                checked={shared}
                onCheckedChange={(checked) => {
                  const next = checked === true;
                  setShared(next);
                  setVisibility(next ? "private" : "public");
                  setTriedEmail(false);
                }}
                className="mt-0.5"
              />
              <span className="min-w-0">
                <span className="block text-[13px]/4 font-medium">Shared with another company</span>
                <span className="block text-xs/[18px] text-muted-foreground">
                  Creates a Slack Connect channel and invites someone outside your workspace.
                </span>
              </span>
            </label>
          ) : null}
          {shared ? (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={emailId}>External person&apos;s email</Label>
              <Input
                id={emailId}
                type="email"
                value={recipientEmail}
                onValueChange={setRecipientEmail}
                placeholder="name@company.com"
                maxLength={maxInviteEmailLength}
                autoComplete="off"
                spellCheck={false}
                aria-invalid={emailInvalid ? true : undefined}
                aria-describedby={emailInvalid ? `${emailHintId} ${emailProblemId}` : emailHintId}
              />
              <p id={emailHintId} className="text-xs/[18px] text-muted-foreground">
                Slack sends a Slack Connect invite to this address.
              </p>
              {emailInvalid ? (
                <p id={emailProblemId} role="alert" className="text-xs/[18px] text-destructive">
                  Enter a valid email address.
                </p>
              ) : null}
            </div>
          ) : null}
          <div className="flex flex-col gap-1.5">
            <span id={visibilityLabelId} className="text-[13px]/4 font-medium">
              Who can find it
            </span>
            <SegmentedControl<ChannelVisibility>
              aria-labelledby={visibilityLabelId}
              aria-describedby={visibilityLineId}
              value={visibility}
              onValueChange={(next) => {
                if (next === "public" || next === "private") setVisibility(next);
              }}
            >
              <SegmentedControlItem value="public">
                <HashIcon aria-hidden="true" />
                Public
              </SegmentedControlItem>
              <SegmentedControlItem value="private">
                <LockIcon aria-hidden="true" />
                Private
              </SegmentedControlItem>
            </SegmentedControl>
            <p id={visibilityLineId} className="text-xs/[18px] text-muted-foreground">
              {visibilityLines[visibility]} This cannot be changed later.
            </p>
          </div>
          {slackConnected && !shared ? (
            <p className="text-xs/[18px] text-muted-foreground">
              {zekeOnlyChannelLine(entry.workspace.role)}
            </p>
          ) : null}
          {submitted ? <Notice text={channels.notice} /> : null}
          <DialogFooter>
            <DialogClose render={<Button variant="outline" type="button" />}>Cancel</DialogClose>
            <Button type="submit" disabled={!canSubmit}>
              {pending ? "Creating…" : "Create"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
