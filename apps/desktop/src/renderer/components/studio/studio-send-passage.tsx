import { studioSendPlaceName } from "@zeke/shared/studioWorkspaceSends";
import type { StudioPassageSend } from "@zeke/shared/studioPassages";
import { CheckIcon, UsersIcon, XIcon } from "lucide-react";
import { useId, useMemo, useRef, useState } from "react";
import { useStore } from "zustand";
import { shortWhen } from "../../lib/messageGroups.ts";
import {
  keepStudioPassageTry,
  type StudioPassageTry,
  studioPassageTryOf,
} from "../../lib/studioPassageTries.ts";
import { readQuickSwitcherRecents } from "../../lib/quickSwitcherRecents.ts";
import { studioMessageBox } from "../../lib/studioThreadStart.ts";
import { studioPlaces } from "../../lib/studioPlaces.ts";
import type { StudioPassage } from "../../lib/studioQuoteBox.ts";
import {
  offeredSendChoices,
  type StudioSendChoice,
  studioSendChoices,
} from "../../lib/studioSendPlaces.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { useNow } from "../../lib/useNow.ts";
import { ChannelMark } from "../channels.tsx";
import { InitialAvatar } from "../person-avatar.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandGroupLabel,
  CommandInput,
  CommandItem,
  CommandList,
} from "../ui/command.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog.tsx";
import { Label } from "../ui/label.tsx";
import { Textarea } from "../ui/textarea.tsx";
import { StudioQuoteCard } from "./studio-quote-card.tsx";
import { OutcomeRow } from "./studio-workspace-send.tsx";

/** Sends one passage of a reply to a channel or direct message, as the person, with a word of theirs. */

const noChoices: ReadonlyArray<StudioSendChoice> = [];

function ChoiceMark({ choice }: { readonly choice: StudioSendChoice }) {
  return choice.kind === "channel" ? (
    <ChannelMark visibility={choice.isPrivate ? "private" : "public"} className="w-[18px]" />
  ) : choice.userId === null ? (
    <span className="flex w-[18px] shrink-0 justify-center text-muted-foreground">
      <UsersIcon aria-hidden="true" className="size-3.5" />
    </span>
  ) : (
    <InitialAvatar userId={choice.userId} name={choice.name} size="2xs" />
  );
}

export function StudioSendPassageDialog({
  chatId,
  passage,
  onClose,
}: {
  readonly chatId: string;
  readonly passage: StudioPassage;
  /** With where it was sent, or `null`. */
  readonly onClose: (sentTo: StudioSendChoice | null) => void;
}) {
  const scope = useStudioStore((s) => s.scope);
  const sendPassage = useStudioStore((s) => s.actions.sendPassage);
  const source = useStore(studioPlaces, (s) => s.sendSource);
  const choices = useMemo(
    () => (source === null ? noChoices : studioSendChoices(source)),
    [source],
  );
  const [recentIds] = useState(() =>
    scope === null ? [] : readQuickSwitcherRecents(scope.accountId, scope.workspaceId).channelIds,
  );
  const [query, setQuery] = useState("");
  const [choice, setChoice] = useState<StudioSendChoice | null>(null);
  const [words, setWords] = useState("");
  const [isSending, setIsSending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const message = useRef<HTMLTextAreaElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [toId, messageId] = [useId(), useId()];
  const offered = offeredSendChoices(choices, query, recentIds);
  const before =
    scope === null || choice === null ? undefined : studioPassageTryOf(scope, passage, choice);
  /** A try that may have arrived: only the very same message can be sent again. */
  const unsure = before?.isUnsure === true ? before : undefined;

  const pick = (key: string) => {
    const picked = choices.find((each) => each.key === key);
    if (picked === undefined) return;
    setChoice(picked);
    setFailure(null);
    requestAnimationFrame(() => message.current?.focus());
  };
  const unpick = () => {
    setChoice(null);
    setQuery("");
    setFailure(null);
    requestAnimationFrame(() => search.current?.focus());
  };
  const send = async () => {
    if (scope === null || choice === null || isSending) return;
    const id = before?.id ?? crypto.randomUUID();
    const sentWords = unsure?.words ?? words;
    const keep = (kept: StudioPassageTry | null) =>
      keepStudioPassageTry(scope, passage, choice, kept);
    keep({ id, words: sentWords, isUnsure: true });
    setIsSending(true);
    setFailure(null);
    const outcome = await sendPassage({
      id,
      chatId,
      messageId: passage.messageId,
      passage: passage.text,
      words: sentWords,
      mayHaveArrived: unsure !== undefined,
      to:
        choice.kind === "person"
          ? { kind: "person", userId: choice.id }
          : { kind: choice.kind, channelId: choice.id },
      placeName: choice.name,
    });
    if (outcome.kind === "saved") keep(null);
    else if (outcome.kind === "failed") {
      // A refusal now says nothing of an earlier try that may still arrive.
      keep({ id, words: sentWords, isUnsure: outcome.isUnsure || unsure !== undefined });
    }
    setIsSending(false);
    if (outcome.kind === "failed") setFailure(outcome.isUnsure ? null : outcome.reason);
    else onClose(outcome.kind === "saved" ? choice : null);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        // What is on its way can't be called back, and its outcome would show nowhere.
        if (!open && !isSending) onClose(null);
      }}
    >
      <DialogContent
        // The button that opened it is gone by now.
        finalFocus={() => studioMessageBox()}
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto"
      >
        <DialogHeader>
          <DialogTitle>Send to channel</DialogTitle>
          <DialogDescription className="text-sm">
            Only this passage is sent. The thread stays private to you.
          </DialogDescription>
        </DialogHeader>
        <StudioQuoteCard text={passage.text} />
        {choice === null ? (
          <div className="flex min-w-0 flex-col gap-2">
            <Label htmlFor={toId}>To</Label>
            <Command
              query={query}
              onQueryChange={setQuery}
              // Narrowed and ordered by `offeredSendChoices`.
              filter={false}
              onAction={pick}
              className="gap-1.5"
            >
              <CommandInput
                ref={search}
                id={toId}
                autoFocus
                placeholder="Search channels and people"
                className="h-9"
              />
              <div className="max-h-56 overflow-y-auto rounded-md border border-border p-1">
                <CommandList aria-label="Channels and people">
                  <CommandGroup>
                    {offered.label === null ? null : (
                      <CommandGroupLabel>{offered.label}</CommandGroupLabel>
                    )}
                    {offered.choices.map((each) => (
                      <CommandItem
                        key={each.key}
                        value={each.key}
                        label={each.name}
                        className="gap-2"
                      >
                        <ChoiceMark choice={each} />
                        <span dir="auto" title={each.name} className="min-w-0 truncate font-medium">
                          {each.name}
                          {each.kind === "channel" && each.isPrivate ? (
                            <span className="sr-only">, private</span>
                          ) : null}
                        </span>
                        {each.isExternal ? <ExternalBadge /> : null}
                        <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                          {each.detail}
                        </span>
                      </CommandItem>
                    ))}
                  </CommandGroup>
                </CommandList>
                <CommandEmpty>
                  {query.trim() === ""
                    ? "No channels or people yet."
                    : `No channel or person called “${query.trim()}”.`}
                </CommandEmpty>
              </div>
            </Command>
          </div>
        ) : (
          <>
            <div className="flex min-w-0 flex-col gap-2">
              <span className="text-detail font-medium">To</span>
              <div className="flex h-9 min-w-0 items-center rounded-md border border-input px-1.5 dark:bg-inset">
                <span className="flex h-6.5 min-w-0 items-center gap-1.5 rounded-sm bg-muted pr-0.5 pl-1.5 text-sm font-medium">
                  <ChoiceMark choice={choice} />
                  <span dir="auto" title={choice.name} className="min-w-0 truncate">
                    {choice.name}
                  </span>
                  {choice.isExternal ? <ExternalBadge /> : null}
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={`Send somewhere else than ${choice.name}`}
                    disabled={isSending}
                    onClick={unpick}
                    className="text-muted-foreground"
                  >
                    <XIcon aria-hidden="true" />
                  </Button>
                </span>
              </div>
              <p className="text-xs wrap-anywhere text-muted-foreground">{choice.audience}</p>
            </div>
            <div className="flex min-w-0 flex-col gap-2">
              <Label htmlFor={messageId}>Message</Label>
              <Textarea
                ref={message}
                id={messageId}
                dir="auto"
                autoResize
                readOnly={isSending || unsure !== undefined}
                placeholder="Add a message (optional)"
                className="max-h-40 min-h-16"
                value={unsure?.words ?? words}
                onValueChange={setWords}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.repeat) {
                    event.preventDefault();
                    void send();
                  }
                }}
              />
            </div>
          </>
        )}
        {failure === null && unsure !== undefined && !isSending ? (
          <p role="status" className="text-detail wrap-anywhere text-muted-foreground">
            Zeke got no answer the last time, so it may have been sent. Send it again to be sure: it
            never arrives twice.
          </p>
        ) : failure === null ? null : (
          <p role="alert" className="text-detail wrap-anywhere text-destructive">
            {failure}
          </p>
        )}
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={isSending}
            onClick={() => onClose(null)}
          >
            Cancel
          </Button>
          <Button
            type="button"
            disabled={choice === null || isSending}
            onClick={() => {
              void send();
            }}
          >
            {isSending ? "Sending…" : "Send"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ExternalBadge() {
  return (
    <Badge variant="external">
      <span aria-hidden="true">EXT</span>
      <span className="sr-only">Shared with another company</span>
    </Badge>
  );
}

/** Under a reply: where its passages went. */
export function StudioSentPassages({
  sends,
}: {
  readonly sends: ReadonlyArray<StudioPassageSend>;
}) {
  const now = new Date(useNow(60_000));
  const openMessage = useStore(studioPlaces, (s) => s.openMessage);
  return (
    <ul aria-label="Passages you sent" className="flex min-w-0 flex-col gap-2">
      {sends.map(({ id, place, messageId, sentAt }) => (
        <li key={id}>
          <OutcomeRow
            icon={CheckIcon}
            detail={shortWhen(sentAt, now)}
            action={
              openMessage === null ? null : (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  aria-label={`Open the message in ${studioSendPlaceName(place)}`}
                  onClick={() =>
                    openMessage({
                      target: { channelId: place.channelId, messageId, parentMessageId: null },
                      isConversation: place.kind === "dm",
                    })
                  }
                >
                  Open
                </Button>
              )
            }
          >
            Sent to <bdi>{studioSendPlaceName(place)}</bdi>
          </OutcomeRow>
        </li>
      ))}
    </ul>
  );
}
