import type { StudioThreadMessage } from "@zeke/shared";
import { readStudioAskedFor, type StudioPausedTalk } from "@zeke/shared/studioThreadTalks";
import { Fragment, memo, useMemo, useRef } from "react";
import { usePressInPlace } from "../../lib/pressInPlace.ts";
import { studioThreadTitle } from "../../lib/studioProjects.ts";
import { isStudioTalkPaused, studioSentWords } from "../../lib/studioSentMail.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { cn } from "../../lib/utils.ts";
import {
  MarkdownContent,
  type MarkdownLocalLinkResolution,
} from "../file-preview/markdown-content.tsx";
import { Button } from "../ui/button.tsx";
import { StudioCardRow, studioCardClass, studioStrongCardClass } from "./studio-card.tsx";
import { studioColumnClass } from "./studio-chat-layout.ts";

/** What agents write to other threads: in the thread that sent it, and when they go on for long. */

const useThread = (chatId: string | null) =>
  useStudioStore((s) =>
    chatId === null ? undefined : s.chats.find(({ chat }) => chat.chatId === chatId),
  );

/** Another thread's name, which opens it while it is there and not settled. */
export function StudioThreadLink({
  chatId,
  label,
  isOneLine = false,
}: {
  readonly chatId: string | null;
  /** Its title when it is not in the list any more. */
  readonly label: string;
  /** Cut off at the title's own end, in a flex row, instead of going on to the next line. */
  readonly isOneLine?: boolean;
}) {
  const thread = useThread(chatId);
  const actions = useStudioStore((s) => s.actions);
  const nameClass = isOneLine ? "block min-w-0 truncate text-left" : undefined;
  if (thread === undefined) return <bdi className={nameClass}>{label}</bdi>;
  return (
    <Button
      type="button"
      variant="inline"
      size="inline"
      className={cn(
        "font-medium text-foreground underline-offset-4 hover:underline",
        isOneLine ? "min-w-0 shrink" : "text-start wrap-anywhere whitespace-normal",
      )}
      onClick={() => {
        void actions.selectChat(thread.chat.chatId);
      }}
    >
      <bdi className={nameClass}>{studioThreadTitle(thread.chat)}</bdi>
    </Button>
  );
}

/** What the person said that an agent sent a message for. */
export function StudioAskedFor({ message }: { readonly message: StudioThreadMessage }) {
  const said = message.kind === "message" ? readStudioAskedFor(message) : null;
  return said === null ? null : (
    <p className="text-detail wrap-anywhere text-muted-foreground">
      {said.question === undefined
        ? `Because you wrote: “${said.askedFor}”`
        : `Because you answered “${said.askedFor}” to “${said.question}”`}
    </p>
  );
}

function StudioSentCard({
  message,
  onOpenLink,
  resolveLocalLink,
}: {
  readonly message: StudioThreadMessage;
  readonly onOpenLink: (url: string) => void;
  readonly resolveLocalLink: (filePath: string) => MarkdownLocalLinkResolution | null;
}) {
  const { toChatId } = message;
  const receiver = useThread(toChatId);
  const isHeld = useStudioStore((s) => toChatId !== null && (s.heldMailByChat[toChatId] ?? 0) > 0);
  const project = useStudioStore((s) =>
    s.projects.find(({ projectId }) => projectId === receiver?.chat.projectId),
  );
  const actions = useStudioStore((s) => s.actions);
  const title =
    receiver === undefined
      ? (message.toLabel ?? "another thread")
      : studioThreadTitle(receiver.chat);
  const words = studioSentWords(message, receiver, isHeld);
  return (
    <li className={cn(studioStrongCardClass, "flex flex-col gap-3 px-4.5 py-3.5")}>
      <StudioCardRow
        title={
          <span className="flex min-w-0">
            <span className="shrink-0 whitespace-pre">
              {message.state === "cancelled" ? "Message to " : "Sent to "}
            </span>
            <bdi className="min-w-0 truncate">{title}</bdi>
          </span>
        }
        detail={project === undefined ? words : `${project.name} · ${words}`}
        action={
          receiver === undefined ? undefined : (
            <Button
              type="button"
              variant="outline"
              aria-label={`Open ${title}`}
              onClick={() => {
                void actions.selectChat(receiver.chat.chatId);
              }}
            >
              Open
            </Button>
          )
        }
      />
      <div className="flex min-w-0 flex-col gap-2 border-t border-pane-border pt-3">
        <div className="max-h-80 overflow-y-auto">
          <MarkdownContent
            text={message.body}
            onOpenLink={onOpenLink}
            resolveLocalLink={resolveLocalLink}
            className="gap-2 text-reading text-foreground/87"
          />
        </div>
        <StudioAskedFor message={message} />
      </div>
    </li>
  );
}

/** What a run sent to other threads, under its reply. */
export const StudioSentMail = memo(function StudioSentMail({
  runId,
  messages,
  onOpenLink,
  resolveLocalLink,
}: {
  readonly runId: string;
  /** Everything its thread sent. */
  readonly messages: ReadonlyArray<StudioThreadMessage> | undefined;
  readonly onOpenLink: (url: string) => void;
  readonly resolveLocalLink: (filePath: string) => MarkdownLocalLinkResolution | null;
}) {
  const sent = useMemo(
    () => (messages ?? []).filter(({ fromRunId }) => fromRunId === runId),
    [messages, runId],
  );
  return sent.length === 0 ? null : (
    <ul aria-label="Messages to other threads" className="flex min-w-0 flex-col gap-2">
      {sent.map((message) => (
        <StudioSentCard
          key={message.id}
          message={message}
          onOpenLink={onOpenLink}
          resolveLocalLink={resolveLocalLink}
        />
      ))}
    </ul>
  );
});

const pausedQuestions: Readonly<Record<StudioPausedTalk["kind"], string>> = {
  pair: "These two threads have been going back and forth. Keep going?",
  tree: "The threads inside this one have been going back and forth. Keep going?",
  group: "These threads have been going back and forth. Keep going?",
};
/** Of a large group, how many are worth naming. */
const maxThreadsNamed = 3;

function StudioPausedTalkNotice({
  talk,
  chatId,
}: {
  readonly talk: StudioPausedTalk;
  readonly chatId: string;
}) {
  const actions = useStudioStore((s) => s.actions);
  const busyAction = useStudioStore((s) => s.busyAction);
  // The top of a tree asks for what is inside it. Once that is settled its other threads do, and
  // beside it any that wrote to one inside it.
  const isInside = useThread(chatId)?.chat.parentChatId != null;
  const isTop = !isInside && talk.threads[0]?.chatId === chatId;
  const question =
    talk.kind === "tree" && !isTop ? pausedQuestions.group : pausedQuestions[talk.kind];
  const others = talk.threads.filter((thread) => thread.chatId !== chatId);
  const more = others.length - maxThreadsNamed;
  const box = useRef<HTMLElement>(null);
  usePressInPlace(box);
  return (
    <section
      ref={box}
      aria-label="Threads are waiting for you"
      className={cn(
        studioCardClass,
        "flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 py-2",
      )}
    >
      <p className="min-w-0 flex-1 basis-64 text-detail text-foreground">
        {question}
        <span className="block wrap-anywhere text-muted-foreground">
          {others.length === 0 ? null : (
            <>
              This one and{" "}
              {others.slice(0, maxThreadsNamed).map((thread, index) => (
                <Fragment key={thread.chatId}>
                  {index === 0 ? null : ", "}
                  <StudioThreadLink chatId={thread.chatId} label={`“${thread.title}”`} />
                </Fragment>
              ))}
              {more > 0 ? ` and ${more} more` : ""} ·{" "}
            </>
          )}
          {talk.waiting === 1 ? "1 message waits" : `${talk.waiting} messages wait`}
        </span>
      </p>
      <span className="ml-auto flex shrink-0 items-center gap-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={busyAction}
          onClick={() => {
            void actions.decideTalk(talk, "stop");
          }}
        >
          Stop
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busyAction}
          onClick={() => {
            void actions.decideTalk(talk, "keep_going");
          }}
        >
          Keep going
        </Button>
      </span>
    </section>
  );
}

/** Above the message box of each thread that asks: whether they may keep going. */
export function StudioPausedTalks({ chatId }: { readonly chatId: string }) {
  const pausedTalks = useStudioStore((s) => s.pausedTalks);
  const mine = pausedTalks.filter((talk) => isStudioTalkPaused([talk], chatId));
  return mine.length === 0 ? null : (
    <div className={cn(studioColumnClass, "mb-2 flex max-h-40 flex-col gap-2 overflow-y-auto")}>
      {mine.map((talk) => (
        <StudioPausedTalkNotice
          key={`${talk.kind} ${talk.threads.map((thread) => thread.chatId).join(" ")}`}
          talk={talk}
          chatId={chatId}
        />
      ))}
    </div>
  );
}
