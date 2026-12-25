import type { StudioThreadMessage } from "@zeke/shared";
import {
  savedStudioQuestion,
  studioQuestionStatus,
  type StudioThreadQuestion,
} from "@zeke/shared/studioQuestions";
import { isThreadMessageFromPerson } from "@zeke/shared/studioState";
import {
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { StudioQuestionReply } from "../../../studioIpc.ts";
import { GeneratedQuestion } from "../../lib/generatedUi/generated-question.tsx";
import {
  forgetQuestionDraft,
  keepQuestionDraft,
  readQuestionDraft,
} from "../../lib/studioQuestionDrafts.ts";
import {
  isFocusNowhere,
  leaveStudioQuestion,
  meetStudioQuestion,
} from "../../lib/studioQuestionFocus.ts";
import { studioQuestionClosedBy, studioQuestionTitle } from "../../lib/studioQuestionView.ts";
import { studioThreadTitle } from "../../lib/studioProjects.ts";
import { studioStore, useStudioStore } from "../../lib/studioStore.ts";
import { cn } from "../../lib/utils.ts";
import { studioCardClass, studioStrongCardClass } from "./studio-card.tsx";

/**
 * A question an agent asked, where its thread asked it. The words that say
 * who asks and what became of it are the app's own and always outside the
 * part the agent laid out, which is cut off at its edges.
 */

/** The app's own line over a question: amber, so nothing an agent writes looks like it. */
export function StudioQuestionLine({ children }: { readonly children: ReactNode }) {
  return (
    <p
      dir="ltr"
      className="flex min-w-0 items-center gap-2 text-detail font-medium text-needs-answer"
    >
      <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-needs-answer" />
      <span className="min-w-0 truncate">{children}</span>
    </p>
  );
}

/** What the person did last with an open question, for when it closes or fails. */
interface Attempt {
  isShown: boolean;
  isAnswered: boolean;
  /** What had the focus when Send or Skip was pressed. */
  pressed: HTMLElement | null;
}

function OpenQuestion({
  question,
  card,
  onLeave,
}: {
  readonly question: StudioThreadMessage;
  readonly card: { readonly current: HTMLElement | null };
  /** Called just before this goes from the page, while the focus is still where it was. */
  readonly onLeave: (attempt: Attempt) => void;
}) {
  const [scope] = useState(() => studioStore.getState().scope);
  const [keptDrafts] = useState(() =>
    scope === null ? undefined : readQuestionDraft(scope, question.id),
  );
  const [saving, setSaving] = useState<"send" | "skip" | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const attemptRef = useRef<Attempt>({ isShown: true, isAnswered: false, pressed: null });

  useLayoutEffect(() => {
    const attempt = attemptRef.current;
    attempt.isShown = true;
    return () => {
      attempt.isShown = false;
      onLeave(attempt);
    };
  }, [onLeave]);

  useEffect(() => {
    if (problem !== null && isFocusNowhere()) {
      attemptRef.current.pressed?.focus();
    }
  }, [problem]);

  const keepDrafts = useCallback(
    (drafts: unknown) => {
      if (scope !== null) keepQuestionDraft(scope, question.id, drafts);
    },
    [scope, question.id],
  );

  const answer = async (reply: StudioQuestionReply) => {
    const attempt = attemptRef.current;
    const focused = document.activeElement;
    attempt.pressed =
      focused instanceof HTMLElement && card.current?.contains(focused) === true ? focused : null;
    attempt.isAnswered = true;
    setProblem(null);
    setSaving(reply.kind === "skip" ? "skip" : "send");
    const { actions } = studioStore.getState();
    if (await actions.answerQuestion(question.id, reply)) {
      // The card changes once main tells every window.
      return;
    }
    attempt.isAnswered = false;
    // The reason belongs in the card; with the card gone, it stays where the page shows errors.
    if (attempt.isShown) {
      setProblem(studioStore.getState().actionError ?? "Could not send your answer. Try again.");
      actions.dismissError();
    }
    setSaving(null);
    // Reported, so it holds none of what was asked or answered.
    throw new Error("An answer to a Studio question was not saved.");
  };

  return (
    <>
      <div className="flex min-w-0 items-center justify-between gap-3 px-4.5 pt-4">
        <StudioQuestionLine>Needs your answer</StudioQuestionLine>
        <span role="status" className="shrink-0 text-detail text-muted-foreground">
          {saving === null ? null : saving === "skip" ? "Skipping…" : "Sending your answer…"}
        </span>
      </div>
      <div dir="auto" className="overflow-hidden px-4.5 pt-2.5 pb-4.5">
        <GeneratedQuestion
          questionKey={question.id}
          saved={savedStudioQuestion(question)}
          disabled={saving !== null}
          keptDrafts={keptDrafts}
          onDraftsChange={keepDrafts}
          onSend={(answers) => answer({ kind: "answers", answers })}
          onSendWords={(text) => answer({ kind: "words", text })}
          onSkip={() => answer({ kind: "skip" })}
        />
      </div>
      {problem === null ? null : (
        <p role="alert" className="px-4.5 pb-4 text-detail wrap-anywhere text-destructive">
          {problem}
        </p>
      )}
    </>
  );
}

const quoted = (name: string) => (
  <>
    “<bdi>{name}</bdi>”
  </>
);

/** What became of a question, in the app's words. */
function QuestionOutcome({ entry }: { readonly entry: StudioThreadQuestion }) {
  const { question, answer } = entry;
  const status = studioQuestionStatus(entry);
  const parentTitle = useStudioStore((s) => {
    const parent = s.chats.find(({ chat }) => chat.chatId === question.toChatId);
    return parent === undefined ? null : studioThreadTitle(parent.chat);
  });
  const closedBy = useStudioStore((s) =>
    status !== "closed" || question.fromChatId === null
      ? null
      : studioQuestionClosedBy(question, s.chatPages[question.fromChatId]?.runs ?? []),
  );
  switch (status) {
    case "with_parent":
      return parentTitle === null ? (
        <>Waiting for the thread above to answer</>
      ) : (
        <>Waiting for {quoted(parentTitle)} to answer</>
      );
    case "answered":
      return answer === null || isThreadMessageFromPerson(answer) ? (
        <>You answered</>
      ) : (
        <>Answered by the thread {quoted(answer.fromLabel)}</>
      );
    case "skipped":
      return <>You skipped this question</>;
    case "closed":
      return closedBy === "stopped" ? (
        <>Closed when the thread was stopped</>
      ) : closedBy === "went_on" ? (
        <>Closed when you went on without answering</>
      ) : (
        <>Closed without an answer</>
      );
    default:
      return null;
  }
}

/** Drawn again only when its question changes, never while text streams in around it. */
export const StudioQuestionCard = memo(function StudioQuestionCard({
  entry,
}: {
  readonly entry: StudioThreadQuestion;
}) {
  const { question, answer } = entry;
  const status = studioQuestionStatus(entry);
  const isOpen = status === "with_person";
  const title = useMemo(() => studioQuestionTitle(question), [question]);
  const cardRef = useRef<HTMLElement>(null);
  /** Where the focus belongs once an open question has gone. */
  const focusAfterRef = useRef<"next" | "here" | null>(null);
  const wasOpenRef = useRef(false);
  const noteLeave = useCallback(({ isAnswered, pressed }: Attempt) => {
    const isInside = cardRef.current?.contains(document.activeElement) === true;
    // A pressed button that went off has let the focus go.
    const isLeft = isInside || (pressed !== null && isFocusNowhere());
    focusAfterRef.current = isAnswered && isLeft ? "next" : isInside ? "here" : null;
  }, []);

  useEffect(() => {
    const card = cardRef.current;
    const focusAfter = focusAfterRef.current;
    focusAfterRef.current = null;
    if (isOpen) {
      wasOpenRef.current = true;
      return card === null ? undefined : meetStudioQuestion(question.id, card);
    }
    if (wasOpenRef.current) {
      wasOpenRef.current = false;
      const { scope } = studioStore.getState();
      if (scope !== null) forgetQuestionDraft(scope, question.id);
    }
    if (focusAfter === "next") {
      leaveStudioQuestion();
    } else if (focusAfter === "here") {
      // Never on to the message box here: whoever is still typing would type there.
      card?.focus({ preventScroll: true });
    }
    return undefined;
  }, [isOpen, question.id]);

  const isPersonsAnswer =
    status === "answered" && answer !== null && isThreadMessageFromPerson(answer);
  return (
    <section
      ref={cardRef}
      tabIndex={-1}
      {...(isOpen
        ? { "data-studio-question": question.id, "aria-label": `Needs your answer: ${title}` }
        : { "aria-label": `Question: ${title}` })}
      className={cn(
        "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
        isOpen
          ? cn(studioStrongCardClass, "overflow-hidden")
          : isPersonsAnswer
            ? cn(studioCardClass, "flex flex-col gap-1 px-4 py-3")
            : "min-w-0 rounded-sm",
      )}
    >
      {isOpen ? (
        <OpenQuestion question={question} card={cardRef} onLeave={noteLeave} />
      ) : (
        <>
          <p dir="ltr" className="line-clamp-3 text-detail wrap-anywhere text-muted-foreground">
            <QuestionOutcome entry={entry} />
            {title === "" ? null : (
              <>
                {" · "}
                <bdi>{title}</bdi>
              </>
            )}
          </p>
          {isPersonsAnswer ? (
            <p
              dir="auto"
              className="max-h-40 overflow-y-auto text-sm wrap-anywhere whitespace-pre-line text-foreground"
            >
              {answer.body}
            </p>
          ) : null}
        </>
      )}
    </section>
  );
});

/** Everything asked at one place in the conversation, in order. */
export function StudioQuestionCards({
  entries,
}: {
  readonly entries: ReadonlyArray<StudioThreadQuestion> | undefined;
}) {
  return entries?.map((entry) => <StudioQuestionCard key={entry.question.id} entry={entry} />);
}
