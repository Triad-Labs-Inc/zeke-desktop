import type { StudioRun } from "@zeke/shared";
import { isTerminalRunStatus } from "@zeke/shared/studioState";
import {
  studioSendAudience,
  studioSendPlaceName,
  studioSendQuestion,
  studioSendReasonText,
  type StudioWorkspaceSend,
} from "@zeke/shared/studioWorkspaceSends";
import { CheckIcon, HashIcon, type LucideIcon, XIcon } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "zustand";
import type { StudioAnswerSendRequest } from "../../../studioIpc.ts";
import { type MentionNames, toSentText, toTypedText } from "../../lib/mentions.ts";
import { shortWhen } from "../../lib/messageGroups.ts";
import { studioPlaces } from "../../lib/studioPlaces.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { useNow } from "../../lib/useNow.ts";
import { MessageText } from "../message-text.tsx";
import { SentByAgentLine } from "../sent-by-agent-line.tsx";
import { Button } from "../ui/button.tsx";
import { Textarea } from "../ui/textarea.tsx";

/**
 * A message an agent sends to a channel or direct message as the person: what they are asked
 * before it goes, and one line for what became of it. The app's words are outside the box
 * with the agent's.
 */

const openLink = (url: string) => {
  window.zeke.openMessageLink(url).catch(() => undefined);
};

/** What the message's mentions show by, as they will where it is sent. */
const useMentionNamesFor = (send: StudioWorkspaceSend): MentionNames => {
  const places = useStore(studioPlaces, (s) => s.places);
  const readerId = useStudioStore((s) => s.scope?.accountId ?? "");
  const isChannel = send.place.kind === "channel";
  return useMemo(
    () => ({
      people: new Map(
        places.flatMap(({ target, title }) =>
          target.kind === "person" ? [[target.id, { name: title, slack: false }]] : [],
        ),
      ),
      channel: isChannel,
      here: isChannel,
      readerId,
      readerMentioned: false,
    }),
    [places, isChannel, readerId],
  );
};

export function StudioSendRequest({
  send,
  line,
  saving,
  keptText,
  onTextChange,
  onAnswer,
}: {
  readonly send: StudioWorkspaceSend;
  /** The app's own mark of something that waits for the person. */
  readonly line: ReactNode;
  readonly saving: "send" | "skip" | null;
  /** What the person had made of it, or was about to, before they left. */
  readonly keptText: string | null;
  readonly onTextChange: (text: string | null) => void;
  readonly onAnswer: (action: StudioAnswerSendRequest["action"]) => void;
}) {
  const { place, agent } = send;
  const mentions = useMentionNamesFor(send);
  const isChannel = place.kind === "channel";
  const [edit, setEdit] = useState(() => (keptText === null ? null : startOf(keptText)));
  const editButton = useRef<HTMLButtonElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const isEditing = edit !== null;
  const wasEditing = useRef(isEditing);
  useEffect(() => {
    if (isEditing === wasEditing.current) return;
    wasEditing.current = isEditing;
    if (isEditing) {
      box.current?.focus();
      box.current?.setSelectionRange(box.current.value.length, box.current.value.length);
    } else {
      editButton.current?.focus();
    }
  }, [isEditing]);

  /** The text as the box shows it, with the people it names by name. */
  function startOf(text: string) {
    return toTypedText(
      text,
      new Map([...mentions.people].map(([id, { name }]) => [id, name])),
      isChannel,
    );
  }
  const isSaving = saving !== null;
  const question = studioSendQuestion(place);
  const audience = (
    <span className="min-w-0 text-xs wrap-anywhere text-muted-foreground">
      <bdi>{studioSendAudience(place)}</bdi>
    </span>
  );
  const mayHaveArrived =
    send.isUnsure && !isSaving ? (
      <p className="text-detail wrap-anywhere text-muted-foreground">
        Zeke got no answer the last time, so it may have been sent. Send it again to be sure: it
        never arrives twice.
      </p>
    ) : null;

  if (edit !== null) {
    const text = toSentText(edit.text, edit.picked, isChannel);
    return (
      <div className="flex min-w-0 flex-col gap-3 px-4.5 pt-4 pb-4.5">
        <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <h3 dir="auto" className="text-heading font-semibold wrap-anywhere text-foreground">
            {question}
          </h3>
          {audience}
        </div>
        <Textarea
          ref={box}
          aria-label="Message"
          dir="auto"
          autoResize
          readOnly={isSaving}
          className="max-h-80 min-h-20"
          value={edit.text}
          onValueChange={(typed) => {
            setEdit({ ...edit, text: typed });
            onTextChange(toSentText(typed, edit.picked, isChannel));
          }}
        />
        <p className="text-xs text-muted-foreground">
          It will still say “Sent by <bdi>{agent}</bdi>”.
        </p>
        {mayHaveArrived}
        <span className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            disabled={isSaving || text.trim() === ""}
            onClick={() => onAnswer({ kind: "send", text })}
          >
            {saving === "send" ? "Sending…" : "Send"}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={isSaving}
            onClick={() => {
              setEdit(null);
              onTextChange(null);
            }}
          >
            Cancel
          </Button>
        </span>
      </div>
    );
  }
  return (
    <div className="flex min-w-0 flex-col gap-3 px-4.5 pt-4 pb-4.5">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1">
        {line}
        {audience}
      </div>
      <h3 dir="auto" className="text-heading font-semibold wrap-anywhere text-foreground">
        {question}
      </h3>
      <div className="max-h-80 min-w-0 overflow-y-auto rounded-md border border-border bg-background px-3.5 py-2.5 text-sm text-foreground dark:bg-card-fill">
        <div dir="auto">
          <MessageText text={send.text} onOpenLink={openLink} mentions={mentions} />
        </div>
        <SentByAgentLine agent={agent} />
      </div>
      {place.alsoInChannel ? (
        <p className="text-xs text-muted-foreground">This reply also shows in the channel.</p>
      ) : null}
      {send.reasons.length === 0 ? null : (
        <ul className="flex flex-col gap-1 text-detail text-foreground">
          {send.reasons.map((reason) => (
            <li key={reason.kind} dir="auto" className="wrap-anywhere">
              {studioSendReasonText(reason, place)}
            </li>
          ))}
        </ul>
      )}
      {mayHaveArrived}
      <span className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          disabled={isSaving}
          onClick={() => onAnswer({ kind: "send", text: send.text })}
        >
          {saving === "send" ? "Sending…" : "Send"}
        </Button>
        <Button
          ref={editButton}
          type="button"
          variant="outline"
          size="sm"
          disabled={isSaving}
          onClick={() => setEdit(startOf(send.text))}
        >
          Edit
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={isSaving}
          onClick={() => onAnswer({ kind: "decline" })}
        >
          {saving === "skip" ? "Declining…" : "Decline"}
        </Button>
      </span>
    </div>
  );
}

/** What became of something an agent did, or asked to do, in the workspace. */
export function OutcomeRow({
  icon: Icon,
  children,
  detail,
  action,
}: {
  readonly icon: LucideIcon;
  readonly children: ReactNode;
  readonly detail: ReactNode;
  readonly action?: ReactNode;
}) {
  return (
    <div className="flex min-w-0 items-center gap-2 text-detail text-foreground">
      <Icon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
        <span className="min-w-0 font-medium wrap-anywhere">{children}</span>
        <span className="min-w-0 text-xs wrap-anywhere text-muted-foreground">{detail}</span>
      </span>
      {action}
    </div>
  );
}

/** What became of one. `closed`: why one that waited can't be sent any more. */
export function StudioSendOutcome({
  send,
  isUnderWay = false,
  closed,
}: {
  readonly send: StudioWorkspaceSend;
  /** Whether the run that sends it by itself is still at work. */
  readonly isUnderWay?: boolean;
  readonly closed?: ReactNode;
}) {
  const openMessage = useStore(studioPlaces, (s) => s.openMessage);
  const now = new Date(useNow(60_000));
  const { status, place, messageId, settledAt } = send;
  const name = <bdi>{studioSendPlaceName(place)}</bdi>;
  switch (status) {
    case "sent": {
      const { channelId } = place;
      return (
        <OutcomeRow
          icon={CheckIcon}
          detail={settledAt === null ? null : shortWhen(settledAt, now)}
          action={
            openMessage === null || channelId === null || messageId === null ? undefined : (
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-label={`Open the message in ${studioSendPlaceName(place)}`}
                onClick={() =>
                  openMessage({
                    target: {
                      channelId,
                      messageId,
                      parentMessageId: place.replyTo?.messageId ?? null,
                    },
                    isConversation: place.kind === "dm",
                  })
                }
              >
                Open
              </Button>
            )
          }
        >
          Sent to {name}
        </OutcomeRow>
      );
    }
    case "declined":
      return (
        <OutcomeRow icon={XIcon} detail="You declined it">
          Not sent to {name}
        </OutcomeRow>
      );
    case "failed":
      return (
        <OutcomeRow
          icon={place.kind === "channel" ? HashIcon : XIcon}
          detail={(send.failure ?? "").replace(/\.$/u, "")}
        >
          Couldn’t send to {name}
        </OutcomeRow>
      );
    default:
      return status === "sending" && isUnderWay ? (
        <OutcomeRow icon={CheckIcon} detail={null}>
          Sending to {name}…
        </OutcomeRow>
      ) : status === "sending" || send.isUnsure ? (
        <OutcomeRow icon={XIcon} detail="Zeke got no answer, so look there before sending it again">
          May not have been sent to {name}
        </OutcomeRow>
      ) : (
        <OutcomeRow icon={XIcon} detail={closed}>
          Not sent to {name}
        </OutcomeRow>
      );
  }
}

/** What a run sent to channels and direct messages without asking, under its reply. */
export function StudioSentToWorkspace({
  run,
  sends,
}: {
  readonly run: StudioRun;
  readonly sends: ReadonlyArray<StudioWorkspaceSend> | undefined;
}) {
  return sends === undefined ? null : (
    <ul aria-label="Messages sent as you" className="flex min-w-0 flex-col gap-2">
      {sends.map((send) => (
        <li key={send.id}>
          <StudioSendOutcome send={send} isUnderWay={!isTerminalRunStatus(run.status)} />
        </li>
      ))}
    </ul>
  );
}
