import type { SlackMatchKind } from "@zeke/shared";
import { slackPeopleQueryMaxLength } from "@zeke/shared/slackPeopleLimits";
import { SearchIcon } from "lucide-react";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { avatarTint } from "../lib/avatarTint.ts";
import { initialOf } from "../lib/initials.ts";
import type { MembersController } from "../lib/useMembers.ts";
import type { SlackController, SlackWorkspace } from "../lib/useSlack.ts";
import { cn } from "../lib/utils.ts";
import { Avatar, AvatarFallback } from "./ui/avatar.tsx";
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
import { Input } from "./ui/input.tsx";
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
 * after a pause in typing, and for the next on Show more. Owners and
 * admins match a person by hand ("Match", "Change"); members see the list
 * without that column. Pictures are initials for now: the window never
 * fetches one.
 */
export function SlackPeople({
  view,
  slack,
  members,
  canMatch,
}: {
  view: SlackWorkspace;
  slack: SlackController;
  members: MembersController;
  canMatch: boolean;
}) {
  const people = view.people;
  const { accountId, workspaceId } = view;
  const [query, setQuery] = useState(people?.query ?? "");
  const [matching, setMatching] = useState<SlackPersonRow | undefined>(undefined);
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
      <div className="flex justify-end">
        <div className="relative w-[220px]">
          <SearchIcon
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            type="search"
            aria-label="Search people"
            placeholder="Search people"
            value={query}
            onValueChange={setQuery}
            maxLength={slackPeopleQueryMaxLength}
            autoComplete="off"
            spellCheck={false}
            className="h-[30px] pl-8"
          />
        </div>
      </div>
      <PeopleBody
        people={people}
        query={query}
        canMatch={canMatch}
        onMatch={setMatching}
        onTryAgain={searchAgain}
        onMore={() => void act(() => window.zeke.moreSlackPeople(accountId, workspaceId))}
      />
      <MatchDialog
        person={matching}
        view={view}
        slack={slack}
        members={members}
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
  onMatch: (person: SlackPersonRow) => void;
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
      <table className="w-full border-collapse text-left">
        <thead>
          <tr className="h-8 text-[11px]/[14px] font-medium tracking-[0.06em] text-muted-foreground uppercase">
            <th scope="col" className="font-medium">
              Person in Slack
            </th>
            <th scope="col" className="w-[170px] font-medium">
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
  onMatch: (person: SlackPersonRow) => void;
}) {
  const matchable = person.kind === "person" && !person.external;
  return (
    <tr className="h-[50px] border-t">
      <td>
        <div className="flex min-w-0 items-center gap-2.5">
          <Avatar
            aria-hidden="true"
            className={cn("size-[26px]", person.kind === "app" && "rounded-lg")}
          >
            <AvatarFallback
              className={cn(
                "text-xs/[14px] font-semibold",
                person.kind === "app" ? "rounded-lg bg-muted" : avatarTint(person.id),
              )}
            >
              {initialOf(person.name)}
            </AvatarFallback>
          </Avatar>
          <span className="truncate text-sm/5 font-medium">{person.name}</span>
          {person.company === null ? null : (
            <span className="truncate text-[13px]/[18px] text-muted-foreground">
              {person.company}
            </span>
          )}
          {person.kind === "app" ? (
            <Badge variant="muted" className="rounded px-1.5 text-[11px]/[14px]">
              Slack app
            </Badge>
          ) : null}
        </div>
      </td>
      <td className="w-[170px]">
        {person.match === null ? (
          <span className="text-[13px]/[18px] text-muted-foreground">Not in Zeke</span>
        ) : (
          <span className="flex flex-col">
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
              disabled={saving}
              onClick={() => onMatch(person)}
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
  onClose,
}: {
  person: SlackPersonRow | undefined;
  view: SlackWorkspace;
  slack: SlackController;
  members: MembersController;
  onClose: () => void;
}) {
  return (
    <Dialog
      open={person !== undefined}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="sm:max-w-md">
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
    const userId = choice === notInZeke ? null : choice;
    onClose();
    void slack.act(() =>
      window.zeke.matchSlackPerson(view.accountId, view.workspaceId, person.id, userId),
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
