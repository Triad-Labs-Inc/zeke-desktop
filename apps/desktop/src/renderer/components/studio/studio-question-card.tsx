import type { StudioThreadMessage } from "@zeke/shared";
import {
  isStudioRepositoryQuestion,
  savedStudioQuestion,
  studioQuestionStatus,
  type StudioThreadQuestion,
} from "@zeke/shared/studioQuestions";
import { isThreadMessageFromPerson } from "@zeke/shared/studioState";
import { isStudioSpaceEditQuestion, type StudioSpaceEdit } from "@zeke/shared/studioSpaceEdits";
import { isStudioSendQuestion, type StudioWorkspaceSend } from "@zeke/shared/studioWorkspaceSends";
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
import { analyticsException } from "../../lib/analyticsClient.ts";
import { GeneratedQuestion } from "../../lib/generatedUi/generated-question.tsx";
import { usePressInPlace } from "../../lib/pressInPlace.ts";
import {
  answerStudioQuestion,
  answerStudioSend,
  answerStudioSpaceEdit,
  forgetQuestionAnswering,
  questionAnsweringOf,
  useQuestionAnswering,
} from "../../lib/studioQuestionAnswers.ts";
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
import { type StudioQuestionGroup, studioQuestionTitle } from "../../lib/studioQuestionView.ts";
import { studioThreadTitle } from "../../lib/studioProjects.ts";
import { isStudioThreadSettled } from "../../lib/studioSettled.ts";
import { studioStore, useStudioStore } from "../../lib/studioStore.ts";
import { cn } from "../../lib/utils.ts";
import { studioCardClass, studioStrongCardClass } from "./studio-card.tsx";
import { StudioRepoQuestion } from "./studio-repo-question.tsx";
import { StudioSpaceEditOutcome, StudioSpaceEditRequest } from "./studio-space-edit.tsx";
import { StudioSendOutcome, StudioSendRequest } from "./studio-workspace-send.tsx";

/**
 * A question an agent asked, where its thread asked it. The words that say
 * who asks and what became of it are the app's own and always outside the
 * part the agent laid out, which is cut off at its edges.
 */

/** The app's own line over a question. Its clay dot is the app's alone, so nothing an agent writes looks like it. */
export function StudioQuestionLine({
  children,
  name,
}: {
  readonly children: ReactNode;
  /** The thread's title after the words: cut off by itself, at its own end. */
  readonly name?: string;
}) {
  return (
    <p
      dir="ltr"
      className="flex min-w-0 items-center gap-2 text-detail font-medium text-foreground"
    >
      <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-waiting" />
      <span className="flex min-w-0 gap-1">
        <span className={name === undefined ? "min-w-0 truncate" : "shrink-0"}>{children}</span>{" "}
        {name === undefined ? null : <bdi className="min-w-0 truncate text-foreground">{name}</bdi>}
      </span>
    </p>
  );
}

function OpenQuestion({
  question,
  send,
  edit,
  card,
  onLeave,
}: {
  readonly question: StudioThreadMessage;
  /** The message it asks about, when it is about sending one. */
  readonly send: StudioWorkspaceSend | undefined;
  /** The change it asks about, when it is about editing a doc in a Space. */
  readonly edit: StudioSpaceEdit | undefined;
  readonly card: { readonly current: HTMLElement | null };
  /**
   * Called just before this goes from the page, while the focus is still
   * where it was, with what had it when Send or Skip was pressed.
   */
  readonly onLeave: (pressed: HTMLElement | null) => void;
}) {
  const [scope] = useState(() => studioStore.getState().scope);
  const [keptDrafts] = useState(() =>
    scope === null ? undefined : readQuestionDraft(scope, question.id),
  );
  const { saving, problem } = useQuestionAnswering(question.id);
  const pressedRef = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => () => onLeave(pressedRef.current), [onLeave]);

  useEffect(() => {
    if (problem !== null && isFocusNowhere()) {
      pressedRef.current?.focus();
    }
  }, [problem]);

  const keepDrafts = useCallback(
    (drafts: unknown) => {
      if (scope !== null) keepQuestionDraft(scope, question.id, drafts);
    },
    [scope, question.id],
  );

  const notePressed = () => {
    const focused = document.activeElement;
    pressedRef.current =
      focused instanceof HTMLElement && card.current?.contains(focused) === true ? focused : null;
  };
  const answer = (reply: StudioQuestionReply) => {
    notePressed();
    return answerStudioQuestion(question.id, reply);
  };
  const problemLine =
    problem === null ? null : (
      <p role="alert" className="px-4.5 pb-4 text-detail wrap-anywhere text-destructive">
        {problem}
      </p>
    );

  if (send !== undefined) {
    return (
      <>
        <StudioSendRequest
          send={send}
          line={<StudioQuestionLine>Waiting for your reply</StudioQuestionLine>}
          saving={saving}
          keptText={typeof keptDrafts === "string" ? keptDrafts : null}
          onTextChange={(text) => {
            if (scope === null) return;
            if (text === null) forgetQuestionDraft(scope, question.id);
            else keepQuestionDraft(scope, question.id, text);
          }}
          onAnswer={(action) => {
            notePressed();
            // Why nothing was sent shows below.
            answerStudioSend(question.id, action).catch(analyticsException);
          }}
        />
        {problemLine}
      </>
    );
  }
  if (edit !== undefined) {
    return (
      <>
        <StudioSpaceEditRequest
          edit={edit}
          line={<StudioQuestionLine>Waiting for your reply</StudioQuestionLine>}
          saving={saving}
          onAnswer={(action) => {
            notePressed();
            // Why nothing was changed shows below.
            answerStudioSpaceEdit(question.id, action).catch(analyticsException);
          }}
        />
        {problemLine}
      </>
    );
  }
  return (
    <>
      <div className="flex min-w-0 items-center justify-between gap-3 px-4.5 pt-4">
        <StudioQuestionLine>Needs your answer</StudioQuestionLine>
        <span role="status" className="shrink-0 text-detail text-muted-foreground">
          {saving === null ? null : saving === "skip" ? "Skipping…" : "Sending your answer…"}
        </span>
      </div>
      {isStudioRepositoryQuestion(question) ? (
        <StudioRepoQuestion
          question={question}
          disabled={saving !== null}
          onReply={(reply) => {
            // Why it was not saved shows below, as for any answer.
            answer(reply).catch(analyticsException);
          }}
        />
      ) : (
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
      )}
      {problemLine}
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
  const { question, answer, closedBy } = entry;
  const status = studioQuestionStatus(entry);
  const isSettled = useStudioStore((s) => isStudioThreadSettled(s, question.fromChatId));
  const parentTitle = useStudioStore((s) => {
    const parent = s.chats.find(({ chat }) => chat.chatId === question.toChatId);
    return parent === undefined ? null : studioThreadTitle(parent.chat);
  });
  if (isSettled && (status === "with_person" || status === "with_parent")) {
    return <>Not answered</>;
  }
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
      return <ClosedWords closedBy={closedBy} />;
    default:
      return null;
  }
}

function ClosedWords({ closedBy }: Pick<StudioThreadQuestion, "closedBy">) {
  return closedBy === "went_on" ? (
    <>Closed when you went on without answering</>
  ) : (
    <>Closed when the thread was stopped</>
  );
}

/** Drawn again only when its question changes, never while text streams in around it. */
export const StudioQuestionCard = memo(function StudioQuestionCard({
  entry,
}: {
  readonly entry: StudioThreadQuestion;
}) {
  const { question, answer, closedBy } = entry;
  const status = studioQuestionStatus(entry);
  const isSettled = useStudioStore((s) => isStudioThreadSettled(s, question.fromChatId));
  const send = useStudioStore((s) =>
    question.fromChatId !== null && isStudioSendQuestion(question)
      ? s.chatPages[question.fromChatId]?.workspaceSends?.find(({ id }) => id === question.id)
      : undefined,
  );
  const edit = useStudioStore((s) =>
    question.fromChatId !== null && isStudioSpaceEditQuestion(question)
      ? s.chatPages[question.fromChatId]?.spaceEdits?.find(({ id }) => id === question.id)
      : undefined,
  );
  const isOpen =
    status === "with_person" &&
    !isSettled &&
    ((send ?? edit) === undefined || (send ?? edit)?.status === "waiting");
  const title = useMemo(() => studioQuestionTitle(question), [question]);
  const cardRef = useRef<HTMLElement>(null);
  usePressInPlace(cardRef, isOpen);
  /** Where the focus belongs once an open question has gone. */
  const focusAfterRef = useRef<"next" | "here" | null>(null);
  const wasOpenRef = useRef(false);
  const noteLeave = useCallback(
    (pressed: HTMLElement | null) => {
      const isAnswered = questionAnsweringOf(question.id).saving !== null;
      const isInside = cardRef.current?.contains(document.activeElement) === true;
      // A pressed button that went off has let the focus go.
      const isLeft = isInside || (pressed !== null && isFocusNowhere());
      focusAfterRef.current = isAnswered && isLeft ? "next" : isInside ? "here" : null;
    },
    [question.id],
  );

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
      forgetQuestionAnswering(question.id);
    }
    const { scope } = studioStore.getState();
    // One that closed another way can open again.
    if (scope !== null && (status === "answered" || status === "skipped")) {
      forgetQuestionDraft(scope, question.id);
    }
    if (focusAfter === "next") {
      leaveStudioQuestion();
    } else if (focusAfter === "here") {
      // Never on to the message box here: whoever is still typing would type there.
      card?.focus({ preventScroll: true });
    }
    return undefined;
  }, [isOpen, status, question.id]);

  const isPersonsAnswer =
    (send ?? edit) === undefined &&
    status === "answered" &&
    answer !== null &&
    isThreadMessageFromPerson(answer);
  return (
    <section
      ref={cardRef}
      tabIndex={-1}
      {...(isOpen
        ? { "data-studio-question": question.id, "aria-label": `Needs your answer: ${title}` }
        : { "aria-label": `Question: ${title}` })}
      className={cn(
        "outline-hidden",
        isOpen
          ? cn(studioStrongCardClass, "overflow-hidden")
          : isPersonsAnswer
            ? cn(studioCardClass, "flex flex-col gap-1 px-4 py-3")
            : "min-w-0 rounded-sm",
      )}
    >
      {isOpen ? (
        <OpenQuestion
          question={question}
          send={send}
          edit={edit}
          card={cardRef}
          onLeave={noteLeave}
        />
      ) : send !== undefined ? (
        <StudioSendOutcome
          send={send}
          closed={isSettled ? "Not answered" : <ClosedWords closedBy={closedBy} />}
        />
      ) : edit !== undefined ? (
        <StudioSpaceEditOutcome
          edit={edit}
          closed={isSettled ? "Not answered" : <ClosedWords closedBy={closedBy} />}
        />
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

/** Everything one run asked, in order. */
export function StudioQuestionCards({ group }: { readonly group: StudioQuestionGroup }) {
  return (
    // As close to the reply above it as the reply's own parts are to each other.
    <div data-studio-part={group.key} className="-mt-2 flex min-w-0 flex-col gap-2.5">
      {group.entries.map((entry) => (
        <StudioQuestionCard key={entry.question.id} entry={entry} />
      ))}
    </div>
  );
}
