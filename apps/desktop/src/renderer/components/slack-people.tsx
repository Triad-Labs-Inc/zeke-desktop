import type { MatchSlackPersonRequest } from "@zeke/shared";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { useAnnouncedLine } from "../lib/useAnnouncedLine.ts";
import type { MembersController } from "../lib/useMembers.ts";
import type { SlackController, SlackWorkspace } from "../lib/useSlack.ts";
import { InitialAvatar } from "./person-avatar.tsx";
import { FailureLine } from "./slack-failure-line.tsx";
import { MatchDialog, matchWords } from "./slack-match-dialog.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "./ui/table.tsx";

type PeopleView = NonNullable<SlackWorkspace["people"]>;
type SlackPersonRow = PeopleView["people"][number];

/**
 * What the tab says when the server refused the people for the person's
 * role (`refused`): the window owns the words, the view carries the fact.
 */
const notAllowedToSeePeople = "Only owners, admins and members can see the people from Slack.";

/** How long typing pauses before the search goes to the server. */
const searchPauseMillis = 250;

/**
 * Settings › Slack › People: the people Zeke read from Slack and who each
 * is in Zeke, for everyone but guests. The main process holds the pages
 * loaded for one search only while this tab is on screen (it is told so on
 * mount and unmount, `reportSlackPeopleShown`); this asks for the first
 * page whenever it holds none and no request is out, and after a pause in
 * typing (the search box is the tabs row's, so `query` comes from there),
 * and for the next on Show more, after which the focus moves to the first
 * new row. Owners and admins match a person by hand ("Match", "Change");
 * members see the list without that column, and a match that failed says
 * so under its row, with Try again. Pictures are initials for now: the
 * window never fetches one. The page belongs to one workspace: Settings
 * keys it by the workspace, so another one starts afresh.
 *
 * A known limit: the match picker lists every member who can be matched,
 * with no search of its own, which a workspace of hundreds will want.
 */
export function SlackPeople({
  view,
  slack,
  members,
  canMatch,
  query,
}: {
  view: SlackWorkspace;
  slack: SlackController;
  members: MembersController;
  canMatch: boolean;
  query: string;
}) {
  const people = view.people;
  const { accountId, workspaceId } = view;
  const [matching, setMatching] = useState<SlackPersonRow | undefined>(undefined);
  // The row's Match or Change button that opened the picker: it takes the
  // focus back when the picker closes, saved or not.
  const opener = useRef<HTMLElement | null>(null);
  const lastAsked = useRef<string | undefined>(people === null ? undefined : people.query);
  const { act } = slack;
  const noPeople = people === null;

  // The main process holds the People tab only while it is on screen.
  useEffect(() => {
    void act(() => window.zeke.reportSlackPeopleShown(accountId, workspaceId, true));
    return () => {
      window.zeke.reportSlackPeopleShown(accountId, workspaceId, false).catch((error: unknown) => {
        console.error("Could not say the Slack People tab closed", error);
      });
    };
  }, [act, accountId, workspaceId]);

  // No people held and no request out (the tab opened, or the main process
  // dropped them): ask at once for the search in the box, read when asked.
  // An ask that cannot start yet (no session, the workspace not on screen)
  // is kept by the main process, which starts it once it can
  // (`startWantedPeopleLoad`); a failure shows with Try again instead.
  const askNow = useEffectEvent(() => {
    lastAsked.current = query;
    void act(() => window.zeke.searchSlackPeople(accountId, workspaceId, query));
  });
  useEffect(() => {
    if (noPeople) {
      askNow();
    }
  }, [noPeople]);

  // Each search after a pause in typing.
  useEffect(() => {
    if (noPeople || lastAsked.current === query) {
      return undefined;
    }
    const timer = setTimeout(() => {
      lastAsked.current = query;
      void act(() => window.zeke.searchSlackPeople(accountId, workspaceId, query));
    }, searchPauseMillis);
    return () => clearTimeout(timer);
  }, [noPeople, act, accountId, workspaceId, query]);

  const searchAgain = () => {
    lastAsked.current = query;
    void act(() => window.zeke.searchSlackPeople(accountId, workspaceId, query));
  };
  const matchAgain = (personId: string, choice: MatchSlackPersonRequest) =>
    void act(() => window.zeke.matchSlackPerson(accountId, workspaceId, personId, choice));

  return (
    <div className="flex flex-col gap-3.5">
      <PeopleBody
        people={people}
        query={query}
        canMatch={canMatch}
        onMatch={(person, button) => {
          opener.current = button;
          setMatching(person);
        }}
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
    </div>
  );
}

function PeopleBody({
  people,
  query,
  canMatch,
  onMatch,
  onMatchAgain,
  onTryAgain,
  onMore,
}: {
  people: PeopleView | null;
  query: string;
  canMatch: boolean;
  onMatch: (person: SlackPersonRow, button: HTMLElement) => void;
  onMatchAgain: (personId: string, choice: MatchSlackPersonRequest) => void;
  onTryAgain: () => void;
  onMore: () => void;
}) {
  const tableRef = useRef<HTMLTableElement>(null);
  // How many rows were shown when Show more was pressed: the first row
  // after them takes the focus once its page is in.
  const focusFrom = useRef<number | null>(null);
  const rowCount = people?.people.length ?? 0;
  const loadingMore = people?.loadingMore ?? false;
  const announceUnreachable = useAnnouncedLine(people?.status === "unreachable");
  useLayoutEffect(() => {
    const from = focusFrom.current;
    if (from === null) {
      return;
    }
    if (rowCount > from) {
      focusFrom.current = null;
      tableRef.current?.querySelectorAll<HTMLElement>("tbody tr[data-person]")[from]?.focus();
    } else if (!loadingMore) {
      // The page failed or added no one: the focus stays on Show more.
      focusFrom.current = null;
    }
  }, [rowCount, loadingMore]);

  if (people === null || (people.status === "loading" && people.people.length === 0)) {
    return (
      <p role="status" className="text-[13px]/[18px] text-muted-foreground">
        Loading people…
      </p>
    );
  }
  if (people.status === "unreachable" && people.people.length === 0) {
    return (
      <FailureLine
        text={people.refused ? notAllowedToSeePeople : "Zeke could not load the people from Slack."}
        announce={announceUnreachable}
        onTryAgain={onTryAgain}
      />
    );
  }
  if (people.people.length === 0) {
    return (
      <p className="text-[13px]/[18px] text-muted-foreground">
        {query.trim() === ""
          ? "Zeke has not found anyone in Slack yet."
          : "No one in Slack matches that."}
      </p>
    );
  }
  const failures = new Map(people.matchFailures.map((failure) => [failure.personId, failure]));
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
            <TableHead scope="col">Person in Slack</TableHead>
            <TableHead scope="col" className="w-[170px]">
              In Zeke
            </TableHead>
            {canMatch ? (
              <TableHead scope="col" className="w-16">
                <span className="sr-only">Match</span>
              </TableHead>
            ) : null}
          </TableRow>
        </TableHeader>
        <TableBody>
          {people.people.map((person) => {
            const failure = failures.get(person.id);
            return (
              <PersonRows
                key={person.id}
                person={person}
                canMatch={canMatch}
                saving={people.matching.includes(person.id)}
                failure={failure}
                onMatch={onMatch}
                onMatchAgain={onMatchAgain}
              />
            );
          })}
        </TableBody>
      </Table>
      {people.hasMore ? (
        <div className="flex items-center gap-3">
          <Button
            variant="outline"
            // Not `disabled` while the page loads: the button keeps the focus.
            aria-disabled={people.loadingMore ? true : undefined}
            onClick={() => {
              if (people.loadingMore) return;
              focusFrom.current = people.people.length;
              onMore();
            }}
          >
            Show more
          </Button>
          {people.loadingMore ? (
            <p role="status" className="text-[13px]/[18px] text-muted-foreground">
              Loading more people…
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** A person's row, and under it, when their match failed, why, with Try again. */
function PersonRows({
  person,
  canMatch,
  saving,
  failure,
  onMatch,
  onMatchAgain,
}: {
  person: SlackPersonRow;
  canMatch: boolean;
  saving: boolean;
  failure: PeopleView["matchFailures"][number] | undefined;
  onMatch: (person: SlackPersonRow, button: HTMLElement) => void;
  onMatchAgain: (personId: string, choice: MatchSlackPersonRequest) => void;
}) {
  const matchable = person.kind === "person" && !person.external;
  const app = person.kind === "app";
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
            <span className="min-w-0 truncate text-sm/5 font-medium">{person.name}</span>
            {person.company === null ? null : (
              <span className="min-w-0 truncate text-[13px]/[18px] text-muted-foreground">
                {person.company}
              </span>
            )}
            {app ? <Badge variant="tag">Slack app</Badge> : null}
          </div>
        </TableCell>
        <TableCell>
          {person.match === null ? (
            <span className="flex min-w-0 flex-col">
              <span className="text-[13px]/[18px] text-muted-foreground">Not in Zeke</span>
              {person.pinned ? (
                <span className="text-xs/4 text-muted-foreground">Set by an admin</span>
              ) : null}
            </span>
          ) : (
            <span className="flex min-w-0 flex-col">
              <span className="truncate text-[13px]/[18px]">{person.match.name}</span>
              <span className="text-xs/4 text-muted-foreground">
                {matchWords[person.match.how]}
              </span>
            </span>
          )}
        </TableCell>
        {canMatch ? (
          <TableCell className="text-right">
            {matchable ? (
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
          </TableCell>
        ) : null}
      </TableRow>
      {failure === undefined ? null : (
        <TableRow className="border-t-0">
          <TableCell colSpan={canMatch ? 3 : 2} className="pb-2">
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
