import type { LiveViewEncoded } from "@zeke/shared";
import { canAddToChannel, canRemoveFromChannel } from "@zeke/shared/workspacePermissions";
import { UsersRoundIcon } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { roleName } from "../lib/roles.ts";
import {
  type ChannelEntry,
  type ChannelPerson,
  type ChannelsController,
  channelsOf,
  peopleCount,
} from "../lib/useChannels.ts";
import { liveOf, presenceOf } from "../lib/useLive.ts";
import type { MembersController } from "../lib/useMembers.ts";
import type { WorkspacePageController } from "../lib/useWorkspacePage.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import {
  CandidatesProblem,
  candidatesOf,
  loadCandidates,
  messageableIds,
  MessagePersonButton,
} from "./conversations.tsx";
import { Notice } from "./notice.tsx";
import { InitialAvatar, PersonAvatar } from "./person-avatar.tsx";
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
import { AvatarGroup } from "./ui/avatar.tsx";
import { Button } from "./ui/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "./ui/dialog.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.tsx";

/** How many of the channel's people the header button shows. */
const headerAvatarCount = 4;

/**
 * The channel header's people button, and the dialog it opens. The button
 * shows the first four of the channel's people as small avatars and how
 * many people are in it; its accessible name is the count ("3 people").
 * It loads the people once when it appears, quietly
 * (`loadChannelPeopleQuietly`): until they are there, or when they cannot
 * be loaded (offline, say), it shows an icon and the count instead. The
 * page keys it by channel, so a new channel loads its own.
 *
 * The dialog shows the people
 * in the channel, each with their presence dot when the live connection
 * knows it, "Message" for those the person may message, Remove for those
 * the person may remove, and Add people when they may add anyone.
 *
 * Opening it loads the channel's people and the workspace's members
 * again: those to add are the workspace's members who are not in the
 * channel yet, leaving out guests whose access ended and, unless the
 * person is an owner or admin, every guest (`canAddToChannel`). It also
 * loads the people the person may message, if the window has none yet.
 */
export function ChannelPeopleButton({
  entry,
  channel,
  channels,
  members,
  live,
  pages,
}: {
  entry: AccountWorkspace;
  channel: ChannelEntry;
  channels: ChannelsController;
  members: MembersController;
  live: LiveViewEncoded | undefined;
  pages: WorkspacePageController;
}) {
  const [open, setOpen] = useState(false);
  const people = channelsOf(channels, entry)?.people;
  const shownPeople =
    people?.channelId === channel.id ? people.people.slice(0, headerAvatarCount) : [];

  const { accountId } = entry;
  const workspaceId = entry.workspace.id;
  const channelId = channel.id;
  useEffect(() => {
    // Not through `channels.act`: a call that fails would show a notice,
    // and this is only for the avatars. The main process sends the new
    // view when the people arrive.
    window.zeke
      .loadChannelPeopleQuietly(accountId, workspaceId, channelId)
      .catch((error: unknown) => console.error("Could not load the channel's people", error));
  }, [accountId, workspaceId, channelId]);

  const changeOpen = (next: boolean) => {
    setOpen(next);
    if (next) {
      void channels.act(() =>
        window.zeke.loadChannelPeople(entry.accountId, entry.workspace.id, channel.id),
      );
      void members.act(() => window.zeke.refreshMembers());
      if (candidatesOf(channels, entry) === null) {
        void loadCandidates(channels, entry);
      }
    }
  };

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger
        render={<Button variant="ghost" aria-label={peopleCount(channel.memberCount)} />}
      >
        {shownPeople.length === 0 ? (
          <UsersRoundIcon aria-hidden="true" />
        ) : (
          <AvatarGroup aria-hidden="true" className="-space-x-1.5">
            {shownPeople.map((person) => (
              <InitialAvatar
                key={person.userId}
                userId={person.userId}
                name={person.name}
                size="xs"
              />
            ))}
          </AvatarGroup>
        )}
        <span aria-hidden="true" className="text-muted-foreground">
          {channel.memberCount}
        </span>
      </DialogTrigger>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="wrap-anywhere">People in #{channel.name}</DialogTitle>
          <DialogDescription>
            {channel.visibility === "private"
              ? "Only these people can see this channel."
              : "Anyone in the workspace but a guest can also find and join it."}
          </DialogDescription>
        </DialogHeader>
        <Notice text={channels.notice} />
        <ChannelPeople
          entry={entry}
          channel={channel}
          channels={channels}
          members={members}
          live={live}
          pages={pages}
        />
      </DialogContent>
    </Dialog>
  );
}

function ChannelPeople({
  entry,
  channel,
  channels,
  members,
  live,
  pages,
}: {
  entry: AccountWorkspace;
  channel: ChannelEntry;
  channels: ChannelsController;
  members: MembersController;
  live: LiveViewEncoded | undefined;
  pages: WorkspacePageController;
}) {
  const candidates = candidatesOf(channels, entry);
  const messageable = useMemo(() => messageableIds(candidates), [candidates]);
  const shownLive = liveOf(live, entry);
  const list = useRef<HTMLUListElement>(null);
  // The Remove button that opened the confirmation, to give focus back to.
  const opener = useRef<HTMLElement | null>(null);
  const [removing, setRemoving] = useState<ChannelPerson | undefined>(undefined);
  const people = channelsOf(channels, entry)?.people;
  const shown = people?.channelId === channel.id ? people : undefined;

  if (shown === undefined || (shown.status === "loading" && shown.people.length === 0)) {
    return (
      <p role="status" className="text-muted-foreground">
        Loading the people in this channel…
      </p>
    );
  }

  const actor = {
    userId: entry.accountId,
    role: entry.workspace.role,
    isInChannel: channel.isInChannel,
    isCreator: channel.isCreator,
  };

  return (
    <div className="flex flex-col gap-4">
      {shown.status === "unreachable" ? (
        <div className="flex flex-wrap items-center gap-3">
          <p role="alert">Zeke could not load the people in this channel.</p>
          <Button
            variant="outline"
            pendingAnnouncement="Loading"
            onClick={() =>
              channels.act(() =>
                window.zeke.loadChannelPeople(entry.accountId, entry.workspace.id, channel.id),
              )
            }
          >
            Try again
          </Button>
        </div>
      ) : null}
      <CandidatesProblem entry={entry} channels={channels} />
      {shown.people.length === 0 ? null : (
        <ul
          ref={list}
          tabIndex={-1}
          aria-label="People in this channel"
          className="flex max-h-72 flex-col divide-y overflow-y-auto focus-visible:outline-2 focus-visible:outline-ring"
        >
          {shown.people.map((person) => (
            <li key={person.userId} className="flex items-center gap-3 py-2.5">
              <PersonAvatar
                userId={person.userId}
                name={person.name}
                presence={presenceOf(shownLive, person.userId)}
              />
              <div className="min-w-0 flex-1">
                <p className="flex min-w-0 items-baseline gap-2">
                  <span className="truncate font-medium">{person.name}</span>
                  {person.isYou ? (
                    <span className="shrink-0 text-xs/[18px] text-muted-foreground">You</span>
                  ) : null}
                </p>
                <p className="truncate text-xs/[18px] text-muted-foreground">{person.email}</p>
              </div>
              <span className="shrink-0 text-[13px]/4 text-muted-foreground">
                {roleName[person.role]}
              </span>
              {!person.isYou && messageable.has(person.userId) ? (
                <MessagePersonButton
                  entry={entry}
                  person={person}
                  channels={channels}
                  pages={pages}
                />
              ) : null}
              {canRemoveFromChannel({
                kind: "channel",
                actor,
                target: person,
                isGeneral: channel.isGeneral,
              }) ? (
                <Button
                  variant="ghost"
                  aria-label={`Remove ${person.name} from #${channel.name}`}
                  onClick={(event) => {
                    opener.current = event.currentTarget;
                    setRemoving(person);
                  }}
                >
                  Remove
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {/* Whoever may add anyone may add a member: this asks whether they may add anyone at all. */}
      {canAddToChannel({ kind: "channel", actor, targetRole: "member" }) ? (
        <AddPeople
          entry={entry}
          channel={channel}
          inChannel={shown.people}
          channels={channels}
          members={members}
        />
      ) : null}
      <AlertDialog
        open={removing !== undefined}
        onOpenChange={(next) => {
          if (!next) setRemoving(undefined);
        }}
      >
        <AlertDialogContent
          // The row, and its Remove button, are gone once the person is
          // removed; the list takes focus then.
          finalFocus={() => (opener.current?.isConnected ? opener.current : list.current)}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>
              Remove {removing?.name} from #{channel.name}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              {channel.visibility === "private"
                ? "They can no longer see this channel. Someone in it can add them back."
                : "They leave this channel. They can join it again, or be added back."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              action={() =>
                removing === undefined
                  ? undefined
                  : channels.act(() =>
                      window.zeke.removeFromChannel(
                        entry.accountId,
                        entry.workspace.id,
                        channel.id,
                        removing.userId,
                      ),
                    )
              }
            >
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/**
 * Add people: a choice of the workspace's members who may be added, then
 * Add. The list comes from the members view, which the dialog loaded again
 * when it opened; if it cannot load, this says so and the people above
 * stay.
 */
function AddPeople({
  entry,
  channel,
  inChannel,
  channels,
  members,
}: {
  entry: AccountWorkspace;
  channel: ChannelEntry;
  inChannel: ReadonlyArray<ChannelPerson>;
  channels: ChannelsController;
  members: MembersController;
}) {
  const [chosen, setChosen] = useState<string | null>(null);
  const titleId = useId();
  const workspaceMembers = members.view?.workspace;
  const shown =
    workspaceMembers !== null &&
    workspaceMembers !== undefined &&
    workspaceMembers.accountId === entry.accountId &&
    workspaceMembers.workspaceId === entry.workspace.id
      ? workspaceMembers
      : undefined;
  const actor = { role: entry.workspace.role, isInChannel: channel.isInChannel };
  const candidates = (shown?.members ?? []).filter(
    (member) =>
      !member.accessEnded &&
      !inChannel.some((person) => person.userId === member.userId) &&
      canAddToChannel({ kind: "channel", actor, targetRole: member.role }),
  );
  const choice = candidates.find((member) => member.userId === chosen);

  let body;
  if (shown === undefined || (shown.status === "loading" && shown.members.length === 0)) {
    body = (
      <p role="status" className="text-muted-foreground">
        Loading the people in this workspace…
      </p>
    );
  } else if (shown.status === "unreachable" && shown.members.length === 0) {
    body = (
      <p role="alert">
        Zeke could not load the people in this workspace, so you cannot add anyone right now.
      </p>
    );
  } else if (candidates.length === 0) {
    body = (
      <p className="text-muted-foreground">Everyone you can add is already in this channel.</p>
    );
  } else {
    body = (
      <div className="flex items-center gap-2">
        <Select
          value={choice?.userId ?? null}
          onValueChange={(userId) => setChosen(userId)}
          placeholder="Choose a person"
        >
          <SelectTrigger aria-label="Person to add" className="min-w-0 flex-1">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {candidates.map((member) => (
              <SelectItem key={member.userId} value={member.userId}>
                {member.name} · {roleName[member.role]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button
          disabled={choice === undefined}
          onClick={async () => {
            if (choice === undefined) return;
            const added = await channels.act(() =>
              window.zeke.addToChannel(
                entry.accountId,
                entry.workspace.id,
                channel.id,
                choice.userId,
              ),
            );
            if (added) {
              setChosen(null);
            } else {
              // A refusal can mean the list of people to add is out of date
              // (the person left the workspace, or their role changed).
              void members.act(() => window.zeke.refreshMembers());
            }
          }}
        >
          Add
        </Button>
      </div>
    );
  }

  return (
    <section aria-labelledby={titleId} className="flex flex-col gap-2 border-t pt-4">
      <h3 id={titleId} className="text-[13px]/4 font-medium">
        Add people
      </h3>
      {shown?.status === "unreachable" && shown.members.length > 0 ? (
        <p className="text-xs/[18px] text-muted-foreground">
          Zeke could not load the newest list of people in this workspace.
        </p>
      ) : null}
      {body}
    </section>
  );
}
