import {
  canCreateChannels,
  canCreateInvite,
  isAlwaysInGeneral,
} from "@zeke/shared/workspacePermissions";
import { XIcon } from "lucide-react";
import { type MouseEvent, useId, useState } from "react";
import { useDismissed } from "../lib/dismissals.ts";
import { firstNameOf, rosterLine } from "../lib/roster.ts";
import { isSyncedWithSlack } from "../lib/slackSync.ts";
import type { ChannelEntry } from "../lib/useChannels.ts";
import type {
  Member,
  MembersController,
  MembersPageController,
  WorkspaceMembers,
} from "../lib/useMembers.ts";
import { type SlackController, slackOf } from "../lib/useSlack.ts";
import type { WorkspacePageController } from "../lib/useWorkspacePage.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { InviteFromSlackDialog } from "./invite-from-slack-dialog.tsx";
import { InitialAvatar } from "./person-avatar.tsx";
import { SlackColorMark } from "./slack-mark.tsx";
import { Button } from "./ui/button.tsx";

/**
 * What an empty #general shows in place of "No messages yet." For an owner
 * or admin alone in it, a card that points to inviting people and making
 * channels, with a quiet way to Slack while the workspace is not connected;
 * closing it is remembered per account and workspace (`useDismissed`). It
 * stays away from a #general synced with Slack, whose history is on its
 * way. Everyone else, and the owner once someone joins or after closing
 * the card, reads "Welcome to #general" and who is in it.
 *
 * Only shown while #general has no messages (the message list's empty
 * state), so it never moves the list's scroll position.
 */
export function GeneralWelcome({
  entry,
  channel,
  members,
  canPost,
  slackConnected,
  onInviteTeammates,
  onCreateChannel,
  onOpenSlackSettings,
}: {
  entry: AccountWorkspace;
  channel: ChannelEntry;
  members: MembersController;
  canPost: boolean;
  /** Whether the workspace is connected to Slack, which hides the card's Slack line. */
  slackConnected: boolean;
  onInviteTeammates: () => void;
  /** Opens Create channel; `from` takes the focus back when it closes. */
  onCreateChannel: (from: HTMLElement) => void;
  onOpenSlackSettings?: (() => void) | undefined;
}) {
  const role = entry.workspace.role;
  const canManage = canCreateInvite(role, "member") && canCreateChannels(role);
  const [dismissed, dismiss] = useDismissed("general-solo", entry.accountId, entry.workspace.id);
  // The channel's own count is there as soon as the channel is, so an
  // unloaded members list never reads as "alone".
  if (channel.memberCount === 1 && canManage && !dismissed && !isSyncedWithSlack(channel)) {
    return (
      <SoloCard
        workspaceName={entry.workspace.name}
        showSlack={!slackConnected && onOpenSlackSettings !== undefined}
        onDismiss={dismiss}
        onInviteTeammates={onInviteTeammates}
        onCreateChannel={(event) => onCreateChannel(event.currentTarget)}
        onOpenSlackSettings={onOpenSlackSettings}
      />
    );
  }
  return (
    <GeneralIntro
      people={generalPeopleOf(workspaceMembersOf(members, entry))}
      count={channel.memberCount}
      canPost={canPost}
    />
  );
}

function SoloCard({
  workspaceName,
  showSlack,
  onDismiss,
  onInviteTeammates,
  onCreateChannel,
  onOpenSlackSettings,
}: {
  workspaceName: string;
  showSlack: boolean;
  onDismiss: () => void;
  onInviteTeammates: () => void;
  onCreateChannel: (event: MouseEvent<HTMLElement>) => void;
  onOpenSlackSettings?: (() => void) | undefined;
}) {
  const titleId = useId();
  return (
    <section
      aria-labelledby={titleId}
      className="relative flex w-full max-w-[440px] flex-col gap-5 rounded-xl border border-onboarding-border bg-onboarding-surface p-6 text-left shadow-sm"
    >
      <Button
        variant="ghost"
        size="icon"
        aria-label="Dismiss"
        className="absolute top-3 right-3 text-muted-foreground"
        onClick={onDismiss}
      >
        <XIcon aria-hidden="true" />
      </Button>
      <div className="flex flex-col gap-1.5 pr-8">
        <h2 id={titleId} className="font-display text-lg/6 font-bold">
          You’re the first one here
        </h2>
        <p className="text-muted-foreground wrap-anywhere">
          {`Bring your team into ${workspaceName} or create channels for your projects.`}
        </p>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button onClick={onInviteTeammates}>Invite teammates</Button>
        <Button variant="outline" onClick={onCreateChannel}>
          Create a channel
        </Button>
      </div>
      {showSlack ? (
        <>
          <div aria-hidden="true" className="border-t border-onboarding-border" />
          <div className="flex flex-wrap items-center gap-3">
            <SlackColorMark data-slack-color-mark="" className="size-4 shrink-0" />
            <p className="min-w-0 flex-1 text-[13px]/[18px] text-muted-foreground">
              Already using Slack? Bridge channels whenever you’re ready.
            </p>
            <Button variant="outline" onClick={() => onOpenSlackSettings?.()}>
              Connect Slack
            </Button>
          </div>
        </>
      ) : null}
    </section>
  );
}

/** Avatars drawn before the rest become "+N". */
const avatarLimit = 5;

function GeneralIntro({
  people,
  count,
  canPost,
}: {
  /** The people the window can name, the person looking first. */
  people: ReadonlyArray<Member>;
  count: number;
  canPost: boolean;
}) {
  const total = Math.max(count, people.length);
  const roster =
    total >= 2
      ? rosterLine(
          people.map((person) => (person.isYou ? "You" : firstNameOf(person.name))),
          total,
        )
      : null;
  const drawn = total >= 2 ? people.slice(0, avatarLimit) : [];
  const more = total - drawn.length;
  return (
    <div className="flex flex-col items-center gap-3">
      <h2 className="font-display text-lg/6 font-bold">Welcome to #general</h2>
      {drawn.length === 0 ? null : (
        <div aria-hidden="true" data-general-avatars="" className="flex -space-x-2">
          {drawn.map((person) => (
            <span key={person.userId} className="rounded-full ring-2 ring-background">
              <InitialAvatar userId={person.userId} name={person.name} />
            </span>
          ))}
          {more > 0 ? (
            <span className="flex size-8 items-center justify-center rounded-full bg-muted text-[11px] font-medium text-muted-foreground tabular-nums ring-2 ring-background">
              +{more}
            </span>
          ) : null}
        </div>
      )}
      {roster === null ? null : <p className="wrap-anywhere">{roster}</p>}
      <p className="text-muted-foreground">
        <span>No messages yet.</span>
        {canPost ? (
          <>
            {" "}
            <span>Write the first one below.</span>
          </>
        ) : null}
      </p>
    </div>
  );
}

/**
 * Under #general's header, while the workspace is connected to Slack and
 * has channels linked: how many, and Invite from Slack, for those who may
 * invite. It opens the Members page's Invite from Slack dialog right here
 * when email invites are on, and the Members page, where invite links
 * are, when they are not. Dismiss is remembered per account and workspace.
 */
export function GeneralSlackStrip({
  entry,
  linkedCount,
  members,
  slack,
  pages,
}: {
  entry: AccountWorkspace;
  linkedCount: number;
  members: MembersPageController;
  slack: SlackController;
  pages: WorkspacePageController;
}) {
  const [dismissed, dismiss] = useDismissed("general-slack", entry.accountId, entry.workspace.id);
  const [inviting, setInviting] = useState(false);
  if (dismissed) {
    return null;
  }
  const workspace = workspaceMembersOf(members, entry);
  const slackWorkspace = slackOf(slack.view, entry.accountId, entry.workspace.id);
  const dialogReady = workspace?.emailEnabled === true && slackWorkspace !== undefined;
  return (
    <div className="shrink-0 px-6 pt-3">
      <div className="flex flex-wrap items-center gap-3 rounded-lg border border-onboarding-border bg-sidebar py-2 pr-2 pl-3.5">
        <SlackColorMark className="size-4 shrink-0" />
        <p className="min-w-0 flex-1 text-[13px]/[18px]">
          {`${linkedCount} Slack ${linkedCount === 1 ? "channel" : "channels"} linked · Invite teammates from Slack so they can switch over.`}
        </p>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            variant="outline"
            onClick={() => (dialogReady ? setInviting(true) : pages.show("members"))}
          >
            Invite from Slack
          </Button>
          <Button variant="ghost" className="text-muted-foreground" onClick={dismiss}>
            Dismiss
          </Button>
        </div>
      </div>
      {workspace === undefined || slackWorkspace === undefined ? null : (
        <InviteFromSlackDialog
          workspace={workspace}
          slackWorkspace={slackWorkspace}
          slack={slack}
          members={members}
          open={inviting}
          onOpenChange={setInviting}
        />
      )}
    </div>
  );
}

/** The members view, only when it is about `entry`. */
function workspaceMembersOf(
  members: MembersController,
  entry: AccountWorkspace,
): WorkspaceMembers | undefined {
  const current = members.view?.workspace ?? undefined;
  return current !== undefined &&
    current.accountId === entry.accountId &&
    current.workspaceId === entry.workspace.id
    ? current
    : undefined;
}

/**
 * Who #general holds, as far as the members list says: everyone but
 * guests (who are only there when added) and anyone whose access ended,
 * the person looking first.
 */
function generalPeopleOf(workspace: WorkspaceMembers | undefined): ReadonlyArray<Member> {
  const people = (workspace?.members ?? []).filter(
    (member) => !member.accessEnded && isAlwaysInGeneral(member.role),
  );
  return [...people.filter((member) => member.isYou), ...people.filter((member) => !member.isYou)];
}
