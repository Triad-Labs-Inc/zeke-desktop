import type { MatchSlackPersonRequest, SlackMembersFilter, SlackPeopleShow } from "@zeke/shared";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  inviteGoneNotice,
  resendCancelledSuffix,
  slackPersonGoneNotice,
} from "../../memberNotices.ts";
import {
  effectiveSlackInviteRole,
  type SelectedSlackPerson,
  type SlackInviteRole,
  type SlackPeopleView,
  type SlackPersonRow,
} from "../lib/slackInvites.ts";
import type { MembersController, MembersPageController } from "../lib/useMembers.ts";
import type { SlackController, SlackWorkspace } from "../lib/useSlack.ts";
import { useSlackInviteSelection } from "../lib/useSlackInviteSelection.ts";
import { useSlackTabLoads } from "../lib/useSlackTabLoads.ts";
import { CreatedInvite } from "./invite-links.tsx";
import { Notice } from "./notice.tsx";
import { SlackCard, slackCardTableClass } from "./slack-card.tsx";
import { SlackPeopleEmptyState, SlackPeopleUnreachableBanner } from "./slack-invite-controls.tsx";
import { SlackInviteOutcomeSummary } from "./slack-invite-outcome.tsx";
import { MatchDialog } from "./slack-match-dialog.tsx";
import { SlackMemberRow } from "./slack-member-rows.tsx";
import { SlackMembersBulkBar } from "./slack-members-bulk-bar.tsx";
import { ShowMore, useFocusAfterMore } from "./slack-people-pages.tsx";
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
import { Table, TableBody, TableHead, TableHeader, TableRow } from "./ui/table.tsx";

/** The Members tab's filter choices in words (the order is `slackMembersFilters`). */
export const membersFilterWords: Record<SlackMembersFilter, string> = {
  all: "All",
  inZeke: "In Zeke",
  invited: "Invited",
  notInZeke: "Not in Zeke",
};

/** A people search's Members filter, if it has one. */
const membersFilterOf = (show: SlackPeopleShow) =>
  show.tab === "members" ? show.filter : undefined;

/** An invite link being made from a row: the person, and the link shown before it, if any. */
interface Inviting {
  readonly person: SlackPersonRow;
  /** The id of the link the members view held before this one: never shown as this one. */
  readonly before: string | undefined;
  readonly state: "making" | "done";
}

/**
 * Settings › Slack › Members: the connected Slack workspace's own active
 * members and Slack guests, for everyone but guests, narrowed by the filter
 * beside the search box, with who each is in Zeke ("In Zeke", "Invited", or
 * "Not in Zeke"). Owners and admins match members by hand, send single or
 * bulk email invites (with Member/Guest role choices and optional guest end
 * dates) when email invites are enabled, resend live email invites, or fall
 * back to copyable single-use invite links.
 */
export function SlackMembers({
  view,
  slack,
  members,
  canMatch,
  canInvite,
  query,
  filter,
}: {
  view: SlackWorkspace;
  slack: SlackController;
  members: MembersPageController;
  canMatch: boolean;
  /** Whether the person may invite people into the workspace (owners and admins). */
  canInvite: boolean;
  query: string;
  filter: SlackMembersFilter;
}) {
  // Just after a switch the view can still hold the Apps tab's pages.
  const people = view.people?.show.tab === "members" ? view.people : null;
  const show = useMemo(() => ({ tab: "members" as const, filter }), [filter]);
  const { accountId, workspaceId } = view;

  const membersWorkspace = members.view?.workspace;
  const ours =
    membersWorkspace != null &&
    membersWorkspace.accountId === accountId &&
    membersWorkspace.workspaceId === workspaceId
      ? membersWorkspace
      : undefined;
  const emailEnabled = ours?.emailEnabled === true;
  const canBulkEmail = canInvite && emailEnabled;

  const [matching, setMatching] = useState<SlackPersonRow | undefined>(undefined);
  const [inviting, setInviting] = useState<Inviting | undefined>(undefined);
  const [resentInviteIds, setResentInviteIds] = useState<ReadonlySet<string>>(() => new Set());
  const [resentPersonName, setResentPersonName] = useState<string | null>(null);
  const [actedOnResend, setActedOnResend] = useState(false);

  // The row's button that opened the picker or the invite: it takes the
  // focus back when the dialog closes.
  const opener = useRef<HTMLElement | null>(null);
  const { act } = slack;
  const { searchAgain, reloadNow } = useSlackTabLoads({
    slack,
    held: people !== null,
    heldQuery: people?.query,
    heldFilter: people?.show,
    query,
    filter: show,
    sameFilter: (one, other) =>
      one.tab === other.tab && membersFilterOf(one) === membersFilterOf(other),
    report: (shown) => window.zeke.reportSlackPeopleShown(accountId, workspaceId, shown),
    search: (asked) => window.zeke.searchSlackPeople(accountId, workspaceId, asked, show),
  });

  const selection = useSlackInviteSelection({
    accountId,
    workspaceId,
    people,
    filter,
    members,
    onReloadRoster: reloadNow,
  });

  const matchAgain = (personId: string, choice: MatchSlackPersonRequest) =>
    void act(() => window.zeke.matchSlackPerson(accountId, workspaceId, personId, choice));

  const copyInviteLink = async (
    person: SlackPersonRow,
    role: SlackInviteRole,
    button: HTMLElement,
  ) => {
    const resolvedEnd = selection.resolveCopyLinkEndDay(person.id, role);
    if (!resolvedEnd.ok) return;
    await selection.runExclusive(async () => {
      opener.current = button;
      const before = ours?.createdInvite?.id;
      setResentPersonName(null);
      setInviting({ person, before, state: "making" });
      const nextView = await members.actView(() =>
        window.zeke.createInvite(accountId, workspaceId, role, resolvedEnd.endDay, person.id),
      );
      if (
        nextView !== undefined &&
        nextView.notice === null &&
        nextView.workspace?.accountId === accountId &&
        nextView.workspace.workspaceId === workspaceId &&
        nextView.workspace.createdInvite != null &&
        nextView.workspace.createdInvite.id !== before
      ) {
        selection.deselect(person.id);
        selection.markRecentlyInvited([person.id]);
        searchAgain();
      } else if (nextView?.notice === slackPersonGoneNotice) {
        selection.deselect(person.id);
        searchAgain();
      }
      setInviting((current) =>
        current?.person.id === person.id ? { ...current, state: "done" } : current,
      );
    });
  };

  const resendRowInvite = async (person: SlackPersonRow) => {
    const inviteId = person.emailInviteId;
    if (inviteId == null || resentInviteIds.has(inviteId)) return;
    await selection.runExclusive(async () => {
      setResentPersonName(null);
      setActedOnResend(true);
      const nextView = await members.actView(() =>
        window.zeke.resendInvite(accountId, workspaceId, inviteId),
      );
      if (nextView !== undefined && nextView.notice === null) {
        setResentInviteIds((current) => new Set(current).add(inviteId));
        setResentPersonName(person.name);
      } else if (
        nextView?.notice === inviteGoneNotice ||
        nextView?.notice?.endsWith(resendCancelledSuffix) === true
      ) {
        // The server already revoked this invite id; lock it until the reload clears or replaces it.
        setResentInviteIds((current) => new Set(current).add(inviteId));
      }
      // Reload after every settled resend so the row reflects either the new id or Not in Zeke.
      searchAgain();
    });
  };

  const shownOutcome = selection.busy
    ? null
    : (selection.lastOutcome ??
      (selection.hasSubmitted ? null : (ours?.slackInviteOutcome ?? null)));

  const rowActionsRef = useRef({
    toggleSelected: selection.toggleSelected,
    changePersonRole: selection.changePersonRole,
    copyInviteLink,
    resendRowInvite,
    matchAgain,
    sendOne: selection.sendOne,
  });
  useLayoutEffect(() => {
    rowActionsRef.current = {
      toggleSelected: selection.toggleSelected,
      changePersonRole: selection.changePersonRole,
      copyInviteLink,
      resendRowInvite,
      matchAgain,
      sendOne: selection.sendOne,
    };
  });

  const handleToggleSelect = useCallback((person: SlackPersonRow, checked: boolean) => {
    rowActionsRef.current.toggleSelected(person, checked);
  }, []);
  const handleRoleChange = useCallback((personId: string, role: SlackInviteRole) => {
    rowActionsRef.current.changePersonRole(personId, role);
  }, []);
  const handleMatch = useCallback((person: SlackPersonRow, button: HTMLElement) => {
    opener.current = button;
    setMatching(person);
  }, []);
  const handleEmailInvite = useCallback((person: SlackPersonRow) => {
    setResentPersonName(null);
    void rowActionsRef.current.sendOne(person);
  }, []);
  const handleCopyInviteLink = useCallback(
    (person: SlackPersonRow, role: SlackInviteRole, button: HTMLElement) => {
      void rowActionsRef.current.copyInviteLink(person, role, button);
    },
    [],
  );
  const handleResend = useCallback((person: SlackPersonRow) => {
    void rowActionsRef.current.resendRowInvite(person);
  }, []);
  const handleMatchAgain = useCallback((personId: string, choice: MatchSlackPersonRequest) => {
    rowActionsRef.current.matchAgain(personId, choice);
  }, []);

  return (
    <div className="flex flex-col gap-3.5">
      {canBulkEmail ? (
        <SlackMembersBulkBar
          selectedCount={selection.effectiveSelected.size}
          selectedRole={selection.selectedRole}
          onRoleChange={selection.setSelectedRole}
          hasGuest={selection.hasSelectedGuest}
          endDay={selection.endDay}
          onEndDayChange={selection.setEndDay}
          validationError={selection.validationError}
          pending={selection.busy}
          onSend={() => {
            setResentPersonName(null);
            void selection.sendBatch();
          }}
          onClear={selection.clearSelection}
        />
      ) : null}
      {(selection.hasSubmitted || actedOnResend) && inviting === undefined ? (
        <Notice text={members.notice} />
      ) : null}
      {resentPersonName !== null ? (
        <p role="status" className="text-xs/[18px] text-muted-foreground">
          Sent a fresh invite to {resentPersonName}. The previous link no longer works.
        </p>
      ) : null}
      {shownOutcome !== null ? <SlackInviteOutcomeSummary outcome={shownOutcome} /> : null}
      <MembersBody
        people={people}
        filter={filter}
        query={query}
        canMatch={canMatch}
        canInvite={canInvite}
        emailEnabled={emailEnabled}
        selected={selection.effectiveSelected}
        atLimit={selection.atLimit}
        roles={selection.roles}
        busy={selection.busy}
        recentlyInvitedIds={selection.effectiveRecentlyInvited}
        resentInviteIds={resentInviteIds}
        onToggleSelect={handleToggleSelect}
        onRoleChange={handleRoleChange}
        onMatch={handleMatch}
        onEmailInvite={handleEmailInvite}
        onCopyInviteLink={handleCopyInviteLink}
        onResend={handleResend}
        onMatchAgain={handleMatchAgain}
        onTryAgain={searchAgain}
        onMore={() => void act(() => window.zeke.moreSlackPeople(accountId, workspaceId))}
      />
      <MatchDialog
        person={matching}
        view={view}
        slack={slack}
        members={members}
        opener={opener}
        onClose={() => setMatching(undefined)}
      />
      <InviteDialog
        inviting={inviting}
        view={view}
        members={members}
        opener={opener}
        onClose={() => setInviting(undefined)}
      />
    </div>
  );
}

/**
 * The link "Invite to Zeke" / "Copy link" made for a member in Slack, to copy
 * once (the Invite page's own `CreatedInvite`, which says it is single-use from
 * the link's own `forSlackPerson`), or why it could not be made: only a link
 * the members view holds that it did not hold before the press is this one,
 * since a refused create leaves the view as it was.
 */
function InviteDialog({
  inviting,
  view,
  members,
  opener,
  onClose,
}: {
  inviting: Inviting | undefined;
  view: SlackWorkspace;
  members: MembersController;
  opener: { readonly current: HTMLElement | null };
  onClose: () => void;
}) {
  const workspace = members.view?.workspace;
  const ours =
    workspace != null &&
    workspace.workspaceId === view.workspaceId &&
    workspace.accountId === view.accountId
      ? workspace
      : undefined;
  const created = ours?.createdInvite ?? null;
  const made = created !== null && created.id !== inviting?.before ? created : null;
  return (
    <Dialog
      open={inviting !== undefined}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        className="sm:max-w-md"
        finalFocus={() => (opener.current?.isConnected === true ? opener.current : undefined)}
      >
        {inviting === undefined ? null : (
          <>
            <DialogHeader>
              <DialogTitle>Invite {inviting.person.name} to Zeke</DialogTitle>
              <DialogDescription>
                Send them this link. Their row says Invited while it works, and In Zeke once they
                join with the email they use in Slack.
              </DialogDescription>
            </DialogHeader>
            {inviting.state === "making" ? (
              <p role="status" className="text-[13px]/[18px] text-muted-foreground">
                Making an invite link…
              </p>
            ) : ours !== undefined && made !== null ? (
              <CreatedInvite
                key={made.id}
                workspace={ours}
                created={made}
                members={members}
                onDone={onClose}
              />
            ) : (
              <>
                <p role="alert" className="text-[13px]/[18px]">
                  {/* Why, when the main process said: such as the person gone from the roster. */}
                  {members.view?.notice ?? "Zeke could not make an invite link."}
                </p>
                <DialogFooter>
                  <DialogClose render={<Button variant="outline" type="button" />}>
                    Close
                  </DialogClose>
                </DialogFooter>
              </>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

function MembersBody({
  people,
  filter,
  query,
  canMatch,
  canInvite,
  emailEnabled,
  selected,
  atLimit,
  roles,
  busy,
  recentlyInvitedIds,
  resentInviteIds,
  onToggleSelect,
  onRoleChange,
  onMatch,
  onEmailInvite,
  onCopyInviteLink,
  onResend,
  onMatchAgain,
  onTryAgain,
  onMore,
}: {
  people: SlackPeopleView | null;
  filter: SlackMembersFilter;
  query: string;
  canMatch: boolean;
  canInvite: boolean;
  emailEnabled: boolean;
  selected: ReadonlyMap<string, SelectedSlackPerson>;
  atLimit: boolean;
  roles: Readonly<Record<string, SlackInviteRole>>;
  busy: boolean;
  recentlyInvitedIds: ReadonlySet<string>;
  resentInviteIds: ReadonlySet<string>;
  onToggleSelect: (person: SlackPersonRow, checked: boolean) => void;
  onRoleChange: (personId: string, role: SlackInviteRole) => void;
  onMatch: (person: SlackPersonRow, button: HTMLElement) => void;
  onEmailInvite: (person: SlackPersonRow) => void;
  onCopyInviteLink: (person: SlackPersonRow, role: SlackInviteRole, button: HTMLElement) => void;
  onResend: (person: SlackPersonRow) => void;
  onMatchAgain: (personId: string, choice: MatchSlackPersonRequest) => void;
  onTryAgain: () => void;
  onMore: () => void;
}) {
  const tableRef = useRef<HTMLTableElement>(null);
  const focusFrom = useFocusAfterMore(
    tableRef,
    people?.people.length ?? 0,
    people?.loadingMore ?? false,
  );

  if (people === null || people.people.length === 0) {
    return (
      <SlackPeopleEmptyState
        people={people}
        filter={filter}
        query={query}
        onTryAgain={onTryAgain}
      />
    );
  }
  const failures = new Map(people.matchFailures.map((failure) => [failure.personId, failure]));
  const withActions = canMatch || canInvite;
  const showSelectColumn = canInvite && emailEnabled;
  return (
    <div className="flex flex-col gap-3">
      <SlackPeopleUnreachableBanner people={people} onTryAgain={onTryAgain} />
      <SlackCard as="div" data-slack-members-list="" className="gap-0 overflow-hidden p-0">
        <Table ref={tableRef} className={slackCardTableClass}>
          <TableHeader className="bg-sidebar/60">
            <TableRow>
              {showSelectColumn ? (
                <TableHead scope="col" className="w-9">
                  <span className="sr-only">Select</span>
                </TableHead>
              ) : null}
              <TableHead scope="col">Member in Slack</TableHead>
              <TableHead scope="col" className={showSelectColumn ? "w-[160px]" : "w-[240px]"}>
                In Zeke
              </TableHead>
              {withActions ? (
                <TableHead scope="col" className={showSelectColumn ? "w-[340px]" : "w-[210px]"}>
                  <span className="sr-only">Actions</span>
                </TableHead>
              ) : null}
            </TableRow>
          </TableHeader>
          <TableBody>
            {people.people.map((person) => (
              <SlackMemberRow
                key={person.id}
                person={person}
                canMatch={canMatch}
                canInvite={canInvite}
                emailEnabled={emailEnabled}
                showSelectColumn={showSelectColumn}
                isSelected={selected.has(person.id)}
                atLimit={atLimit}
                chosenRole={effectiveSlackInviteRole(person.id, person.isGuest === true, roles)}
                busy={busy}
                recentlyInvited={recentlyInvitedIds.has(person.id)}
                alreadyResent={
                  person.emailInviteId != null && resentInviteIds.has(person.emailInviteId)
                }
                saving={people.matching.includes(person.id)}
                failure={failures.get(person.id)}
                onToggleSelect={onToggleSelect}
                onRoleChange={onRoleChange}
                onMatch={onMatch}
                onEmailInvite={onEmailInvite}
                onCopyInviteLink={onCopyInviteLink}
                onResend={onResend}
                onMatchAgain={onMatchAgain}
              />
            ))}
          </TableBody>
        </Table>
      </SlackCard>
      {people.hasMore ? (
        <ShowMore
          loadingMore={people.loadingMore}
          loadingWords="Loading more members…"
          onMore={() => {
            focusFrom(people.people.length);
            onMore();
          }}
        />
      ) : null}
    </div>
  );
}
