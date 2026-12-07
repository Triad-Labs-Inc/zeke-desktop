import type { GrantableRole, LiveViewEncoded, MessagesViewEncoded } from "@zeke/shared";
import {
  canChangeMemberRole,
  canInvitePeople,
  canLeaveWorkspace,
  canRemoveMember,
  canSetGuestAccessEnd,
  grantableRoles,
} from "@zeke/shared/workspacePermissions";
import { PlusIcon } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { formatDay } from "../lib/days.ts";
import { externalCompanyOf } from "../lib/externalCompany.ts";
import {
  directoryPeople,
  type RoleFilter,
  roleFilterCounts,
  roleFilterPlurals,
  roleFilters,
  roleFilterTitles,
} from "../lib/membersDirectory.ts";
import { roleName } from "../lib/roles.ts";
import { leaveUnsentWarning, unsentCountOf } from "../lib/sendQueueLine.ts";
import { type ChannelsController, channelsOf } from "../lib/useChannels.ts";
import { liveOf, type Presence, presenceOf } from "../lib/useLive.ts";
import {
  type Member,
  type MembersController,
  membersOf,
  type MembersPageController,
  type WorkspaceMembers,
} from "../lib/useMembers.ts";
import type { WorkspacePageController } from "../lib/useWorkspacePage.ts";
import { cn } from "../lib/utils.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import {
  CandidatesProblem,
  candidatesOf,
  MessagePersonButton,
  messageableIds,
} from "./conversations.tsx";
import { AccessEndButton, LeaveWorkspace, RemoveMemberButton } from "./member-actions.tsx";
import {
  CouldNotLoadPeople,
  LoadingPeople,
  PeoplePage,
  peopleCountLine,
} from "./people-status.tsx";
import { PersonAvatar } from "./person-avatar.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { SearchInput } from "./ui/search-input.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.tsx";
import { Toggle } from "./ui/toggle.tsx";

/** What the Members page and its directory are given. */
interface MembersPageProps {
  entry: AccountWorkspace;
  members: MembersPageController;
  channels: ChannelsController;
  pages: WorkspacePageController;
  live: LiveViewEncoded | undefined;
  /** The counts of unsent messages: leaving the workspace deletes its own. */
  unsentCounts: MessagesViewEncoded["unsentCounts"] | undefined;
  /** Whether Zeke could not read this account's unsent messages (`uncheckedAccounts`). */
  unsentUnchecked: boolean;
}

/**
 * The Members page of the selected workspace: a header with how many people
 * and, for whoever may invite, "Invite people" (the Invite page,
 * `invite-hub.tsx`); then the directory below.
 */
export function MembersPage({ notices, ...props }: MembersPageProps & { notices: ReactNode }) {
  const { entry, members, pages } = props;
  return (
    <PeoplePage
      title="Members"
      meta={peopleCountLine(membersOf(members, entry)?.members.length)}
      action={
        canInvitePeople(entry.workspace.role) ? (
          <Button
            variant="outline"
            size="md"
            className="ml-auto"
            onClick={() => pages.go("invite")}
          >
            <PlusIcon aria-hidden="true" />
            Invite people
          </Button>
        ) : undefined
      }
      notices={notices}
    >
      <MembersDirectory {...props} />
    </PeoplePage>
  );
}

/**
 * The workspace's people, found by a role pill and a search
 * (`membersDirectory.ts`), each with their presence dot when the live
 * connection knows it, "Message" for those the person may message, and the
 * controls their role allows; then Leave workspace. Who may be messaged
 * comes from the channels view's `candidates`, loaded when the page opens
 * if the window has none.
 *
 * It draws the members view only when that view is about the workspace on
 * screen, so a view the main process has not replaced yet (just after a
 * change of selection) never shows another workspace's people. Buttons are
 * chosen with `workspacePermissions.ts`, the person's own row being the
 * actor; the server decides, and a refusal comes back as the notice.
 */
function MembersDirectory({
  entry,
  members,
  channels,
  pages,
  live,
  unsentCounts,
  unsentUnchecked,
}: MembersPageProps) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<RoleFilter>("all");
  const shownLive = liveOf(live, entry);
  const candidates = candidatesOf(channels, entry);
  const messageable = useMemo(() => messageableIds(candidates), [candidates]);
  const channelsShown = channelsOf(channels, entry) !== undefined;
  const needsCandidates = channelsShown && candidates === null;
  // When the page opens on a workspace, or the channels view about it
  // arrives without the people the person may message.
  const { act } = channels;
  const accountId = entry.accountId;
  const workspaceId = entry.workspace.id;
  useEffect(() => {
    if (needsCandidates) {
      void act(() => window.zeke.loadConversationCandidates(accountId, workspaceId));
    }
  }, [needsCandidates, act, accountId, workspaceId]);
  const shown = membersOf(members, entry);

  if (shown === undefined || (shown.status === "loading" && shown.members.length === 0)) {
    return <LoadingPeople />;
  }

  const you = shown.members.find((member) => member.isYou);
  const counts = roleFilterCounts(shown.members);
  const matching = directoryPeople(shown.members, filter, query);
  const clearFilters = () => {
    setQuery("");
    setFilter("all");
  };
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-3">
        <SearchInput
          label="Search people"
          value={query}
          onValueChange={setQuery}
          onClear={() => setQuery("")}
          className="w-full"
        />
        <div role="group" aria-label="Filter by role" className="flex flex-wrap gap-1.5">
          {roleFilters.map((value) => (
            <Toggle
              key={value}
              pressed={filter === value}
              onPressedChange={() => setFilter(value)}
              className="h-7 rounded-full border border-border px-3 text-muted-foreground data-pressed:border-transparent data-pressed:bg-sidebar-accent data-pressed:text-foreground"
            >
              {roleFilterTitles[value]}
              <span aria-hidden="true" className="font-normal text-muted-foreground tabular-nums">
                {counts[value]}
              </span>
              <span className="sr-only"> ({counts[value]})</span>
            </Toggle>
          ))}
        </div>
      </div>
      {shown.status === "unreachable" ? <CouldNotLoadPeople members={members} /> : null}
      <CandidatesProblem entry={entry} channels={channels} />
      {shown.members.length > 0 && matching.length === 0 ? (
        <div className="flex flex-col items-center gap-3 rounded-md border border-border px-6 py-8">
          <p role="status" className="text-center text-sm/5 text-muted-foreground">
            {query.trim() === ""
              ? `No ${roleFilterPlurals[filter]} in this workspace.`
              : `Nobody matches “${query.trim()}”.`}
          </p>
          <Button variant="outline" onClick={clearFilters}>
            Clear filters
          </Button>
        </div>
      ) : null}
      {matching.length === 0 ? null : (
        <ul
          aria-label="People"
          className="flex flex-col divide-y divide-border rounded-md border border-border bg-background"
        >
          {matching.map((member) => (
            <MemberRow
              key={member.userId}
              member={member}
              presence={presenceOf(shownLive, member.userId)}
              you={you}
              workspace={shown}
              workspaceName={entry.workspace.name}
              members={members}
              messageButton={
                !member.isYou && messageable.has(member.userId) ? (
                  <MessagePersonButton
                    entry={entry}
                    person={member}
                    channels={channels}
                    pages={pages}
                  />
                ) : null
              }
            />
          ))}
        </ul>
      )}

      {you !== undefined && canLeaveWorkspace(you.role) ? (
        <LeaveWorkspace
          workspace={shown}
          workspaceName={entry.workspace.name}
          members={members}
          warning={leaveUnsentWarning(
            unsentCountOf(unsentCounts, entry.accountId, entry.workspace.id),
            unsentUnchecked,
          )}
        />
      ) : null}
    </div>
  );
}

/** "Access ends 12 Dec 2026" or "Access ended …" for a guest with an end date. */
function accessLine(member: Member) {
  if (member.accessEndsAt === null) {
    return null;
  }
  const day = formatDay(member.accessEndsAt);
  return member.accessEnded ? `Access ended ${day}` : `Access ends ${day}`;
}

function MemberRow({
  member,
  presence,
  you,
  workspace,
  workspaceName,
  members,
  messageButton,
}: {
  member: Member;
  presence: Presence | undefined;
  you: Member | undefined;
  workspace: WorkspaceMembers;
  workspaceName: string;
  members: MembersController;
  /** "Message", when the person may message this member. */
  messageButton: ReactNode;
}) {
  const target = { userId: member.userId, role: member.role };
  const actor = you === undefined ? undefined : { userId: you.userId, role: you.role };
  // The roles offered: the current one, and those this actor may give.
  const roleChoices =
    actor === undefined
      ? []
      : grantableRoles.filter(
          (role) => role === member.role || canChangeMemberRole({ actor, target, newRole: role }),
        );
  const canChangeRole = roleChoices.some((role) => role !== member.role);
  const canRemove = actor !== undefined && canRemoveMember({ actor, target });
  const canSetEnd = actor !== undefined && canSetGuestAccessEnd({ actor, target });
  const access = accessLine(member);
  const company = member.role === "guest" ? externalCompanyOf(member.email) : null;

  return (
    <li className="flex items-center gap-3 px-4 py-2.5">
      <PersonAvatar userId={member.userId} name={member.name} presence={presence} />
      <div className="min-w-0 flex-1">
        <p className="flex min-w-0 items-center gap-1.5">
          <span className="truncate font-medium">{member.name}</span>
          {member.isYou ? (
            <Badge variant="tag" data-you="">
              You
            </Badge>
          ) : null}
          {member.role === "guest" ? (
            <Badge variant="tag" data-role-badge="guest">
              Guest
            </Badge>
          ) : null}
          {company === null ? null : (
            <Badge variant="tag" data-company="" className="max-w-36">
              <span className="truncate">{company}</span>
            </Badge>
          )}
        </p>
        <p className="truncate text-xs/[18px] text-muted-foreground">{member.email}</p>
        {access === null ? null : (
          <p
            className={cn(
              "text-xs/[18px]",
              member.accessEnded ? "text-destructive" : "text-muted-foreground",
            )}
          >
            {access}
          </p>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {messageButton}
        {canSetEnd ? (
          <AccessEndButton
            member={member}
            workspace={workspace}
            workspaceName={workspaceName}
            members={members}
          />
        ) : null}
        {canRemove ? (
          <RemoveMemberButton
            member={member}
            workspace={workspace}
            workspaceName={workspaceName}
            members={members}
          />
        ) : null}
        {canChangeRole ? (
          <RoleSelect
            key={member.role}
            member={member}
            choices={roleChoices}
            workspace={workspace}
            members={members}
          />
        ) : (
          <span className="flex w-24 justify-start px-2.5">
            {member.role === "owner" ? (
              <Badge variant="tag" data-role-badge="owner">
                Owner
              </Badge>
            ) : (
              <span className="text-[13px]/4 text-muted-foreground">{roleName[member.role]}</span>
            )}
          </span>
        )}
      </div>
    </li>
  );
}

/**
 * A person's role, changed in place. While the change is on its way the
 * picker shows the role chosen and takes no other; a refusal puts the
 * person's role back (the members notice says why).
 */
function RoleSelect({
  member,
  choices,
  workspace,
  members,
}: {
  member: Member;
  choices: ReadonlyArray<GrantableRole>;
  workspace: WorkspaceMembers;
  members: MembersController;
}) {
  const [pending, setPending] = useState<GrantableRole | null>(null);
  const change = async (chosen: GrantableRole) => {
    setPending(chosen);
    try {
      await members.act(() =>
        window.zeke.changeMemberRole(
          workspace.accountId,
          workspace.workspaceId,
          member.userId,
          chosen,
        ),
      );
    } finally {
      setPending(null);
    }
  };
  return (
    <Select
      value={pending ?? member.role}
      disabled={pending !== null}
      onValueChange={(role) => {
        const chosen = choices.find((candidate) => candidate === role);
        if (chosen === undefined || chosen === member.role || pending !== null) return;
        void change(chosen);
      }}
    >
      <SelectTrigger
        size="sm"
        aria-label={`Role of ${member.name}`}
        aria-busy={pending !== null}
        className="w-24"
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {choices.map((role) => (
          <SelectItem key={role} value={role}>
            {roleName[role]}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
