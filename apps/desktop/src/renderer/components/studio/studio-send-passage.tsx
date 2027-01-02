import type { StudioPassageSend } from "@zeke/shared/studioPassages";
import { CheckIcon, UsersIcon, XIcon } from "lucide-react";
import { useId, useMemo, useRef, useState } from "react";
import { useStore } from "zustand";
import { shortWhen } from "../../lib/messageGroups.ts";
import { readQuickSwitcherRecents } from "../../lib/quickSwitcherRecents.ts";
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
  readonly onClose: () => void;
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
  /** By place: a try that got no answer may have arrived there, and must not arrive twice. */
  const ids = useRef(new Map<string, string>());
  const message = useRef<HTMLTextAreaElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [toId, messageId] = [useId(), useId()];
  const offered = offeredSendChoices(choices, query, recentIds);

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
    if (choice === null || isSending) return;
    const id = ids.current.get(choice.key) ?? crypto.randomUUID();
    ids.current.set(choice.key, id);
    setIsSending(true);
    setFailure(null);
    const outcome = await sendPassage({
      id,
      chatId,
      messageId: passage.messageId,
      passage: passage.text,
      words,
      to:
        choice.kind === "person"
          ? { kind: "person", userId: choice.id }
          : { kind: choice.kind, channelId: choice.id },
      placeName: choice.name,
    });
    setIsSending(false);
    if (outcome.kind === "failed") setFailure(outcome.reason);
    else onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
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
                        <span
                          dir="auto"
                          title={each.name}
                          className="min-w-0 truncate font-medium"
                        >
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
                    size="icon-sm"
                    aria-label={`Send somewhere else than ${choice.name}`}
                    disabled={isSending}
                    onClick={unpick}
                    className="size-5.5 text-muted-foreground"
                  >
                    <XIcon aria-hidden="true" className="size-3" />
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
                readOnly={isSending}
                placeholder="Add a message (optional)"
                className="max-h-40 min-h-16"
                value={words}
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
        {failure === null ? null : (
          <p role="alert" className="text-detail wrap-anywhere text-destructive">
            {failure}
          </p>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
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
export function StudioSentPassages({ sends }: { readonly sends: ReadonlyArray<StudioPassageSend> }) {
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
            Sent to <bdi>{place.kind === "channel" ? `# ${place.name}` : place.name}</bdi>
          </OutcomeRow>
        </li>
      ))}
    </ul>
  );
}
