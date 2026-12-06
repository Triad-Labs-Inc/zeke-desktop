import type { ChannelVisibility, WorkspaceRole } from "@zeke/shared";
import {
  channelNameMaxLength,
  channelNameRule,
  isChannelName,
  spacedChannelName,
} from "@zeke/shared/channelNames";
import {
  isInviteEmail,
  maxInviteEmailLength,
  normalizeInviteEmail,
} from "@zeke/shared/inviteEmails";
import { unreadCountLabel, unreadCountWords } from "@zeke/shared/unreadCounts";
import { canManageSlack } from "@zeke/shared/workspacePermissions";
import { BellOffIcon, LockIcon, PlusIcon } from "lucide-react";
import {
  type FormEvent,
  type ReactNode,
  type Ref,
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import { type ChannelEntry, type ChannelsController, toChannelName } from "../lib/useChannels.ts";
import type { WorkspacePageController } from "../lib/useWorkspacePage.ts";
import { cn } from "../lib/utils.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { Notice } from "./notice.tsx";
import { SlackMark } from "./slack-mark.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button, PlainButton } from "./ui/button.tsx";
import { Checkbox } from "./ui/checkbox.tsx";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "./ui/dialog.tsx";
import { Input } from "./ui/input.tsx";
import { Label } from "./ui/label.tsx";
import { RadioGroup, RadioGroupItem } from "./ui/radio-group.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";

/**
 * What the channel screens share: how a channel's name is drawn, the name
 * field, and the Create channel and Rename dialogs. Browse channels is in
 * `channel-browse.tsx`.
 */

/** `#` for a public channel, a lock for a private one. Decoration; see {@link ChannelLabel}. */
export function ChannelMark({
  visibility,
  className,
}: {
  visibility: ChannelVisibility;
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "flex w-3 shrink-0 justify-center text-muted-foreground [&_svg]:size-3.5",
        className,
      )}
    >
      {visibility === "private" ? <LockIcon /> : "#"}
    </span>
  );
}

/**
 * A channel's mark and name, cut short with an ellipsis when long (the
 * whole name is its `title`). A private channel's accessible name ends
 * with ", private", since the lock itself is hidden from screen readers.
 * With `unread` (the sidebar's list), the mark and the name are semibold in
 * the text colour, and the accessible name ends with ", unread". With a
 * `mentionCount` (unread mentions of the person, `@channel` and `@here`
 * included), the clay count a direct message shows sits at the right,
 * read as words ("2 mentions"), and the name is semibold too.
 *
 * A `muted` channel (the person's own setting is "Nothing (mute)") is
 * never semibold: its mark and name are grey, a bell with a line through
 * it sits at the right, and the accessible name ends with ", muted". Its
 * mention count still shows, and only a mention makes its name say
 * ", unread": its plain unread messages show nowhere.
 */
export function ChannelLabel({
  channel,
  unread: unreadMessages = false,
  mentionCount = 0,
  muted = false,
  inHeading = false,
}: {
  channel: Pick<ChannelEntry, "name" | "visibility" | "slack">;
  unread?: boolean;
  mentionCount?: number;
  muted?: boolean;
  /**
   * The channel's heading: it says nothing of Slack, so the heading's name
   * stays the channel's; the header puts {@link SlackSyncedMark} after the
   * heading. Elsewhere Slack's mark sits at the end of the row, as
   * decoration, and the name says ", synced with Slack".
   */
  inHeading?: boolean;
}) {
  const slackName = inHeading ? undefined : channel.slack?.channelName;
  // A muted channel's plain unread messages show nowhere, not even to a
  // screen reader: only a mention of the person makes it unread.
  const unread = muted ? mentionCount > 0 : unreadMessages || mentionCount > 0;
  const bold = unread && !muted;
  return (
    <>
      <ChannelMark
        visibility={channel.visibility}
        className={cn(bold && "font-semibold text-foreground [&_svg]:text-foreground")}
      />
      <span
        title={channel.name}
        className={cn(
          "min-w-0 truncate",
          bold && "font-semibold",
          muted && "text-muted-foreground",
        )}
      >
        {channel.name}
      </span>
      {!inHeading && channel.slack?.shared === true ? (
        <>
          <span
            aria-hidden="true"
            className="shrink-0 rounded-[4px] border border-border px-1 font-mono text-[10px]/[14px] font-medium tracking-[0.04em] text-muted-foreground"
          >
            EXT
          </span>
          <span className="sr-only">, shared with another company</span>
        </>
      ) : null}
      {channel.visibility === "private" ? <span className="sr-only">, private</span> : null}
      {slackName === undefined ? null : <span className="sr-only">, synced with Slack</span>}
      {unread ? <span className="sr-only">, unread</span> : null}
      {muted ? <span className="sr-only">, muted</span> : null}
      {muted || mentionCount > 0 || slackName !== undefined ? (
        <span className="ml-auto flex shrink-0 items-center gap-1.5 pl-1">
          {slackName !== undefined ? (
            <SlackMark data-slack-mark="" className="size-[11px] text-slack-mark" />
          ) : null}
          {muted ? <MutedMark /> : null}
          {mentionCount > 0 ? (
            <>
              <Badge variant="count" aria-hidden="true">
                {unreadCountLabel(mentionCount)}
              </Badge>
              <span className="sr-only">
                , {unreadCountWords(mentionCount, "mention", "mentions")}
              </span>
            </>
          ) : null}
        </span>
      ) : null}
    </>
  );
}

/**
 * Slack's small grey mark after a linked channel's name in its header,
 * with "Synced with Slack # name" (the Slack channel's own name) in a
 * tooltip and as its accessible name. A plain button, so the keyboard
 * reaches it and the header's drag region leaves it its clicks; a press
 * does nothing more.
 */
export function SlackSyncedMark({ slackName }: { slackName: string }) {
  const label = `Synced with Slack ${spacedChannelName(slackName)}`;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <PlainButton
            variant="ghost"
            aria-label={label}
            className="size-5 shrink-0 p-0 text-slack-mark hover:text-muted-foreground"
          />
        }
      >
        <SlackMark className="size-[13px]" />
      </TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  );
}

/**
 * The bell with a line through it beside a muted channel or conversation
 * in the sidebar. Decoration: the row's accessible name says ", muted".
 */
export function MutedMark() {
  return (
    <BellOffIcon
      aria-hidden="true"
      data-slot="muted-mark"
      className="size-3.5 shrink-0 text-muted-foreground"
    />
  );
}

const nameHint = "Lowercase letters, numbers, hyphens and underscores.";

/**
 * The "Channel name" field of the create and rename dialogs. What people
 * type is turned into a channel name's shape as they type (see
 * `toChannelName`); the rule shows under it while `showProblem` and the
 * name does not fit: the create and rename dialogs pass it once a save was
 * tried, the Slack auto-sync's create (`slack-auto-sync.tsx`) whenever the
 * name is not empty.
 */
export function ChannelNameField({
  value,
  onChange,
  showProblem,
}: {
  value: string;
  onChange: (value: string) => void;
  showProblem: boolean;
}) {
  const id = useId();
  const hintId = useId();
  const problemId = useId();
  const invalid = showProblem && !isChannelName(value);
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>Channel name</Label>
      <Input
        id={id}
        value={value}
        onValueChange={(text) => onChange(toChannelName(text))}
        maxLength={channelNameMaxLength}
        autoComplete="off"
        spellCheck={false}
        aria-invalid={invalid ? true : undefined}
        aria-describedby={invalid ? `${hintId} ${problemId}` : hintId}
      />
      <p id={hintId} className="text-xs/[18px] text-muted-foreground">
        {nameHint}
      </p>
      {invalid ? (
        <p id={problemId} role="alert" className="text-xs/[18px] text-destructive">
          {channelNameRule}
        </p>
      ) : null}
    </div>
  );
}

/** False once the component is gone, so a late answer does not close a newer dialog. */
export function useMounted() {
  const mounted = useRef(true);
  useEffect(() => {
    // Set again because React's StrictMode runs effects twice in
    // development, calling the cleanup in between.
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return mounted;
}

/** A small icon button in the sidebar's Channels heading, with its tooltip. */
export function HeadingIconTrigger({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <DialogTrigger
            render={
              <Button
                variant="ghost"
                size="icon"
                className="size-6 shrink-0 text-muted-foreground [&_svg]:size-3.5"
                aria-label={label}
              />
            }
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  );
}

/**
 * The sidebar's "Create channel" button and its dialog: a name, and public
 * or private, which cannot change later. The sidebar shows it only to
 * those who may create channels. A taken name keeps the dialog open with
 * what was typed and shows the problem; on success the new channel is
 * selected and shown. In a workspace connected to Slack it says the
 * channel is made in Zeke alone (the server never creates one in Slack),
 * and who can link it there.
 */
export function CreateChannelButton(props: CreateChannelProps) {
  return (
    <CreateChannelDialog
      {...props}
      trigger={
        <HeadingIconTrigger label="Create channel">
          <PlusIcon aria-hidden="true" />
        </HeadingIconTrigger>
      }
    />
  );
}

interface CreateChannelProps {
  entry: AccountWorkspace;
  channels: ChannelsController;
  pages: WorkspacePageController;
  slackConnected: boolean;
  canCreateSharedChannel?: boolean;
}

/**
 * Create channel's dialog, with its own `trigger` (the sidebar's button)
 * or opened through `ref` from elsewhere, such as #general's first-run
 * card. Closing it puts focus on `finalFocus` when given.
 */
export function CreateChannelDialog({
  ref,
  trigger,
  finalFocus,
  entry,
  channels,
  pages,
  slackConnected,
  canCreateSharedChannel = false,
}: CreateChannelProps & {
  ref?: Ref<DialogOpener>;
  trigger?: ReactNode;
  finalFocus?: () => HTMLElement | null;
}) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [visibility, setVisibility] = useState<ChannelVisibility>("public");
  const [shared, setShared] = useState(false);
  const [recipientEmail, setRecipientEmail] = useState("");
  const [triedName, setTriedName] = useState(false);
  const [triedEmail, setTriedEmail] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [pending, setPending] = useState(false);
  const visibilityLabelId = useId();
  const emailId = useId();
  const emailHintId = useId();
  const emailProblemId = useId();
  const mounted = useMounted();
  // Counts the openings, so an answer to a Create from an earlier opening
  // neither closes nor blocks this one.
  const openings = useRef(0);
  const isShared = shared;
  const emailInvalid = isShared && triedEmail && !isInviteEmail(recipientEmail);

  const changeOpen = (next: boolean) => {
    if (next) {
      openings.current += 1;
      setName("");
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
    if (pending || name === "" || (isShared && recipientEmail.trim() === "")) {
      return;
    }
    const nameValid = isChannelName(name);
    const emailValid = !isShared || isInviteEmail(recipientEmail);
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
    setSubmitted(true);
    setPending(true);
    const created = await channels.act(() =>
      isShared
        ? window.zeke.createSharedChannel(
            entry.accountId,
            entry.workspace.id,
            name,
            visibility,
            normalizeInviteEmail(recipientEmail),
          )
        : window.zeke.createChannel(entry.accountId, entry.workspace.id, name, visibility),
    );
    if (!mounted.current || opening !== openings.current) {
      return;
    }
    setPending(false);
    if (created) {
      setOpen(false);
      pages.show("channel");
    }
  };

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      {trigger}
      <DialogContent className="sm:max-w-md" {...(finalFocus === undefined ? {} : { finalFocus })}>
        <DialogHeader>
          <DialogTitle>Create channel</DialogTitle>
          <DialogDescription className="wrap-anywhere">
            A place in {entry.workspace.name} for one topic, team or project.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={(event) => void submit(event)} className="flex flex-col gap-4" noValidate>
          <ChannelNameField value={name} onChange={setName} showProblem={triedName} />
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
          {isShared ? (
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
            <RadioGroup
              aria-labelledby={visibilityLabelId}
              value={visibility}
              onValueChange={(value) => setVisibility(value === "private" ? "private" : "public")}
            >
              <label className="flex items-start gap-2.5">
                <RadioGroupItem value="public" className="mt-0.5" />
                <span className="min-w-0">
                  <span className="block">Public</span>
                  <span className="block text-xs/[18px] text-muted-foreground">
                    Anyone in the workspace can find and join it.
                  </span>
                </span>
              </label>
              <label className="flex items-start gap-2.5">
                <RadioGroupItem value="private" className="mt-0.5" />
                <span className="min-w-0">
                  <span className="block">Private</span>
                  <span className="block text-xs/[18px] text-muted-foreground">
                    Only people added to it can see it.
                  </span>
                </span>
              </label>
            </RadioGroup>
            <p className="text-xs/[18px] text-muted-foreground">This cannot be changed later.</p>
          </div>
          {slackConnected && !isShared ? (
            <p className="text-xs/[18px] text-muted-foreground">
              {zekeOnlyChannelLine(entry.workspace.role)}
            </p>
          ) : null}
          {submitted ? <Notice text={channels.notice} /> : null}
          <DialogFooter>
            <DialogClose render={<Button variant="outline" type="button" />}>Cancel</DialogClose>
            <Button
              type="submit"
              disabled={name === "" || (isShared && recipientEmail.trim() === "") || pending}
            >
              {pending ? "Creating…" : "Create"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Create channel's line in a workspace connected to Slack: the channel is
 * Zeke's alone, and linking it is for those who may manage Slack.
 */
export const zekeOnlyChannelLine = (role: WorkspaceRole) =>
  canManageSlack(role)
    ? "This channel is only in Zeke. To sync it with a Slack channel, link it in Settings › Slack."
    : "This channel is only in Zeke. An owner or admin can sync it with a Slack channel.";

/** What a dialog with no trigger of its own offers whoever opens it, such as a menu item. */
export interface DialogOpener {
  open: () => void;
}

/**
 * The Rename dialog, opened from the channel page's "Channel actions"
 * menu through `ref` (`opener.current?.open()`), for those who may rename
 * the channel; the page passes no `channel` otherwise, and opening does
 * nothing then. It renames the channel it was opened for even if the
 * selection moves while it is open, and an open dialog stays open, with
 * its problem, until the person closes it. Closing it puts focus on
 * `finalFocus`. Render it even without a `channel`, so React keeps its
 * state.
 */
export function RenameChannelDialog({
  ref,
  entry,
  channel,
  channels,
  finalFocus,
}: {
  ref: Ref<DialogOpener>;
  entry: AccountWorkspace;
  channel: ChannelEntry | undefined;
  channels: ChannelsController;
  finalFocus: () => HTMLElement | null;
}) {
  const [open, setOpen] = useState(false);
  // The channel the dialog was opened for, with its name at that moment.
  const [target, setTarget] = useState<{ id: string; name: string } | undefined>(undefined);
  const [name, setName] = useState("");
  const [triedName, setTriedName] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [pending, setPending] = useState(false);
  const mounted = useMounted();
  const openings = useRef(0);

  const changeOpen = (next: boolean) => {
    if (!next) {
      setOpen(false);
      return;
    }
    if (channel === undefined) {
      return;
    }
    openings.current += 1;
    setTarget({ id: channel.id, name: channel.name });
    setName(channel.name);
    setTriedName(false);
    setSubmitted(false);
    setPending(false);
    setOpen(true);
  };

  useImperativeHandle(ref, () => ({ open: () => changeOpen(true) }));

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (target === undefined || pending || name === "") {
      return;
    }
    if (!isChannelName(name)) {
      setTriedName(true);
      return;
    }
    const opening = openings.current;
    setSubmitted(true);
    setPending(true);
    const renamed = await channels.act(() =>
      window.zeke.renameChannel(entry.accountId, entry.workspace.id, target.id, name),
    );
    if (!mounted.current || opening !== openings.current) {
      return;
    }
    setPending(false);
    if (renamed) {
      setOpen(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogContent className="sm:max-w-md" finalFocus={finalFocus}>
        <DialogHeader>
          <DialogTitle>Rename channel</DialogTitle>
          <DialogDescription className="wrap-anywhere">
            Rename #{target?.name}. Everyone in the channel sees the new name.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={(event) => void submit(event)} className="flex flex-col gap-4">
          <ChannelNameField value={name} onChange={setName} showProblem={triedName} />
          {submitted ? <Notice text={channels.notice} /> : null}
          <DialogFooter>
            <DialogClose render={<Button variant="outline" type="button" />}>Cancel</DialogClose>
            <Button type="submit" disabled={name === "" || pending}>
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
