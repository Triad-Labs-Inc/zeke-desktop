import type { StudioThreadMessage } from "@zeke/shared";
import { studioQuestionStatus } from "@zeke/shared/studioQuestions";
import { memo, useEffect, useMemo, useRef } from "react";
import { keepQuestionAnsweringTo } from "../../lib/studioQuestionAnswers.ts";
import {
  forgetHeard,
  goToStudioQuestion,
  insideKey,
  isFirstHeard,
  keepWantedStudioQuestionIn,
} from "../../lib/studioQuestionFocus.ts";
import {
  type StudioQuestionInside,
  studioQuestionsInside,
  studioQuestionTitle,
} from "../../lib/studioQuestionView.ts";
import { isStudioThreadSettled } from "../../lib/studioSettled.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { openStudioThread } from "../../lib/studioThreadOpen.ts";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import { studioCardClass } from "./studio-card.tsx";
import { studioColumnClass } from "./studio-chat-layout.ts";
import { StudioQuestionLine } from "./studio-question-card.tsx";

/** What is said about agents' questions around the conversation they are in. */

const useQuestionsInside = (chatId: string | null): ReadonlyArray<StudioQuestionInside> => {
  const questions = useStudioStore((s) => s.questionsForPerson);
  const chats = useStudioStore((s) => s.chats);
  return useMemo(
    () => (chatId === null ? [] : studioQuestionsInside(chatId, questions, chats)),
    [chatId, questions, chats],
  );
};

const fromWords = (count: number) => (count === 1 ? "Question from" : `${count} questions from`);

/** In a main thread: which threads inside it need the person, each with the way there. */
export function StudioQuestionsInsideNotice({ chatId }: { readonly chatId: string }) {
  const inside = useQuestionsInside(chatId);
  if (inside.length === 0) {
    return null;
  }
  return (
    <section
      aria-label="Questions from threads inside this one"
      className={cn(studioColumnClass, studioCardClass, "mb-2 max-h-40 overflow-y-auto")}
    >
      <ul className="divide-y divide-border">
        {inside.map((thread) => (
          <li key={thread.chatId} className="flex min-w-0 items-center gap-3 px-4 py-2">
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <StudioQuestionLine name={thread.title}>
                {fromWords(thread.questions.length)}
              </StudioQuestionLine>
              <InsideQuestionTitle question={thread.questions[0]} />
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-label={`Open ${thread.title} to answer`}
              onClick={() => openStudioThread(thread.chatId)}
            >
              Open
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function InsideQuestionTitle({ question }: { readonly question: StudioThreadMessage | undefined }) {
  const title = useMemo(
    () => (question === undefined ? "" : studioQuestionTitle(question)),
    [question],
  );
  return title === "" ? null : (
    // In line with the words above it: a dot and its gap.
    <p className="ps-4 text-detail text-muted-foreground">
      <bdi className="block truncate text-left">{title}</bdi>
    </p>
  );
}

/** Names the message box's note for its `aria-describedby`. */
export const studioQuestionNoteId = "studio-question-note";

/** Over the message box while its thread has a question open. */
export function StudioQuestionNote({ questionId }: { readonly questionId: string }) {
  return (
    <p className={cn(studioColumnClass, "px-1.5 py-1.5 text-xs text-muted-foreground")}>
      <span id={studioQuestionNoteId}>Sending a message goes on without answering.</span>{" "}
      <Button
        type="button"
        variant="inline"
        size="inline"
        onClick={() => goToStudioQuestion(questionId)}
        className="text-xs underline underline-offset-2 hover:text-foreground"
      >
        Show question
      </Button>
    </p>
  );
}

/**
 * Tells a screen reader of each new question once, and lets go of what the
 * window kept for questions that are open no more. After the conversation in the
 * page, so a card that took the focus has already been heard.
 */
export const StudioQuestionWatch = memo(function StudioQuestionWatch({
  isCovered,
}: {
  /** Settings lies over the page, where nothing would be read out. */
  readonly isCovered: boolean;
}) {
  const chatId = useStudioStore((s) => (s.activeView === "chats" ? s.selectedChatId : null));
  const asked = useStudioStore((s) =>
    chatId === null || isStudioThreadSettled(s, chatId)
      ? undefined
      : s.chatPages[chatId]?.questions,
  );
  const inside = useQuestionsInside(chatId);
  const voice = useRef<HTMLParagraphElement>(null);

  useEffect(() => keepWantedStudioQuestionIn(chatId), [chatId]);

  const scope = useStudioStore((s) => (s.snapshotLoaded ? s.scope : null));
  const questionsForPerson = useStudioStore((s) => s.questionsForPerson);
  const openIds = useRef<ReadonlySet<string>>(new Set());
  // Before the next one, whose words it would otherwise take away again.
  useEffect(() => {
    if (scope === null) {
      return;
    }
    const nowOpen = new Set(questionsForPerson.map(({ id }) => id));
    const closed = [...openIds.current].filter((id) => !nowOpen.has(id));
    openIds.current = nowOpen;
    if (closed.length > 0) {
      forgetHeard(closed);
      voice.current?.replaceChildren();
    }
    keepQuestionAnsweringTo(nowOpen);
  }, [scope, questionsForPerson]);

  useEffect(() => {
    if (isCovered) {
      return;
    }
    // A message they sent or declined is over, also when no turn took their answer.
    const isOpen = new Set(questionsForPerson.map(({ id }) => id));
    const words = [
      ...(asked ?? [])
        .filter(
          (entry) => studioQuestionStatus(entry) === "with_person" && isOpen.has(entry.question.id),
        )
        .filter(({ question }) => isFirstHeard(question.id))
        .map(({ question }) => `Needs your answer: ${studioQuestionTitle(question)}`),
      ...inside
        .filter(
          // Every one is noted, not only the first that is new.
          ({ questions }) => questions.filter(({ id }) => isFirstHeard(insideKey(id))).length > 0,
        )
        .map(
          ({ title, questions }) =>
            `${fromWords(questions.length)} ${title} ${questions.length === 1 ? "needs" : "need"} your answer`,
        ),
    ];
    if (words.length > 0 && voice.current !== null) {
      // Made anew, so the same words are said again.
      voice.current.replaceChildren(words.join(". "));
    }
  }, [asked, inside, isCovered, questionsForPerson]);

  return <p ref={voice} role="status" data-studio-question-voice="" className="sr-only" />;
});
