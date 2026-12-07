import type { SlackPeopleShow } from "@zeke/shared";
import { inviteLifetimeDays } from "@zeke/shared/desktopInvites";
import { maxEmailInvitesPerBatch } from "@zeke/shared/inviteEmails";
import { slackPeopleQueryMaxLength } from "@zeke/shared/slackPeopleLimits";
import { useState } from "react";
import { effectiveSlackInviteRole } from "../lib/slackInvites.ts";
import type { MembersPageController, WorkspaceMembers } from "../lib/useMembers.ts";
import type { SlackController, SlackWorkspace } from "../lib/useSlack.ts";
import { useSlackInviteSelection } from "../lib/useSlackInviteSelection.ts";
import { useSlackTabLoads } from "../lib/useSlackTabLoads.ts";
import { GuestEndDateField } from "./guest-end-date.tsx";
import { Notice } from "./notice.tsx";
import { InitialAvatar } from "./person-avatar.tsx";
import {
  SlackInviteRoleSelect,
  SlackPeopleEmptyState,
  SlackPeopleUnreachableBanner,
} from "./slack-invite-controls.tsx";
import { SlackInviteOutcomeSummary } from "./slack-invite-outcome.tsx";
import { ShowMore } from "./slack-people-pages.tsx";
import { Badge } from "./ui/badge.tsx";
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
  DialogTrigger,
} from "./ui/dialog.tsx";
import { SearchInput } from "./ui/search-input.tsx";

const notInZekeShow: SlackPeopleShow = { tab: "members", filter: "notInZeke" };

const sameNotInZekeShow = (one: SlackPeopleShow, other: SlackPeopleShow) =>
  one.tab === "members" && other.tab === "members" && one.filter === other.filter;

/**
 * Trigger button and modal dialog on the Invite page (`invite-hub.tsx`) for inviting
 * people from the connected Slack workspace who are not in Zeke yet. Hidden
 * when email invites are off and closed; if email invites turn off while open,
 * unmounts the roster body (stopping Slack people loads) and shows one quiet
 * sentence until closed.
 *
 * Given `open` and `onOpenChange`, the caller owns whether it is open and
 * shows its own button (#general's Slack strip): no trigger renders then.
 */
type InviteFromSlackDialogProps = {
  workspace: WorkspaceMembers;
  slackWorkspace: SlackWorkspace;
  slack: SlackController;
  members: MembersPageController;
} & (
  | { open?: undefined; onOpenChange?: undefined }
  | { open: boolean; onOpenChange: (open: boolean) => void }
);

export function InviteFromSlackDialog({
  workspace,
  slackWorkspace,
  slack,
  members,
  open: openFromCaller,
  onOpenChange,
}: InviteFromSlackDialogProps) {
  const [ownOpen, setOwnOpen] = useState(false);
  const controlled = openFromCaller !== undefined;
  const open = openFromCaller ?? ownOpen;
  const setOpen = onOpenChange ?? setOwnOpen;
  const emailEnabled = workspace.emailEnabled === true;

  if (!emailEnabled && !open) {
    return null;
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      {emailEnabled && !controlled ? (
        <DialogTrigger render={<Button type="button" variant="outline" />}>
          Invite from Slack
        </DialogTrigger>
      ) : null}
      <DialogContent className="sm:max-w-xl">
        {!open ? null : !emailEnabled ? (
          <>
            <DialogHeader>
              <DialogTitle>Invite from Slack</DialogTitle>
              <DialogDescription>
                Email invites are not set up on this server. Use an invite link instead.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <DialogClose render={<Button variant="outline" type="button" />}>Close</DialogClose>
            </DialogFooter>
          </>
        ) : (
          <InviteFromSlackDialogBody
            workspace={workspace}
            slackWorkspace={slackWorkspace}
            slack={slack}
            members={members}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function InviteFromSlackDialogBody({
  workspace,
  slackWorkspace,
  slack,
  members,
}: {
  workspace: WorkspaceMembers;
  slackWorkspace: SlackWorkspace;
  slack: SlackController;
  members: MembersPageController;
}) {
  const { accountId, workspaceId } = workspace;

  const people =
    slackWorkspace.people?.show.tab === "members" &&
    slackWorkspace.people.show.filter === "notInZeke"
      ? slackWorkspace.people
      : null;

  const [query, setQuery] = useState("");
  const { act } = slack;
  const { searchAgain, reloadNow } = useSlackTabLoads({
    slack,
    held: people !== null,
    heldQuery: people?.query,
    heldFilter: people?.show,
    query,
    filter: notInZekeShow,
    sameFilter: sameNotInZekeShow,
    report: (shown) => window.zeke.reportSlackPeopleShown(accountId, workspaceId, shown),
    search: (asked) => window.zeke.searchSlackPeople(accountId, workspaceId, asked, notInZekeShow),
  });

  const selection = useSlackInviteSelection({
    accountId,
    workspaceId,
    people,
    filter: "notInZeke",
    members,
    onReloadRoster: reloadNow,
  });

  return (
    <>
      <DialogHeader>
        <DialogTitle>Invite from Slack</DialogTitle>
        <DialogDescription>
          Choose people from Slack who are not in Zeke yet. Each gets a single-use link by email
          that stops working {inviteLifetimeDays} days after it is sent.
        </DialogDescription>
      </DialogHeader>

      <div className="flex flex-col gap-3">
        <SearchInput
          label="Search Slack members"
          placeholder="Search Slack members"
          value={query}
          onValueChange={setQuery}
          maxLength={slackPeopleQueryMaxLength}
        />

        {people === null || people.people.length === 0 ? (
          <SlackPeopleEmptyState
            people={people}
            filter="notInZeke"
            query={query}
            onTryAgain={searchAgain}
            padded
          />
        ) : (
          <div className="flex flex-col gap-2">
            <SlackPeopleUnreachableBanner people={people} onTryAgain={searchAgain} />
            <ul
              aria-label="Slack members not in Zeke"
              className="max-h-72 divide-y overflow-y-auto rounded-md border"
            >
              {people.people.map((person) => {
                const isSelected = selection.effectiveSelected.has(person.id);
                const recentlyInvited = selection.effectiveRecentlyInvited.has(person.id);
                const hasEmail = person.hasEmail === true;
                const rowLocked = selection.busy || recentlyInvited;
                const chosenRole = effectiveSlackInviteRole(
                  person.id,
                  person.isGuest === true,
                  selection.roles,
                );
                return (
                  <li key={person.id} className="flex items-center justify-between gap-3 px-3 py-2">
                    <div className="flex min-w-0 flex-1 items-center gap-2.5">
                      <Checkbox
                        aria-label={`Select ${person.name}`}
                        checked={isSelected}
                        disabled={!hasEmail || rowLocked || (!isSelected && selection.atLimit)}
                        onCheckedChange={(checked) =>
                          selection.toggleSelected(person, checked === true)
                        }
                      />
                      <InitialAvatar userId={person.id} name={person.name} size="row" />
                      <span className="min-w-0 truncate text-sm/5 font-medium" title={person.name}>
                        {person.name}
                      </span>
                      {person.isGuest === true ? <Badge variant="tag">Guest</Badge> : null}
                    </div>
                    <div className="shrink-0">
                      {!hasEmail ? (
                        <span className="text-xs/[18px] text-muted-foreground">
                          No email in Slack
                        </span>
                      ) : (
                        <SlackInviteRoleSelect
                          personName={person.name}
                          value={chosenRole}
                          disabled={rowLocked}
                          onChange={(next) => selection.changePersonRole(person.id, next)}
                        />
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
            {people.hasMore ? (
              <ShowMore
                loadingMore={people.loadingMore}
                loadingWords="Loading more members…"
                onMore={() => void act(() => window.zeke.moreSlackPeople(accountId, workspaceId))}
              />
            ) : null}
          </div>
        )}

        {selection.hasSelectedGuest ? (
          <GuestEndDateField
            value={selection.endDay}
            disabled={selection.busy}
            onChange={selection.setEndDay}
          />
        ) : null}

        {selection.validationError === null ? null : (
          <p role="alert" className="text-xs/[18px] text-destructive">
            {selection.validationError}
          </p>
        )}
        {selection.hasSubmitted && !selection.busy ? <Notice text={members.notice} /> : null}
        {selection.lastOutcome !== null ? (
          <SlackInviteOutcomeSummary outcome={selection.lastOutcome} />
        ) : null}
      </div>

      <DialogFooter className="sm:items-center">
        {selection.effectiveSelected.size > 0 ? (
          <span className="text-[13px]/[18px] text-muted-foreground tabular-nums sm:mr-auto">
            {selection.effectiveSelected.size} selected
            {selection.atLimit ? ` (max ${maxEmailInvitesPerBatch})` : ""}
          </span>
        ) : null}
        <DialogClose render={<Button variant="outline" type="button" />}>Close</DialogClose>
        <Button
          type="button"
          disabled={selection.busy || selection.effectiveSelected.size === 0}
          onClick={() => void selection.sendBatch()}
        >
          Send invites
        </Button>
      </DialogFooter>
    </>
  );
}
