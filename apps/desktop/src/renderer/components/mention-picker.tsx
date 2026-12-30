import { AtSignIcon } from "lucide-react";
import { type RefObject, useState } from "react";
import { spacedChannelName } from "@zeke/shared/channelNames";
import { slackPictureUrl } from "@zeke/shared/slackPictures";
import { type EmojiChoices, emojiTrigger } from "../lib/emojiSuggestions.ts";
import { type MentionCandidate, writtenName } from "../lib/mentions.ts";
import type { Presence } from "../lib/useLive.ts";
import { EmojiSuggestionItems } from "./composer-emoji-suggestions.tsx";
import { InitialAvatar, PresenceDot } from "./person-avatar.tsx";
import { SlackMark } from "./slack-mark.tsx";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "./ui/alert-dialog.tsx";
import { Button } from "./ui/button.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";
import {
  TriggerMenuContent,
  type TriggerMenuController,
  TriggerMenuItem,
  TriggerMenuList,
  TriggerMenuSeparator,
  TriggerMenuStatus,
} from "./ui/trigger-menu.tsx";

/**
 * What the text box shows for mentions (`message-composer.tsx` holds the
 * picker's controller, what was picked and the warning's state): the
 * picker's list above the box, and the question before `@channel` or
 * `@here` goes to a big channel. The rules are in `lib/mentions.ts`.
 */

/**
 * What the text box needs for mentions, worked out once by the page: who
 * the picker offers, whether `@channel` and `@here` exist here (a channel,
 * not a conversation), the channel's name and how many people are in it,
 * for the picker's words and the warning, and each person's presence.
 */
export interface ComposerMentions {
  readonly candidates: ReadonlyArray<MentionCandidate>;
  readonly inChannel: boolean;
  readonly channelName: string;
  readonly peopleInChannel: number;
  readonly presenceOf: (userId: string) => Presence | undefined;
  /** Called when the picker opens, to load what it lists if it is missing. */
  readonly onPickerOpen?: () => void;
  /** Present when more Slack-only people exist beyond the initial page cap: searches the server as the user types `@...`. */
  readonly onSearchSlackPeople?: (query: string) => Promise<void>;
}

/** No one to mention: a box with no picker people (tests, and a page that has none). */
export const noComposerMentions: ComposerMentions = {
  candidates: [],
  inChannel: false,
  channelName: "",
  peopleInChannel: 0,
  presenceOf: () => undefined,
};

/**
 * The picker's list, above the text box (`anchor`). After `@`: the
 * channel's people, then anyone else it may name, each with "Not in this
 * channel" at the right, then in a channel a line and `@channel` and
 * `@here`; picking a person inserts their name as `writtenName` writes it,
 * and calls `onPick`. After `:` and two letters, the emoji it offers
 * (`emoji`, `lib/emojiSuggestions.ts`). Goes inside the composer's
 * `TriggerMenu`.
 *
 * The people are drawn whenever the trigger is not `:`, closed included:
 * the menu decides whether to open from the items drawn when `@` is typed,
 * before React draws again. While the trigger is `:` the emoji are the
 * menu's data, and only those it shows are drawn.
 */
export function MentionPickerContent({
  mentions,
  emoji,
  anchor,
  label,
  picturePlace,
  onPick,
}: {
  mentions: ComposerMentions;
  emoji: EmojiChoices;
  anchor: HTMLElement | null;
  /** The list's name: "Mention", or "Emoji" while it offers emoji. */
  label: string;
  /** Account and workspace ids, used to load Slack avatars for Slack-only candidates. */
  picturePlace?: { readonly accountId: string; readonly workspaceId: string };
  /** `at`: where in the text the name is about to be written (its `@`). */
  onPick: (candidate: MentionCandidate, at: number) => void;
}) {
  const place = spacedChannelName(mentions.channelName);
  const mentionItems = (
    <>
      {mentions.candidates.map((candidate) => {
        const picture =
          candidate.slack === true && candidate.hasPicture && picturePlace !== undefined
            ? slackPictureUrl({
                accountId: picturePlace.accountId,
                workspaceId: picturePlace.workspaceId,
                slackPersonId: candidate.userId,
              })
            : null;
        return (
          <TriggerMenuItem
            key={candidate.userId}
            value={candidate.userId}
            label={writtenName(candidate.name)}
            onSelect={(_, details) => onPick(candidate, details.match.start)}
          >
            <InitialAvatar
              userId={candidate.userId}
              name={candidate.name}
              size="2xs"
              picture={picture}
              lazy
            />
            <span className="min-w-0 truncate font-medium">{candidate.name}</span>
            {candidate.slack === true ? (
              <SlackCandidateLabel company={candidate.company} inChannel={candidate.inChannel} />
            ) : (
              <>
                <PresenceDot presence={mentions.presenceOf(candidate.userId)} />
                {candidate.inChannel ? null : (
                  <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                    Not in this channel
                  </span>
                )}
              </>
            )}
          </TriggerMenuItem>
        );
      })}
      {mentions.inChannel ? (
        <>
          {mentions.candidates.length > 0 ? <TriggerMenuSeparator /> : null}
          <TriggerMenuItem value="channel" label="channel">
            <span className="font-medium">@channel</span>
            <span className="min-w-0 truncate text-xs text-muted-foreground">
              Everyone in {place}
            </span>
          </TriggerMenuItem>
          <TriggerMenuItem value="here" label="here">
            <span className="font-medium">@here</span>
            <span className="min-w-0 truncate text-xs text-muted-foreground">
              Everyone online in {place}
            </span>
          </TriggerMenuItem>
        </>
      ) : null}
    </>
  );
  return (
    <TriggerMenuContent side="top" align="start" anchor={anchor} aria-label={label}>
      {/* Inside the popup, so it is on the page only while the popup is. */}
      <TriggerMenuStatus />
      <TriggerMenuList>
        {(state) =>
          state.trigger === emojiTrigger.char ? (
            <EmojiSuggestionItems
              values={state.items.flatMap((item) =>
                typeof item === "object" && "value" in item ? [item.value] : [],
              )}
              choices={emoji}
            />
          ) : (
            mentionItems
          )
        }
      </TriggerMenuList>
    </TriggerMenuContent>
  );
}

/**
 * Calm trailing label for a Slack-only mention candidate: "Example Partner · Slack"
 * for an external Slack Connect person, "Slack" for an internal teammate in the
 * channel, or "Slack · Not in this channel" for an internal teammate outside it.
 */
function SlackCandidateLabel({
  company,
  inChannel,
}: {
  company: string | null;
  inChannel: boolean;
}) {
  return (
    <span className="ml-auto flex min-w-0 shrink-0 items-center gap-1 text-xs text-muted-foreground">
      <SlackMark className="size-[10px] shrink-0" />
      {company !== null ? (
        <>
          <span className="max-w-[140px] truncate" title={company}>
            {company}
          </span>
          <span className="shrink-0">· Slack</span>
        </>
      ) : inChannel ? (
        <span>Slack</span>
      ) : (
        <span>Slack · Not in this channel</span>
      )}
    </span>
  );
}

/**
 * "@", last in the box's bottom row: opens the picker (`picker`) as typing
 * "@" would. A press keeps the caret in the text, where "@" goes.
 */
export function MentionButton({
  textarea,
  picker,
  disabled,
  label = "Mention someone",
}: {
  textarea: RefObject<HTMLTextAreaElement | null>;
  picker: TriggerMenuController;
  disabled: boolean;
  label?: string;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon-row"
            className="w-7 text-muted-foreground"
            aria-label={label}
            disabled={disabled}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              textarea.current?.focus();
              void picker.open({ trigger: "@" });
            }}
          />
        }
      >
        <AtSignIcon aria-hidden="true" />
      </TooltipTrigger>
      <TooltipContent side="top">{label}</TooltipContent>
    </Tooltip>
  );
}

/**
 * The question before `@channel` or `@here` goes to a channel of six
 * people or more (`broadcastToAsk`): "Notify all 8 people in
 * # design?" for `@channel`, "Notify everyone online in # design?" for
 * `@here`. "Edit message" goes back to the text, which stays as it was;
 * "Send anyway" sends it. For an edit (`saving`), the words are of saving:
 * "Save anyway", and saving is what notifies.
 */
export function BroadcastWarning({
  broadcast,
  mentions,
  saving = false,
  onEdit,
  onSend,
}: {
  broadcast: "channel" | "here" | null;
  mentions: ComposerMentions;
  /** Whether the text is an edit being saved rather than a message being sent. */
  saving?: boolean;
  onEdit: () => void;
  onSend: () => Promise<unknown> | undefined;
}) {
  // The words stay while the dialog closes.
  const [shown, setShown] = useState(broadcast);
  if (broadcast !== null && broadcast !== shown) {
    setShown(broadcast);
  }
  const place = spacedChannelName(mentions.channelName);
  return (
    <AlertDialog
      open={broadcast !== null}
      onOpenChange={(open) => {
        if (!open) {
          onEdit();
        }
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {shown === "here"
              ? `Notify everyone online in ${place}?`
              : `Notify all ${mentions.peopleInChannel} people in ${place}?`}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {saving
              ? shown === "here"
                ? "Saving @here sends a notification to everyone online in the channel, whatever their usual setting."
                : "Saving @channel sends a notification to everyone in the channel, whatever their usual setting."
              : shown === "here"
                ? "@here sends a notification to everyone online in the channel, whatever their usual setting."
                : "@channel sends a notification to everyone in the channel, whatever their usual setting."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Edit message</AlertDialogCancel>
          <AlertDialogAction action={onSend}>
            {saving ? "Save anyway" : "Send anyway"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
