import type { MatchSlackPersonRequest, SlackMembersFilter, SlackPeopleShow } from "@zeke/shared";
import { useMemo, useRef, useState } from "react";
import { useAnnouncedLine } from "../lib/useAnnouncedLine.ts";
import type { MembersController } from "../lib/useMembers.ts";
import type { SlackController, SlackWorkspace } from "../lib/useSlack.ts";
import { useSlackTabLoads } from "../lib/useSlackTabLoads.ts";
import { CreatedInvite } from "./invite-links.tsx";
import { InitialAvatar } from "./person-avatar.tsx";
import { FailureLine } from "./slack-failure-line.tsx";
import { MatchDialog, matchWords } from "./slack-match-dialog.tsx";
import { notAllowedToSeePeople, ShowMore, useFocusAfterMore } from "./slack-people-pages.tsx";
import { Badge } from "./ui/badge.tsx";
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
import { StatusDot } from "./ui/status-dot.tsx";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "./ui/table.tsx";

type PeopleView = NonNullable<SlackWorkspace["people"]>;
type SlackPersonRow = PeopleView["people"][number];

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

/** What a Members tab with nobody to show says, by its filter, before any search. */
const noMembersWords: Record<SlackMembersFilter, string> = {
  all: "Zeke has not found any members in this Slack workspace yet.",
  inZeke: "No one in this Slack workspace is in Zeke yet.",
  invited: "No one in this Slack workspace has a Zeke invite waiting.",
  notInZeke: "Everyone in this Slack workspace is in Zeke or invited.",
};

/** An invite being made from a row: the person, and the link shown before it, if any. */
interface Inviting {
  readonly person: SlackPersonRow;
  /** The id of the link the members view held before this one: never shown as this one. */
  readonly before: string | undefined;
  readonly state: "making" | "done";
}

/**
 * Settings › Slack › Members: the connected Slack workspace's own full
 * members (no app, no one of another company, no guest or invitee, no one
 * deactivated: they still show in channels as before), for everyone but
 * guests, narrowed by the filter beside the search box (`filter`, which
 * the tabs row holds), with who each is in Zeke: "In Zeke" when matched to
 * a member, "Invited" while a Zeke invite link made from their row still
 * works, else "Not in Zeke". A server before tabs answers every person
 * (apps and other companies included, as 0.1.10 showed them), with no
 * filter. The main process holds the pages of the tab on screen only
 * (`view.people.show`), and this tab's loads are those of every paged tab
 * (`useSlackTabLoads`), with the next page on Show more, after which the
 * focus moves to the first new row. Owners and admins match a member by
 * hand ("Match", "Change") and make a single-use invite link for one not
 * in Zeke ("Invite to Zeke", shown in a dialog to copy); members see the
 * list without those. A match that failed says so under its row, with Try
 * again. Pictures are initials for now: the window never fetches one. The
 * page belongs to one workspace: Settings keys it by the workspace, so
 * another one starts afresh.
 *
 * A known limit: the match picker lists every member who can be matched,
 * with no search of its own, which a workspace of hundreds will want.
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
  members: MembersController;
  canMatch: boolean;
  /** Whether the person may make a member invite link (owners and admins). */
  canInvite: boolean;
  query: string;
  filter: SlackMembersFilter;
}) {
  // Just after a switch the view can still hold the Apps tab's pages.
  const people = view.people?.show.tab === "members" ? view.people : null;
  const show = useMemo(() => ({ tab: "members" as const, filter }), [filter]);
  const { accountId, workspaceId } = view;
  const [matching, setMatching] = useState<SlackPersonRow | undefined>(undefined);
  const [inviting, setInviting] = useState<Inviting | undefined>(undefined);
  // The row's button that opened the picker or the invite: it takes the
  // focus back when the dialog closes.
  const opener = useRef<HTMLElement | null>(null);
  const { act } = slack;
  const { searchAgain } = useSlackTabLoads({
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
  const matchAgain = (personId: string, choice: MatchSlackPersonRequest) =>
    void act(() => window.zeke.matchSlackPerson(accountId, workspaceId, personId, choice));
  const invite = async (person: SlackPersonRow, button: HTMLElement) => {
    opener.current = button;
    const before = members.view?.workspace?.createdInvite?.id;
    setInviting({ person, before, state: "making" });
    // The row turns Invited when the room's SlackChanged reloads the tab.
    await members.act(() =>
      window.zeke.createInvite(accountId, workspaceId, "member", null, person.id),
    );
    setInviting((current) =>
      current?.person.id === person.id ? { ...current, state: "done" } : current,
    );
  };

  return (
    <div className="flex flex-col gap-3.5">
      <MembersBody
        people={people}
        filter={filter}
        query={query}
        canMatch={canMatch}
        canInvite={canInvite}
        onMatch={(person, button) => {
          opener.current = button;
          setMatching(person);
        }}
        onInvite={(person, button) => void invite(person, button)}
        onMatchAgain={matchAgain}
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
 * The link "Invite to Zeke" made for a member in Slack, to copy once (the
 * members page's own `CreatedInvite`, which says it works once from the
 * link's own `forSlackPerson`), or why it could not be made: only
 * a link the members view holds that it did not hold before the press is
 * this one, since a refused create leaves the view as it was.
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
  onMatch,
  onInvite,
  onMatchAgain,
  onTryAgain,
  onMore,
}: {
  people: PeopleView | null;
  filter: SlackMembersFilter;
  query: string;
  canMatch: boolean;
  canInvite: boolean;
  onMatch: (person: SlackPersonRow, button: HTMLElement) => void;
  onInvite: (person: SlackPersonRow, button: HTMLElement) => void;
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
  const announceUnreachable = useAnnouncedLine(people?.status === "unreachable");

  if (people === null || (people.status === "loading" && people.people.length === 0)) {
    return (
      <p role="status" className="text-[13px]/[18px] text-muted-foreground">
        Loading members…
      </p>
    );
  }
  if (people.status === "unreachable" && people.people.length === 0) {
    return (
      <FailureLine
        text={
          people.refused ? notAllowedToSeePeople : "Zeke could not load the members from Slack."
        }
        announce={announceUnreachable}
        onTryAgain={onTryAgain}
      />
    );
  }
  if (people.people.length === 0) {
    return (
      <p className="text-[13px]/[18px] text-muted-foreground">
        {query.trim() === "" ? noMembersWords[filter] : "No member in Slack matches that."}
      </p>
    );
  }
  const failures = new Map(people.matchFailures.map((failure) => [failure.personId, failure]));
  const withActions = canMatch || canInvite;
  return (
    <div className="flex flex-col gap-3">
      {people.status === "unreachable" ? (
        <FailureLine
          text={
            people.refused
              ? notAllowedToSeePeople
              : "Zeke could not reach the server, so this may be out of date."
          }
          announce={announceUnreachable}
          onTryAgain={onTryAgain}
        />
      ) : null}
      <Table ref={tableRef}>
        <TableHeader>
          <TableRow>
            <TableHead scope="col">Member in Slack</TableHead>
            <TableHead scope="col" className="w-[240px]">
              In Zeke
            </TableHead>
            {withActions ? (
              <TableHead scope="col" className="w-[190px]">
                <span className="sr-only">Actions</span>
              </TableHead>
            ) : null}
          </TableRow>
        </TableHeader>
        <TableBody>
          {people.people.map((person) => (
            <PersonRows
              key={person.id}
              person={person}
              canMatch={canMatch}
              canInvite={canInvite}
              saving={people.matching.includes(person.id)}
              failure={failures.get(person.id)}
              onMatch={onMatch}
              onInvite={onInvite}
              onMatchAgain={onMatchAgain}
            />
          ))}
        </TableBody>
      </Table>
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

/** Where a member in Slack stands in Zeke: In Zeke, Invited, or Not in Zeke. */
function MemberState({ person }: { person: SlackPersonRow }) {
  if (person.match !== null) {
    const matched = `${person.match.name} · ${matchWords[person.match.how]}`;
    return (
      <span className="flex min-w-0 flex-col">
        <span className="flex items-center gap-1.5 text-[13px]/[18px]">
          <StatusDot variant="connected" />
          In Zeke
        </span>
        <span className="truncate text-xs/4 text-muted-foreground" title={matched}>
          {matched}
        </span>
      </span>
    );
  }
  if (person.invited === true) {
    return (
      <span className="flex min-w-0 flex-col">
        <span className="flex items-center gap-1.5 text-[13px]/[18px]">
          <StatusDot variant="working" />
          Invited
        </span>
        <span className="text-xs/4 text-muted-foreground">Invite link made</span>
      </span>
    );
  }
  return (
    <span className="flex min-w-0 flex-col">
      <span className="text-[13px]/[18px] text-muted-foreground">Not in Zeke</span>
      {person.pinned ? (
        <span className="text-xs/4 text-muted-foreground">Set by an admin</span>
      ) : null}
    </span>
  );
}

/** A member's row, and under it, when their match failed, why, with Try again. */
function PersonRows({
  person,
  canMatch,
  canInvite,
  saving,
  failure,
  onMatch,
  onInvite,
  onMatchAgain,
}: {
  person: SlackPersonRow;
  canMatch: boolean;
  canInvite: boolean;
  saving: boolean;
  failure: PeopleView["matchFailures"][number] | undefined;
  onMatch: (person: SlackPersonRow, button: HTMLElement) => void;
  onInvite: (person: SlackPersonRow, button: HTMLElement) => void;
  onMatchAgain: (personId: string, choice: MatchSlackPersonRequest) => void;
}) {
  // A server before tabs lists apps and other companies here too, as
  // 0.1.10 showed them: never matched or invited.
  const app = person.kind === "app";
  const matchable = !app && !person.external;
  const announceFailure = useAnnouncedLine(failure !== undefined);
  return (
    <>
      <TableRow data-person="" tabIndex={-1} className="h-[50px]">
        <TableCell>
          <div className="flex min-w-0 items-center gap-2.5">
            <InitialAvatar
              userId={app ? null : person.id}
              name={person.name}
              size="row"
              shape={app ? "square" : "circle"}
            />
            <span className="min-w-0 truncate text-sm/5 font-medium" title={person.name}>
              {person.name}
            </span>
            {person.company === null ? null : (
              <span className="min-w-0 truncate text-[13px]/[18px] text-muted-foreground">
                {person.company}
              </span>
            )}
            {app ? <Badge variant="tag">Slack app</Badge> : null}
          </div>
        </TableCell>
        <TableCell>
          <MemberState person={person} />
        </TableCell>
        {canMatch || canInvite ? (
          <TableCell className="text-right">
            <div className="flex items-center justify-end gap-3">
              {canInvite && matchable && person.match === null && person.invited !== true ? (
                <Button
                  variant="row-action"
                  size="inline"
                  aria-label={`Invite ${person.name} to Zeke`}
                  onClick={(event) => onInvite(person, event.currentTarget)}
                >
                  Invite to Zeke
                </Button>
              ) : null}
              {canMatch && matchable ? (
                <Button
                  variant="row-action"
                  size="inline"
                  aria-label={
                    person.match === null
                      ? `Match ${person.name}`
                      : `Change the match of ${person.name}`
                  }
                  // Not `disabled` while a match saves: the button keeps the
                  // focus the picker gave back to it.
                  aria-disabled={saving ? true : undefined}
                  onClick={(event) => {
                    if (!saving) onMatch(person, event.currentTarget);
                  }}
                >
                  {person.match === null ? "Match" : "Change"}
                </Button>
              ) : null}
            </div>
          </TableCell>
        ) : null}
      </TableRow>
      {failure === undefined ? null : (
        <TableRow className="border-t-0">
          <TableCell colSpan={canMatch || canInvite ? 3 : 2} className="pb-2">
            <FailureLine
              text={failure.notice}
              announce={announceFailure}
              onTryAgain={() => onMatchAgain(person.id, failure.choice)}
            />
          </TableCell>
        </TableRow>
      )}
    </>
  );
}
