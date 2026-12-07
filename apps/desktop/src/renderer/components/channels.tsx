import type { ChannelVisibility, WorkspaceRole } from "@zeke/shared";
import {
  channelNameMaxLength,
  channelNameRule,
  isChannelName,
  spacedChannelName,
} from "@zeke/shared/channelNames";
import { unreadCountLabel, unreadCountWords } from "@zeke/shared/unreadCounts";
import { canManageSlack } from "@zeke/shared/workspacePermissions";
import { BellOffIcon, LockIcon } from "lucide-react";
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
import { cn } from "../lib/utils.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { Notice } from "./notice.tsx";
import { SlackMark } from "./slack-mark.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button, PlainButton } from "./ui/button.tsx";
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
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";

/**
 * What the channel screens share: how a channel's name is drawn, the name
 * field, and the Rename dialog. Create channel is in
 * `create-channel-dialog.tsx`, Browse channels in `channel-browse.tsx`.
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
   * stays the channel's; the header puts {@link SlackSyncedMark} (and, for
   * a shared channel, `SharedChannelMark`'s EXT pill) after the heading.
   * Elsewhere Slack's mark sits at the end of the row, as decoration, and
   * the name says ", synced with Slack".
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
            data-ext-chip=""
            className="shrink-0 rounded-[4px] border border-border bg-muted px-1 font-mono text-[9px]/[12px] font-semibold tracking-[0.04em] text-muted-foreground"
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
  mark,
}: {
  value: string;
  onChange: (value: string) => void;
  showProblem: boolean;
  /** Draws the channel's `#` or lock inside the field, before the name (Create channel). */
  mark?: ChannelVisibility;
}) {
  const id = useId();
  const hintId = useId();
  const problemId = useId();
  const invalid = showProblem && !isChannelName(value);
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>Channel name</Label>
      <div className="relative">
        {mark === undefined ? null : (
          <ChannelMark
            visibility={mark}
            className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2"
          />
        )}
        <Input
          id={id}
          value={value}
          onValueChange={(text) => onChange(toChannelName(text))}
          maxLength={channelNameMaxLength}
          autoComplete="off"
          spellCheck={false}
          className={cn(mark !== undefined && "pl-7")}
          aria-invalid={invalid ? true : undefined}
          aria-describedby={invalid ? `${hintId} ${problemId}` : hintId}
        />
      </div>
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
