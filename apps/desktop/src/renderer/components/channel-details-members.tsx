import type { LiveViewEncoded } from "@zeke/shared";
import { canAddToChannel, canRemoveFromChannel } from "@zeke/shared/workspacePermissions";
import { useId, useMemo, useRef, useState } from "react";
import { isArchivedChannel } from "../lib/channelDirectory.ts";
import { externalCompanyOf } from "@zeke/shared/externalCompanies";
import { directoryPeople } from "../lib/membersDirectory.ts";
import { roleName } from "../lib/roles.ts";
import {
  type ChannelEntry,
  type ChannelPerson,
  type ChannelsController,
  channelsOf,
} from "../lib/useChannels.ts";
import { liveOf, presenceOf } from "../lib/useLive.ts";
import type { MembersController } from "../lib/useMembers.ts";
import { useMounted } from "../lib/useMounted.ts";
import type { WorkspacePageController } from "../lib/useWorkspacePage.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import {
  CandidatesProblem,
  candidatesOf,
  messageableIds,
  MessagePersonButton,
} from "./conversations.tsx";
import { PersonAvatar } from "./person-avatar.tsx";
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
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { SearchInput } from "./ui/search-input.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.tsx";

/**
 * The channel details drawer's Members tab: a search over the channel's
 * people (by name, email or role), Add people for whoever may add anyone
 * (never in an archived channel), and the people, each with their
 * presence dot when the live connection knows it, their role when it is
 * not plain member, a guest's company when their email names one,
 * "Message" for those the person may message, and Remove (after a
 * confirmation) for those the person may remove. The drawer loads the
 * people, the workspace's members and the people the person may message
 * when it opens.
 */
export function ChannelDetailsMembers({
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
  const [query, setQuery] = useState("");
  const list = useRef<HTMLUListElement>(null);
  const listShown = useMounted();
  // The Remove button that opened the confirmation, to give focus back to.
  const opener = useRef<HTMLElement | null>(null);
  const [removing, setRemoving] = useState<ChannelPerson | undefined>(undefined);
  const people = channelsOf(channels, entry)?.people;
  const shown = people?.channelId === channel.id ? people : undefined;

  if (shown === undefined || (shown.status === "loading" && shown.people.length === 0)) {
    return (
      <p role="status" className="text-detail text-muted-foreground">
        Loading the people in this channel…
      </p>
    );
  }

  const isArchived = isArchivedChannel(channel);
  const actor = {
    userId: entry.accountId,
    role: entry.workspace.role,
    isInChannel: channel.isInChannel,
    isCreator: channel.isCreator,
  };
  const matching = directoryPeople(shown.people, "all", query);

  return (
    <div className="flex flex-col gap-4">
      <SearchInput
        label="Search people"
        value={query}
        onValueChange={setQuery}
        onClear={() => setQuery("")}
      />
      {shown.status === "unreachable" ? (
        <div className="flex flex-wrap items-center gap-3">
          <p role="alert" className="text-detail">
            Zeke could not load the people in this channel.
          </p>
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
      {/* Whoever may add anyone may add a member: this asks whether they may add anyone at all. */}
      {canAddToChannel({ kind: "channel", actor, targetRole: "member", isArchived }) ? (
        <AddPeople
          entry={entry}
          channel={channel}
          inChannel={shown.people}
          channels={channels}
          members={members}
        />
      ) : null}
      {shown.people.length > 0 && matching.length === 0 ? (
        <p role="status" className="text-detail text-muted-foreground">
          Nobody in this channel matches “{query.trim()}”.
        </p>
      ) : null}
      {matching.length === 0 ? null : (
        <ul
          ref={list}
          tabIndex={-1}
          aria-label="People in this channel"
          className="flex flex-col divide-y divide-border outline-hidden"
        >
          {matching.map((person) => {
            const company = person.role === "guest" ? externalCompanyOf(person.email) : null;
            return (
              <li key={person.userId} className="flex items-center gap-2.5 py-2">
                <PersonAvatar
                  userId={person.userId}
                  name={person.name}
                  presence={presenceOf(shownLive, person.userId)}
                />
                <div className="min-w-0 flex-1">
                  <p className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate text-detail font-medium">{person.name}</span>
                    {person.isYou ? (
                      <span className="shrink-0 text-xs text-muted-foreground">You</span>
                    ) : null}
                    {person.role === "member" ? null : (
                      <Badge variant="tag" data-role-badge={person.role}>
                        {roleName[person.role]}
                      </Badge>
                    )}
                    {company === null ? null : (
                      <Badge variant="tag" data-company="" className="max-w-28 truncate">
                        <span className="truncate">{company}</span>
                      </Badge>
                    )}
                  </p>
                  <p className="truncate text-xs text-muted-foreground">{person.email}</p>
                </div>
                {!person.isYou && messageable.has(person.userId) ? (
                  <MessagePersonButton
                    entry={entry}
                    person={person}
                    channels={channels}
                    pages={pages}
                    listShown={listShown}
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
            );
          })}
        </ul>
      )}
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
 * Add. Those offered are the workspace's members not in the channel yet,
 * leaving out guests whose access ended and, unless the person is an owner
 * or admin, every guest (`canAddToChannel`). The list comes from the
 * members view, which the drawer loaded again when it opened; if it cannot
 * load, this says so and the people below stay.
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
  const isArchived = isArchivedChannel(channel);
  const candidates = (shown?.members ?? []).filter(
    (member) =>
      !member.accessEnded &&
      !inChannel.some((person) => person.userId === member.userId) &&
      canAddToChannel({ kind: "channel", actor, targetRole: member.role, isArchived }),
  );
  const choice = candidates.find((member) => member.userId === chosen);

  let body;
  if (shown === undefined || (shown.status === "loading" && shown.members.length === 0)) {
    body = (
      <p role="status" className="text-detail text-muted-foreground">
        Loading the people in this workspace…
      </p>
    );
  } else if (shown.status === "unreachable" && shown.members.length === 0) {
    body = (
      <p role="alert" className="text-detail">
        Zeke could not load the people in this workspace, so you cannot add anyone right now.
      </p>
    );
  } else if (candidates.length === 0) {
    body = (
      <p className="text-detail text-muted-foreground">
        Everyone you can add is already in this channel.
      </p>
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
    <section
      aria-labelledby={titleId}
      className="flex flex-col gap-2 rounded-lg border border-border p-3"
    >
      <h3 id={titleId} className="text-detail font-medium">
        Add people
      </h3>
      {shown?.status === "unreachable" && shown.members.length > 0 ? (
        <p className="text-xs text-muted-foreground">
          Zeke could not load the newest list of people in this workspace.
        </p>
      ) : null}
      {body}
    </section>
  );
}
