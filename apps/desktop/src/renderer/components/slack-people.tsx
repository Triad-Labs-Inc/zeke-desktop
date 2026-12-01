import type { SlackMatchKind } from "@zeke/shared";
import { type FormEvent, type RefObject, useEffect, useId, useRef, useState } from "react";
import type { MembersController } from "../lib/useMembers.ts";
import type { SlackController, SlackWorkspace } from "../lib/useSlack.ts";
import { InitialAvatar } from "./person-avatar.tsx";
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
import { RadioGroup, RadioGroupItem } from "./ui/radio-group.tsx";

type PeopleView = NonNullable<SlackWorkspace["people"]>;
type SlackPersonRow = PeopleView["people"][number];

/** How long typing pauses before the search goes to the server. */
const searchPauseMillis = 250;

/** The value of "Not in Zeke" in the match picker; never a user id. */
const notInZeke = "not-in-zeke";

/** How a match was made, under the member's name. */
const matchWords: Record<SlackMatchKind, string> = {
  email: "Matched by email",
  account: "Connected their Slack",
  admin: "Matched by an admin",
};

/**
 * Settings › Slack › People: the people Zeke read from Slack and who each
 * is in Zeke, for everyone but guests. The main process holds the pages
 * loaded for one search; this asks for the first page when it opens and
 * after a pause in typing (the search box is the tabs row's, so `query`
 * comes from there), and for the next on Show more. Owners and admins
 * match a person by hand ("Match", "Change"); members see the list without
 * that column. Pictures are initials for now: the window never fetches
 * one. The page belongs to one workspace: Settings keys it by the
 * workspace, so another one starts afresh.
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

  // The first page when the tab opens, then each search after a pause.
  useEffect(() => {
    if (lastAsked.current === query) {
      return undefined;
    }
    const ask = () => {
      lastAsked.current = query;
      void act(() => window.zeke.searchSlackPeople(accountId, workspaceId, query));
    };
    if (lastAsked.current === undefined) {
      ask();
      return undefined;
    }
    const timer = setTimeout(ask, searchPauseMillis);
    return () => clearTimeout(timer);
  }, [act, accountId, workspaceId, query]);

  const searchAgain = () => {
    lastAsked.current = query;
    void act(() => window.zeke.searchSlackPeople(accountId, workspaceId, query));
  };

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
  onTryAgain,
  onMore,
}: {
  people: PeopleView | null;
  query: string;
  canMatch: boolean;
  onMatch: (person: SlackPersonRow, button: HTMLElement) => void;
  onTryAgain: () => void;
  onMore: () => void;
}) {
  if (people === null || (people.status === "loading" && people.people.length === 0)) {
    return (
      <p role="status" className="text-[13px]/[18px] text-muted-foreground">
        Loading people…
      </p>
    );
  }
  if (people.status === "unreachable" && people.people.length === 0) {
    return (
      <div className="flex items-center gap-3">
        <p className="text-[13px]/[18px] text-muted-foreground">
          Zeke could not load the people from Slack.
        </p>
        <Button variant="outline" onClick={onTryAgain}>
          Try again
        </Button>
      </div>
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
  return (
    <div className="flex flex-col gap-3">
      {people.status === "unreachable" ? (
        <div className="flex items-center gap-3">
          <p className="text-[13px]/[18px] text-muted-foreground">
            Zeke could not reach the server, so this may be out of date.
          </p>
          <Button variant="outline" onClick={onTryAgain}>
            Try again
          </Button>
        </div>
      ) : null}
      {/* Fixed columns, so a long name is cut instead of widening the table. */}
      <table className="w-full table-fixed border-collapse text-left">
        <thead>
          <tr className="h-8 text-[11px]/[14px] font-medium tracking-[0.06em] text-muted-foreground uppercase">
            <th scope="col" className="pr-4 font-medium">
              Person in Slack
            </th>
            <th scope="col" className="w-[170px] pr-4 font-medium">
              In Zeke
            </th>
            {canMatch ? (
              <th scope="col" className="w-16">
                <span className="sr-only">Match</span>
              </th>
            ) : null}
          </tr>
        </thead>
        <tbody>
          {people.people.map((person) => (
            <PersonRow
              key={person.id}
              person={person}
              canMatch={canMatch}
              saving={people.matching.includes(person.id)}
              onMatch={onMatch}
            />
          ))}
        </tbody>
      </table>
      {people.hasMore ? (
        <Button
          variant="outline"
          className="self-start"
          disabled={people.loadingMore}
          onClick={onMore}
        >
          Show more
        </Button>
      ) : null}
    </div>
  );
}

function PersonRow({
  person,
  canMatch,
  saving,
  onMatch,
}: {
  person: SlackPersonRow;
  canMatch: boolean;
  saving: boolean;
  onMatch: (person: SlackPersonRow, button: HTMLElement) => void;
}) {
  const matchable = person.kind === "person" && !person.external;
  const app = person.kind === "app";
  return (
    <tr className="h-[50px] border-t">
      <td className="min-w-0 pr-4">
        <div className="flex min-w-0 items-center gap-2.5">
          <InitialAvatar
            userId={app ? null : person.id}
            name={person.name}
            size="row"
            shape={app ? "square" : "circle"}
          />
          <span data-slot="slack-person-name" className="min-w-0 truncate text-sm/5 font-medium">
            {person.name}
          </span>
          {person.company === null ? null : (
            <span className="min-w-0 truncate text-[13px]/[18px] text-muted-foreground">
              {person.company}
            </span>
          )}
          {app ? <Badge variant="tag">Slack app</Badge> : null}
        </div>
      </td>
      <td className="min-w-0 pr-4">
        {person.match === null ? (
          <span className="text-[13px]/[18px] text-muted-foreground">Not in Zeke</span>
        ) : (
          <span className="flex min-w-0 flex-col">
            <span className="truncate text-[13px]/[18px]">{person.match.name}</span>
            <span className="text-xs/4 text-muted-foreground">{matchWords[person.match.how]}</span>
          </span>
        )}
      </td>
      {canMatch ? (
        <td className="w-16 text-right">
          {matchable ? (
            <Button
              variant="link"
              size="inline"
              className="text-[13px]/[18px] font-medium text-foreground"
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
        </td>
      ) : null}
    </tr>
  );
}

/**
 * The match picker: the workspace's active members not matched to someone
 * else, and "Not in Zeke". The server decides; a refusal comes back as the
 * page's notice.
 */
function MatchDialog({
  person,
  view,
  slack,
  members,
  opener,
  onClose,
}: {
  person: SlackPersonRow | undefined;
  view: SlackWorkspace;
  slack: SlackController;
  members: MembersController;
  /** The row's button that opened the picker. */
  opener: RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  return (
    <Dialog
      open={person !== undefined}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        className="sm:max-w-md"
        // The row stays after a match (its button reads Change), so the
        // focus goes back to the button that opened the picker.
        finalFocus={() => (opener.current?.isConnected === true ? opener.current : undefined)}
      >
        {person === undefined ? null : (
          // Keyed by the person, so each opening starts from their match.
          <MatchForm
            key={person.id}
            person={person}
            view={view}
            slack={slack}
            members={members}
            onClose={onClose}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function MatchForm({
  person,
  view,
  slack,
  members,
  onClose,
}: {
  person: SlackPersonRow;
  view: SlackWorkspace;
  slack: SlackController;
  members: MembersController;
  onClose: () => void;
}) {
  const labelId = useId();
  const [choice, setChoice] = useState<string | null>(person.match?.userId ?? notInZeke);
  const matched = new Set(view.people?.matchedUserIds ?? []);
  const workspaceMembers = members.view?.workspace;
  const candidates =
    workspaceMembers?.workspaceId === view.workspaceId &&
    workspaceMembers.accountId === view.accountId
      ? workspaceMembers.members.filter(
          (member) =>
            !member.accessEnded &&
            (!matched.has(member.userId) || member.userId === person.match?.userId),
        )
      : [];

  const save = (event: FormEvent) => {
    event.preventDefault();
    if (choice === null) return;
    onClose();
    void slack.act(() =>
      window.zeke.matchSlackPerson(
        view.accountId,
        view.workspaceId,
        person.id,
        choice === notInZeke ? { kind: "notInZeke" } : { kind: "member", userId: choice },
      ),
    );
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>Match {person.name}</DialogTitle>
        <DialogDescription>
          Choose who this person is in Zeke. Their Slack messages then show as that member.
        </DialogDescription>
      </DialogHeader>
      <form onSubmit={save} className="flex flex-col gap-4">
        <span id={labelId} className="sr-only">
          Member in Zeke
        </span>
        <RadioGroup
          aria-labelledby={labelId}
          value={choice}
          onValueChange={(value) => setChoice(value ?? null)}
          className="max-h-72 overflow-y-auto"
        >
          {candidates.map((member) => (
            <label key={member.userId} className="flex items-center gap-2.5">
              <RadioGroupItem value={member.userId} />
              <span className="min-w-0 truncate">{member.name}</span>
            </label>
          ))}
          <label className="flex items-center gap-2.5">
            <RadioGroupItem value={notInZeke} />
            <span>Not in Zeke</span>
          </label>
        </RadioGroup>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" type="button" />}>Cancel</DialogClose>
          <Button type="submit" disabled={choice === null}>
            Save
          </Button>
        </DialogFooter>
      </form>
    </>
  );
}
