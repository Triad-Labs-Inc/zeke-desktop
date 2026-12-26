import type { AddConversationPeopleOutcome, ConversationCandidatesView } from "@zeke/shared";
import { conversationCompanyOf, conversationTitleOf } from "@zeke/shared/conversationTitles";
import { firstNameOf } from "@zeke/shared/docPlaces";
import { unreadCountLabel, unreadCountWords } from "@zeke/shared/unreadCounts";
import { canHideConversation, conversationPeopleLimit } from "@zeke/shared/workspacePermissions";
import { SquarePenIcon, UserPlusIcon, UsersRoundIcon, XIcon } from "lucide-react";
import { type ReactNode, type RefObject, useId, useRef, useState } from "react";
import {
  type ConversationEntry,
  conversationParticipants,
  isSyncedSlackDm,
  namesInWords,
} from "../lib/conversations.ts";
import { modalDialogIsOpen } from "../lib/modalDialog.ts";
import {
  candidatesOf,
  type ChannelsController,
  loadCandidates,
  peopleCount,
} from "../lib/useChannels.ts";
import type { Presence } from "../lib/useLive.ts";
import type { WorkspacePageController } from "../lib/useWorkspacePage.ts";
import { cn } from "../lib/utils.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { useMounted } from "../lib/useMounted.ts";
import { HeadingIconTrigger, MutedMark } from "./channels.tsx";
import { Notice } from "./notice.tsx";
import { InitialAvatar, OnlineDot, PresenceDot, PresenceWords } from "./person-avatar.tsx";
import { RowSlackMark } from "./sidebar-row.tsx";
import { SlackTag } from "./slack-profile.tsx";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "./ui/alert-dialog.tsx";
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
import { Input } from "./ui/input.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.tsx";
import { RadioGroup, RadioGroupItem } from "./ui/radio-group.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";

/**
 * The screens of conversations (direct messages): how one is named in the
 * sidebar and on its page, New message, Add people, Hide, and the
 * "Message" button beside a person. The page itself is the channel page
 * (`channel-page.tsx`). Who may message whom is the server's: the window
 * offers only the people in `candidates`, and a refusal comes back as the
 * channels notice.
 */

type Candidates = ConversationCandidatesView | null;
type Candidate = ConversationCandidatesView["people"][number];

export { candidatesOf, loadCandidates };

/**
 * The ids of the people the person may message, as far as the window
 * knows: a page with a row per person builds it once (`useMemo`) and asks
 * it for each row.
 */
export function messageableIds(candidates: Candidates): ReadonlySet<string> {
  return new Set(candidates?.people.map((person) => person.userId) ?? []);
}

/**
 * A conversation in Home's sidebar (`HomeRow`): for a one-to-one, the
 * person's initial in a small circle, with a dot on it while they are
 * online, and their name; for the notes, the person's own first name and
 * "You"; for a group, the others' names cut short, and how many people are
 * in it. Screen readers hear the whole name, and away and offline too.
 */
export function ConversationLabel({
  conversation,
  viewerId,
  presenceOf,
  unreadCount = 0,
  mentionCount = 0,
  muted = false,
  isHideable = false,
}: {
  conversation: ConversationEntry;
  viewerId: string;
  presenceOf: (userId: string) => Presence | undefined;
  /** Its unread messages, for the count at the row's right (the sidebar's list). */
  unreadCount?: number;
  /** Its unread mentions of the person, which a muted conversation's pill counts. */
  mentionCount?: number;
  /**
   * Whether the person muted it ("Nothing (mute)"), treated as a muted
   * channel is: never bright for it, the bell-off mark and ", muted" in
   * its accessible name, and a pill only for mentions of the person, not
   * for its unread messages (the Dock counts the same, `badgeCount`).
   */
  muted?: boolean;
  /** Whether the row's × lies over what is at its right, which then fades under it. */
  isHideable?: boolean;
}) {
  const title = conversationTitleOf(conversation.conversation, viewerId);
  const company = conversationCompanyOf(conversation.conversation.slackPeople);
  const syncedWithSlack = isSyncedSlackDm(conversation);
  const trailingClass = cn(
    "ml-auto flex shrink-0 items-center gap-1.5 pl-1",
    isHideable && "group-hover/row:opacity-0 group-focus-within/row:opacity-0",
  );
  const {
    others,
    slackPeople,
    otherCount,
    otherZeke: other,
    otherSlack,
  } = conversationParticipants(conversation, viewerId);
  const unread = muted ? mentionCount > 0 : unreadCount > 0;
  const fullTitle = company === null ? title : `${title} · ${company}`;
  const titleText = (
    <>
      {title}
      {company === null ? null : (
        <span className="font-normal text-muted-foreground"> · {company}</span>
      )}
    </>
  );
  const count =
    unread || muted ? (
      <>
        {muted ? (
          <>
            <span className="sr-only">, muted</span>
            <MutedMark />
          </>
        ) : null}
        {unread ? (
          muted ? (
            <MentionCount count={mentionCount} />
          ) : (
            <UnreadCount count={unreadCount} />
          )
        ) : null}
      </>
    ) : null;
  const trailing = (
    <>
      {syncedWithSlack ? <RowSlackMark /> : null}
      {count !== null ? (
        <span className={trailingClass}>{count}</span>
      ) : syncedWithSlack && isHideable ? (
        // The ×'s own room, so that it never covers the mark it shows with.
        <span className="ml-auto w-5.5 shrink-0" />
      ) : null}
    </>
  );
  if (otherCount > 1) {
    const named = [
      ...others.map((person) => ({ id: person.userId, name: person.name })),
      ...slackPeople.map((person) => ({ id: person.id, name: person.name })),
    ];
    // Past two others, the first two names and "+N": the count never wraps
    // or runs under the row's badges, and the whole title stays in `title`
    // and for screen readers.
    const more = otherCount - 2;
    const shortTitle =
      more > 0
        ? named
            .slice(0, 2)
            .map((person) => person.name)
            .join(", ")
        : title;
    return (
      <>
        <GroupAvatars first={named[0]} second={named[1]} />
        <span title={fullTitle} className="min-w-0 truncate">
          {more > 0 ? (
            <>
              <span aria-hidden="true">
                {shortTitle}
                {company === null ? null : (
                  <span className="font-normal text-muted-foreground"> · {company}</span>
                )}
              </span>
              <span className="sr-only">{fullTitle}</span>
            </>
          ) : (
            titleText
          )}
        </span>
        {more > 0 ? (
          <span aria-hidden="true" className="shrink-0 text-xs text-muted-foreground">
            +{more}
          </span>
        ) : null}
        <span className="sr-only">, {peopleCount(conversation.memberCount)}</span>
        {trailing}
      </>
    );
  }
  const { isNotes, people } = conversation.conversation;
  // The notes are the viewer's own, so they get the viewer's tint and dot.
  const personId = isNotes ? viewerId : other?.userId;
  const presence = personId === undefined ? undefined : presenceOf(personId);
  const ownName = people.find((person) => person.userId === viewerId)?.name ?? "";
  return (
    <>
      <span className="relative flex shrink-0">
        <InitialAvatar
          userId={personId ?? otherSlack?.id ?? null}
          name={isNotes ? ownName || null : (other?.name ?? otherSlack?.name ?? title)}
          size="2xs"
        />
        <OnlineDot presence={presence} />
      </span>
      {isNotes ? (
        <>
          <span aria-hidden="true" title={title} className="flex min-w-0 items-baseline gap-2">
            <span className="truncate empty:hidden">{firstNameOf(ownName).trim()}</span>
            <span className="text-xs font-normal text-muted-foreground">You</span>
          </span>
          <span className="sr-only">{title}</span>
        </>
      ) : (
        <span title={fullTitle} className="min-w-0 truncate">
          {titleText}
        </span>
      )}
      {isNotes ? null : <PresenceWords presence={presence} />}
      {trailing}
    </>
  );
}

/**
 * A group's first two other people as two small circles, one up and left,
 * the other down and right over it, in the room of one sidebar avatar.
 */
function GroupAvatars({
  first,
  second,
}: {
  first: { readonly id: string; readonly name: string } | undefined;
  second: { readonly id: string; readonly name: string } | undefined;
}) {
  return (
    <span aria-hidden="true" data-group-avatars="" className="relative size-[18px] shrink-0">
      <span className="absolute top-0 left-0">
        <InitialAvatar userId={first?.id ?? null} name={first?.name ?? null} size="stack" />
      </span>
      <span className="absolute right-0 bottom-0 rounded-full ring-[1.5px] ring-(--row-bg)">
        <InitialAvatar userId={second?.id ?? null} name={second?.name ?? null} size="stack" />
      </span>
    </span>
  );
}

/**
 * A conversation's count of unread messages: the quiet pill, "99+" past 99,
 * read to screen readers as words ("3 unread messages").
 */
function UnreadCount({ count }: { count: number }) {
  return (
    <>
      <Badge variant="count-quiet" aria-hidden="true">
        {unreadCountLabel(count)}
      </Badge>
      <span className="sr-only">
        , {unreadCountWords(count, "unread message", "unread messages")}
      </span>
    </>
  );
}

/** A muted conversation's count of unread mentions, read as words ("2 mentions"). */
function MentionCount({ count }: { count: number }) {
  return (
    <>
      <Badge variant="count" aria-hidden="true">
        {unreadCountLabel(count)}
      </Badge>
      <span className="sr-only">, {unreadCountWords(count, "mention", "mentions")}</span>
    </>
  );
}

/**
 * The page's heading for a conversation: its title, with the other
 * person's presence dot in a one-to-one. A group's count of people sits
 * beside the heading (see `ConversationPeopleCount`).
 */
export function ConversationHeading({
  conversation,
  viewerId,
  presenceOf,
}: {
  conversation: ConversationEntry;
  viewerId: string;
  presenceOf: (userId: string) => Presence | undefined;
}) {
  const title = conversationTitleOf(conversation.conversation, viewerId);
  const company = conversationCompanyOf(conversation.conversation.slackPeople);
  const { otherZeke: other, otherSlack } = conversationParticipants(conversation, viewerId);
  return (
    <>
      <span title={title} className="min-w-0 truncate">
        {title}
      </span>
      {company === null ? null : (
        <span className="shrink-0 truncate text-sm font-normal text-muted-foreground">
          · {company}
        </span>
      )}
      {otherSlack === undefined ? null : <SlackTag kind="person" />}
      {other === undefined ? null : <PresenceDot presence={presenceOf(other.userId)} />}
    </>
  );
}

/**
 * "3 people" beside a group's heading, opening a popover that lists every
 * participant (Zeke members and Slack-only people, with company names for
 * external contacts). Nothing for the notes or a one-to-one.
 */
export function ConversationPeopleCount({
  conversation,
  viewerId,
}: {
  conversation: ConversationEntry;
  viewerId: string;
}) {
  const headingId = useId();
  const { otherCount, slackPeople } = conversationParticipants(conversation, viewerId);
  if (otherCount < 2) {
    return null;
  }
  const allNames = [
    ...conversation.conversation.people.map((person) => person.name),
    ...slackPeople.map((person) => person.name),
  ];
  const syncedOrSlack = slackPeople.length > 0 || isSyncedSlackDm(conversation);
  if (!syncedOrSlack) {
    return (
      <span
        title={namesInWords(allNames)}
        className="flex shrink-0 items-center gap-1.5 px-2 text-detail text-muted-foreground [&_svg]:size-4"
      >
        <UsersRoundIcon aria-hidden="true" />
        {peopleCount(conversation.memberCount)}
      </span>
    );
  }
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            variant="ghost"
            size="sm"
            title={namesInWords(allNames)}
            className="shrink-0 font-normal text-muted-foreground [&_svg]:size-4"
          />
        }
      >
        <UsersRoundIcon aria-hidden="true" />
        {peopleCount(conversation.memberCount)}
      </PopoverTrigger>
      <PopoverContent
        aria-labelledby={headingId}
        side="bottom"
        align="end"
        className="w-[280px] rounded-xl p-3"
      >
        <p id={headingId} className="pb-2 text-xs font-medium text-muted-foreground">
          People in this conversation
        </p>
        <ul className="flex max-h-64 flex-col gap-1.5 overflow-y-auto">
          {conversation.conversation.people.map((person) => (
            <li key={person.userId} className="flex items-center gap-2.5 text-sm">
              <InitialAvatar userId={person.userId} name={person.name} size="xs" />
              <span className="min-w-0 flex-1 truncate">
                {person.name}
                {person.isYou ? <span className="text-muted-foreground"> (you)</span> : null}
              </span>
              {!person.isInWorkspace ? (
                <span className="shrink-0 text-xs text-muted-foreground">Left</span>
              ) : null}
            </li>
          ))}
          {slackPeople.map((person) => {
            const personCompany = conversationCompanyOf([person]);
            return (
              <li key={person.id} className="flex items-center gap-2.5 text-sm">
                <InitialAvatar userId={person.id} name={person.name} size="xs" />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="flex items-center gap-1.5">
                    <span className="min-w-0 truncate">{person.name}</span>
                    <SlackTag kind="person" />
                  </span>
                  {personCompany === null ? null : (
                    <span className="truncate text-xs text-muted-foreground">{personCompany}</span>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
      </PopoverContent>
    </Popover>
  );
}

/**
 * A choice of people from `candidates`, with a box to find them by name or
 * email, leaving out `leaveOut`. At most `max` can be chosen; once they
 * are, the others turn off and a line says why. While the people load, or
 * after they could not, a line says so (with Try again).
 */
function PeoplePicker({
  candidates,
  leaveOut,
  max,
  chosen,
  onChosenChange,
  onTryAgain,
  nobodyText,
}: {
  candidates: Candidates;
  leaveOut: ReadonlyArray<string>;
  max: number;
  chosen: ReadonlyArray<string>;
  onChosenChange: (chosen: ReadonlyArray<string>) => void;
  onTryAgain: () => Promise<unknown>;
  /** What to say when there is nobody to choose. */
  nobodyText: string;
}) {
  const [filter, setFilter] = useState("");
  const limitId = useId();

  if (candidates === null || (candidates.status === "loading" && candidates.people.length === 0)) {
    return (
      <p role="status" className="text-muted-foreground">
        Loading the people you can message…
      </p>
    );
  }
  const couldNotLoad =
    candidates.status === "unreachable" ? (
      <div className="flex flex-wrap items-center gap-3">
        <p role="alert">Zeke could not load the people you can message.</p>
        <Button variant="outline" pendingAnnouncement="Loading" onClick={onTryAgain}>
          Try again
        </Button>
      </div>
    ) : null;
  const offered = candidates.people.filter((person) => !leaveOut.includes(person.userId));
  if (offered.length === 0) {
    return couldNotLoad ?? <p className="text-muted-foreground">{nobodyText}</p>;
  }

  const wanted = filter.trim().toLocaleLowerCase();
  const shown =
    wanted === ""
      ? offered
      : offered.filter(
          (person) =>
            person.name.toLocaleLowerCase().includes(wanted) ||
            person.email.toLocaleLowerCase().includes(wanted),
        );
  const atLimit = chosen.length >= max;
  const chosenNames = chosen
    .map((userId) => offered.find((person) => person.userId === userId)?.name)
    .filter((name): name is string => name !== undefined);

  const toggle = (person: Candidate, checked: boolean) => {
    if (checked && !chosen.includes(person.userId) && !atLimit) {
      onChosenChange([...chosen, person.userId]);
    } else if (!checked) {
      onChosenChange(chosen.filter((userId) => userId !== person.userId));
    }
  };

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {couldNotLoad}
      <Input
        aria-label="Find people"
        placeholder="Find people"
        value={filter}
        onValueChange={setFilter}
        autoComplete="off"
        spellCheck={false}
      />
      {shown.length === 0 ? (
        <p className="text-muted-foreground">Nobody here matches that.</p>
      ) : (
        <ul
          aria-label="People you can message"
          className="-mx-2 flex max-h-72 flex-col overflow-y-auto"
        >
          {shown.map((person) => {
            const checked = chosen.includes(person.userId);
            return (
              <li key={person.userId}>
                <label className="flex items-center gap-3 rounded-sm px-2 py-1.5 hover:bg-accent">
                  <Checkbox
                    checked={checked}
                    disabled={!checked && atLimit}
                    onCheckedChange={(next) => toggle(person, next === true)}
                    aria-describedby={!checked && atLimit ? limitId : undefined}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{person.name}</span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {person.email}
                    </span>
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
      )}
      {chosenNames.length === 0 ? null : (
        <p className="text-xs text-muted-foreground wrap-anywhere">
          Chosen: {namesInWords(chosenNames)}
        </p>
      )}
      {atLimit ? (
        <p id={limitId} role="status" className="text-xs text-muted-foreground">
          A conversation holds at most {conversationPeopleLimit} people, you included.
        </p>
      ) : null}
    </div>
  );
}

/**
 * The sidebar's "New message" button and its dialog: choose one or more
 * of the people the person may message, then Open, which starts their
 * conversation, or opens the one they have, and shows it. Opening the
 * dialog loads the people again. The notes are always in the sidebar, so
 * choosing nobody is not offered here.
 */
export function NewMessageButton({
  entry,
  channels,
  pages,
}: {
  entry: AccountWorkspace;
  channels: ChannelsController;
  pages: WorkspacePageController;
}) {
  const [open, setOpen] = useState(false);
  const [chosen, setChosen] = useState<ReadonlyArray<string>>([]);
  const [submitted, setSubmitted] = useState(false);
  const [pending, setPending] = useState(false);
  const mounted = useMounted();
  // Counts the openings, so an answer from an earlier opening neither
  // closes nor blocks this one.
  const openings = useRef(0);

  const changeOpen = (next: boolean) => {
    if (next) {
      openings.current += 1;
      setChosen([]);
      setSubmitted(false);
      setPending(false);
      void loadCandidates(channels, entry);
    }
    setOpen(next);
  };

  const start = async () => {
    if (pending || chosen.length === 0) {
      return;
    }
    const opening = openings.current;
    setSubmitted(true);
    setPending(true);
    const started = await channels.act(() =>
      window.zeke.startConversation(entry.accountId, entry.workspace.id, chosen),
    );
    if (!mounted.current || opening !== openings.current) {
      return;
    }
    setPending(false);
    if (started) {
      setOpen(false);
      pages.showChannel();
    }
  };

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <HeadingIconTrigger label="New message">
        <SquarePenIcon aria-hidden="true" />
      </HeadingIconTrigger>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>New message</DialogTitle>
          <DialogDescription>
            Choose one person, or up to {conversationPeopleLimit - 1} for a group.
          </DialogDescription>
        </DialogHeader>
        <PeoplePicker
          candidates={candidatesOf(channels, entry)}
          leaveOut={[]}
          max={conversationPeopleLimit - 1}
          chosen={chosen}
          onChosenChange={setChosen}
          onTryAgain={() => loadCandidates(channels, entry)}
          nobodyText="There is nobody you can message in this workspace yet."
        />
        {submitted ? <Notice text={channels.notice} /> : null}
        <DialogFooter>
          <DialogClose render={<Button variant="outline" type="button" />}>Cancel</DialogClose>
          <Button disabled={chosen.length === 0 || pending} onClick={start}>
            Open
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

type HistoryChoice = "shared" | "none";

/**
 * A conversation's "Add people" button and its dialog, for a conversation
 * people may be added to; the page passes no `conversation` otherwise.
 * Adding people never changes this conversation: it opens the one of the
 * larger set, or makes it. So the dialog first asks the main process
 * without a history choice: if that conversation exists, it is opened and
 * the dialog closes without a question. Otherwise the dialog asks whether
 * the new conversation gets the messages so far, with neither answer
 * chosen for the person, and asks again with theirs. A refusal keeps the
 * dialog open, and the notice says why.
 */
export function AddConversationPeopleButton({
  entry,
  conversation,
  channels,
  focusWhenGone,
}: {
  entry: AccountWorkspace;
  conversation: ConversationEntry | undefined;
  channels: ChannelsController;
  focusWhenGone: () => HTMLElement | null;
}) {
  const [open, setOpen] = useState(false);
  // The conversation the dialog was opened for, as it was then.
  const [target, setTarget] = useState<ConversationEntry | undefined>(undefined);
  const [step, setStep] = useState<"choose" | "history">("choose");
  const [chosen, setChosen] = useState<ReadonlyArray<string>>([]);
  const [history, setHistory] = useState<HistoryChoice | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const [pending, setPending] = useState(false);
  const historyLabelId = useId();
  const mounted = useMounted();
  const openings = useRef(0);

  const changeOpen = (next: boolean) => {
    if (!next) {
      setOpen(false);
      return;
    }
    if (conversation === undefined) {
      return;
    }
    openings.current += 1;
    setTarget(conversation);
    setStep("choose");
    setChosen([]);
    setHistory(null);
    setSubmitted(false);
    setPending(false);
    setOpen(true);
    void loadCandidates(channels, entry);
  };

  const add = async (historyChoice: HistoryChoice | null) => {
    if (target === undefined || pending || chosen.length === 0) {
      return;
    }
    const opening = openings.current;
    setSubmitted(true);
    setPending(true);
    let outcome: AddConversationPeopleOutcome | undefined;
    await channels.act(async () => {
      const answer = await window.zeke.addConversationPeople(
        entry.accountId,
        entry.workspace.id,
        target.id,
        chosen,
        historyChoice,
      );
      outcome = answer.outcome;
      return answer.view;
    });
    if (!mounted.current || opening !== openings.current) {
      return;
    }
    setPending(false);
    if (outcome === "opened" || outcome === "not-on-screen") {
      setOpen(false);
    } else if (outcome === "needs-history-choice") {
      setSubmitted(false);
      setHistory(null);
      setStep("history");
    }
  };

  const max = target === undefined ? 0 : conversationPeopleLimit - target.memberCount;
  const chosenNames = chosen.map(
    (userId) =>
      candidatesOf(channels, entry)?.people.find((person) => person.userId === userId)?.name ??
      "Someone",
  );

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      {conversation === undefined ? null : (
        <DialogTrigger render={<Button variant="ghost" />}>
          <UserPlusIcon aria-hidden="true" />
          Add people
        </DialogTrigger>
      )}
      <DialogContent
        className="sm:max-w-md"
        finalFocus={conversation === undefined ? focusWhenGone : "trigger"}
      >
        <DialogHeader>
          <DialogTitle>Add people</DialogTitle>
          <DialogDescription>
            {step === "choose"
              ? "This makes a conversation with everyone in this one and the people you add. This one stays as it is."
              : `${namesInWords(chosenNames)} will be in a new conversation with everyone here.`}
          </DialogDescription>
        </DialogHeader>
        {step === "choose" ? (
          <PeoplePicker
            candidates={candidatesOf(channels, entry)}
            leaveOut={target?.conversation.people.map((person) => person.userId) ?? []}
            max={max}
            chosen={chosen}
            onChosenChange={setChosen}
            onTryAgain={() => loadCandidates(channels, entry)}
            nobodyText="Everyone you can message is already in this conversation."
          />
        ) : (
          <div className="flex flex-col gap-1.5">
            <span id={historyLabelId} className="text-detail font-medium">
              Should they see the messages so far?
            </span>
            <RadioGroup
              aria-labelledby={historyLabelId}
              value={history}
              onValueChange={(value) =>
                setHistory(value === "shared" || value === "none" ? value : null)
              }
            >
              <HistoryOption value="shared" label="Share all history">
                The new conversation starts with a copy of this one&apos;s messages.
              </HistoryOption>
              <HistoryOption value="none" label="Start without history">
                The new conversation starts empty.
              </HistoryOption>
            </RadioGroup>
          </div>
        )}
        {submitted ? <Notice text={channels.notice} /> : null}
        <DialogFooter>
          <DialogClose render={<Button variant="outline" type="button" />}>Cancel</DialogClose>
          {step === "choose" ? (
            <Button disabled={chosen.length === 0 || pending} onClick={() => add(null)}>
              Add people
            </Button>
          ) : (
            <Button disabled={history === null || pending} onClick={() => add(history)}>
              Add people
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function HistoryOption({
  value,
  label,
  children,
}: {
  value: HistoryChoice;
  label: string;
  children: ReactNode;
}) {
  return (
    <label className="flex items-start gap-2.5">
      <RadioGroupItem value={value} className="mt-0.5" />
      <span className="min-w-0">
        <span className="block">{label}</span>
        <span className="block text-xs text-muted-foreground">{children}</span>
      </span>
    </label>
  );
}

/**
 * A conversation's "Hide" button and its short confirmation, for a
 * conversation that may be hidden; the page passes no `conversation`
 * otherwise. Hiding takes it out of the person's list until a new message
 * arrives in it, and the selection moves on.
 */
export function HideConversationButton({
  entry,
  conversation,
  channels,
  focusWhenGone,
}: {
  entry: AccountWorkspace;
  conversation: ConversationEntry | undefined;
  channels: ChannelsController;
  focusWhenGone: () => HTMLElement | null;
}) {
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState<ConversationEntry | undefined>(undefined);

  const changeOpen = (next: boolean) => {
    if (!next) {
      setOpen(false);
      return;
    }
    if (conversation === undefined) {
      return;
    }
    setTarget(conversation);
    setOpen(true);
  };

  return (
    <AlertDialog open={open} onOpenChange={changeOpen}>
      {conversation === undefined ? null : (
        <AlertDialogTrigger render={<Button variant="ghost" />}>Hide</AlertDialogTrigger>
      )}
      <AlertDialogContent finalFocus={conversation === undefined ? focusWhenGone : "trigger"}>
        <AlertDialogHeader>
          <AlertDialogTitle>Hide this conversation?</AlertDialogTitle>
          <AlertDialogDescription>
            It leaves your list until someone sends a new message in it. Nothing is deleted.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            action={() =>
              target === undefined
                ? undefined
                : channels.act(() =>
                    window.zeke.hideConversation(entry.accountId, entry.workspace.id, target.id),
                  )
            }
          >
            Hide
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/**
 * The small × at the right of a direct message's row in the sidebar,
 * shown while the row is hovered or has the keyboard's focus: hides the
 * conversation from the person's list at once, with no question (it comes
 * back with its next message, and nothing is deleted). Never for the
 * notes, which cannot be hidden. A button beside the row's own, never
 * inside it, so a press on the row still opens the conversation. It and its
 * fade take the row's own colour (`--row-bg`, `HomeRow`).
 */
export function HideConversationRowButton({
  entry,
  conversation,
  channels,
}: {
  entry: AccountWorkspace;
  conversation: ConversationEntry;
  channels: ChannelsController;
}) {
  if (!canHideConversation({ isNotes: conversation.conversation.isNotes })) {
    return null;
  }
  const label = `Hide conversation with ${conversationTitleOf(conversation.conversation, entry.accountId)}`;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label={label}
            onClick={(event) => {
              const next = rowAfterHiding(event.currentTarget);
              void channels.act(() =>
                window.zeke.hideConversation(entry.accountId, entry.workspace.id, conversation.id),
              );
              next?.focus();
            }}
            className={cn(
              "absolute top-1/2 right-0.5 flex size-6 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground",
              "invisible group-focus-within/row:visible group-hover/row:visible",
              "bg-(--row-bg) hover:text-foreground",
              "before:pointer-events-none before:absolute before:inset-y-0 before:right-full before:w-3 before:bg-linear-to-l before:from-(--row-bg) before:to-transparent",
              "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
              "[&_svg]:size-3.5",
            )}
          />
        }
      >
        <XIcon aria-hidden="true" />
      </TooltipTrigger>
      <TooltipContent side="right">Hide from sidebar until a new message</TooltipContent>
    </Tooltip>
  );
}

/**
 * Where the focus goes when the × hides its row, which goes with it: the
 * next row, else the one before, else another section's first button, since
 * its own section may go too, else the sidebar: never the page's body.
 */
function rowAfterHiding(button: HTMLElement): HTMLElement | null {
  const row = button.closest("li");
  const neighbor = row?.nextElementSibling ?? row?.previousElementSibling;
  const section = row?.closest("section");
  const elsewhere = [...(row?.closest("nav")?.querySelectorAll<HTMLElement>("button") ?? [])].find(
    (each) => section?.contains(each) !== true,
  );
  return (
    neighbor?.querySelector<HTMLElement>("button") ??
    elsewhere ??
    row?.closest<HTMLElement>("aside") ??
    null
  );
}

/**
 * "Message" beside a person: starts the person's one-to-one with them, or
 * opens the one they have, and shows it. Offer it only for someone in
 * `candidates` (see `messageableIds`).
 */
export function MessagePersonButton({
  entry,
  person,
  channels,
  pages,
  listShown,
}: {
  entry: AccountWorkspace;
  person: { readonly userId: string; readonly name: string };
  channels: ChannelsController;
  pages: WorkspacePageController;
  /** Whether the list of people is still on screen; a search may hide the button alone. */
  listShown: RefObject<boolean>;
}) {
  return (
    <Button
      variant="ghost"
      aria-label={`Message ${person.name}`}
      pendingAnnouncement="Opening"
      onClick={async () => {
        const opened = await channels.act(() =>
          window.zeke.startConversation(entry.accountId, entry.workspace.id, [person.userId]),
        );
        // Whoever left the list meanwhile, or opened a dialog over it, stays where they went.
        if (opened && listShown.current && !modalDialogIsOpen()) {
          pages.showChannel();
        }
      }}
    >
      Message
    </Button>
  );
}

/**
 * A quiet line where "Message" buttons would be, when the people the
 * person may message could not load, with Try again.
 */
export function CandidatesProblem({
  entry,
  channels,
}: {
  entry: AccountWorkspace;
  channels: ChannelsController;
}) {
  if (candidatesOf(channels, entry)?.status !== "unreachable") {
    return null;
  }
  return (
    <div className="flex flex-wrap items-center gap-x-2 text-detail">
      <p className="text-muted-foreground">
        Zeke could not load who you can message, so Message may be missing.
      </p>
      <Button
        variant="link"
        size="inline"
        pendingAnnouncement="Loading"
        onClick={() => loadCandidates(channels, entry)}
      >
        Try again
      </Button>
    </div>
  );
}
