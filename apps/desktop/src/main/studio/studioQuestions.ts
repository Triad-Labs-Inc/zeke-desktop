import type { StudioChat, StudioScope, StudioThreadMessage, ZekeToolResponse } from "@zeke/shared";
import { withPlainStudioMentions } from "@zeke/shared/studioMentions";
import {
  checkGeneratedUi,
  generatedUiLimits,
  type GeneratedUiSpec,
  readSavedGeneratedUi,
} from "@zeke/shared/generatedUi";
import {
  checkGeneratedUiAnswers,
  generatedUiAnswersText,
  generatedUiQuestionText,
} from "@zeke/shared/generatedUiAnswers";
import { generatedUiGuide } from "@zeke/shared/generatedUiGuide";
import {
  isStudioRepositoryQuestion,
  savedStudioQuestion,
  type StudioAnswerPayload,
  studioQuestionPayload,
  studioRepositoryQuestionPayload,
  studioRepositoryQuestionText,
  type StudioThreadQuestion,
} from "@zeke/shared/studioQuestions";
import { isStudioSpaceEditQuestion } from "@zeke/shared/studioSpaceEdits";
import { isStudioSendQuestion } from "@zeke/shared/studioWorkspaceSends";
import { Effect } from "effect";
import type {
  StudioAnswer,
  StudioAnswerQuestionRequest,
  StudioAnswerQuestionResult,
  StudioQuestionReply,
} from "../../studioIpc.ts";
import { type AskQuestionResult, studioQuestionLimits } from "./store/studioQuestionOps.ts";
import {
  StudioInvalidInputError,
  StudioInvalidTransitionError,
  StudioNotFoundError,
  type StudioStoreError,
  type StudioStoreService,
} from "./store/StudioStore.ts";
import {
  requireTrustedRepository,
  requireTrustedRoot,
  type StudioCodebaseRootGuard,
} from "./studioCodebases.ts";
import type { StudioMailboxService } from "./studioMailbox.ts";
import { fitsInMail } from "./studioMailFormat.ts";
import {
  type FoundPicture,
  type LibraryPicture,
  nameLayoutPictures,
  picturesIn,
  type StudioNamedPictures,
  withLibraryPictures,
} from "./studioNamedPictures.ts";
import type { StudioQuestionFeed } from "./studioQuestionFeed.ts";
import { readChatRepositories, repositoryName } from "./studioRepositories.ts";
import { cleanThreadLabel } from "./studioThreadReading.ts";
import type { ZekeToolCall } from "./studioZekeTools.ts";

/**
 * What a thread asks, and the ways it is answered: by the thread above, which
 * is asked first unless there are pictures to look at, or by the person. Nothing
 * waits in memory. A question and its answer are messages
 * (`studioThreadMessageOps.ts`), and the mailbox brings the answer to the thread
 * as its next run.
 */

export interface StudioQuestionsDeps {
  readonly store: StudioStoreService;
  readonly mailbox: Pick<StudioMailboxService, "saved" | "outlookOf">;
  readonly feed: Pick<StudioQuestionFeed, "changed">;
  readonly pictures: StudioNamedPictures;
  readonly directories: StudioCodebaseRootGuard;
  readonly gitBinary: Effect.Effect<string | null>;
  readonly isChatDeleting: (scope: StudioScope, chatId: string) => boolean;
}

export interface AskUserArgs {
  readonly question?: string;
  readonly options?: ReadonlyArray<string | { readonly label: string; readonly note?: string }>;
  readonly multiple?: boolean;
  readonly other?: boolean;
  /** Asks Zeke's own question instead, which takes no words or choices from the agent. */
  readonly about?: "repository";
  readonly layout?: { readonly root: string; readonly elements: Readonly<Record<string, unknown>> };
  readonly onlyPerson?: boolean;
  readonly repeat?: number;
}

type ToolError = Extract<ZekeToolResponse, { readonly ok: false }>["error"];
const refuse = (
  error: ToolError,
  message: string,
): Extract<ZekeToolResponse, { readonly ok: false }> => ({
  ok: false,
  error,
  message,
});

const askedNext =
  "End your turn now, without asking again in your reply. The answer starts your next turn by itself.";

/** Another agent gets a question in words only, so it could not tell the pictures apart. */
const whyNotAbove =
  "It shows pictures, which the thread above can't see, so it went straight to the person.";

const tooLate = "Zeke was too busy to do this in time. Nothing was done.";

const askRefusals: Readonly<
  Record<Exclude<AskQuestionResult["kind"], "asked" | "asked_before">, ZekeToolResponse>
> = {
  run_ended: refuse("not_found", "This turn is over, so the question was not asked."),
  too_many_open: refuse(
    "limit_exceeded",
    `The question was not asked: ${studioQuestionLimits.open} of yours still wait for an answer. End your turn; the answers come to you.`,
  ),
  too_many_in_run: refuse(
    "limit_exceeded",
    `The question was not asked: this turn already asked ${studioQuestionLimits.perRun}. End your turn, and put several questions in one \`layout\` next time.`,
  ),
  picture_gone: refuse(
    "not_found",
    "The question was not asked: one of its pictures was saved again or deleted meanwhile. Call again.",
  ),
};

type ReadReply =
  | { readonly ok: true; readonly body: string; readonly payload: StudioAnswerPayload }
  | { readonly ok: false; readonly message: string };

/** What the person sent, checked against the question as it was saved and not as the window drew it. */
const readReply = (question: StudioThreadMessage, reply: StudioQuestionReply): ReadReply => {
  if (reply.kind === "skip") {
    return { ok: true, body: "Skipped this question.", payload: { outcome: "skipped" } };
  }
  const reading = readSavedGeneratedUi(savedStudioQuestion(question));
  const isAboutRepository = isStudioRepositoryQuestion(question);
  if (reply.kind === "repository" || (isAboutRepository && reply.kind === "answers")) {
    return { ok: false, message: "That answer doesn't fit the question." };
  }
  if (
    reading.status === "plain" &&
    (reply.kind === "answers" || !(reading.words.complete || isAboutRepository))
  ) {
    return { ok: false, message: "This question can't be answered here. You can skip it." };
  }
  if (reply.kind === "words") {
    const body = reply.text.trim();
    return body === "" || body.length > generatedUiLimits.answerLength
      ? {
          ok: false,
          message: `Write an answer of up to ${generatedUiLimits.answerLength.toLocaleString("en-US")} characters.`,
        }
      : { ok: true, body, payload: { outcome: "words" } };
  }
  if (reading.status === "plain") {
    return { ok: false, message: "This question can't be answered here. You can skip it." };
  }
  const check = checkGeneratedUiAnswers(reading.spec, reply.answers);
  return check.ok
    ? {
        ok: true,
        body: generatedUiAnswersText(reading.spec, check.answers),
        payload: { outcome: "answered", answers: check.answers },
      }
    : { ok: false, message: `That answer doesn't fit the question. ${check.errors.join(" ")}` };
};

/** `value` with each link to a thread as its words, since a question's texts are drawn as text. */
const withoutLinks = (value: unknown): unknown => {
  if (typeof value === "string") return withPlainStudioMentions(value);
  if (Array.isArray(value)) return value.map(withoutLinks);
  return typeof value === "object" && value !== null
    ? Object.fromEntries(Object.entries(value).map(([key, each]) => [key, withoutLinks(each)]))
    : value;
};

/** A question the agent wrote, checked as the person sees it, or why it can't be asked. */
const readWritten = ({
  layout,
  ...simple
}: Pick<AskUserArgs, "layout" | "question" | "options" | "multiple" | "other">) => {
  const hasSimple = Object.values(simple).some((value) => value !== undefined);
  if ((layout === undefined) !== hasSimple) {
    return refuse(
      "invalid_payload",
      "Send either `question`, with `options` if there are any, or `layout`, and not both.",
    );
  }
  const named = nameLayoutPictures(layout);
  if (named.problems.length > 0) {
    return refuse(
      "invalid_payload",
      `The question was not asked. Fix this and call again:\n- ${named.problems.join("\n- ")}`,
    );
  }
  const written = named.layout ?? simple;
  const shown = withoutLinks(written);
  const check = checkGeneratedUi(shown);
  if (!check.ok) {
    const help = [
      ...(layout === undefined ? [] : [" zeke_question_guide lists the components and limits."]),
      ...(JSON.stringify(shown) === JSON.stringify(written)
        ? []
        : [
            " A link to a thread is shown as its words here: tell two threads of one title apart in words, such as by their projects.",
          ]),
    ].join("");
    return refuse(
      "invalid_payload",
      `The question was not asked. Fix this and call again:\n- ${check.errors.join("\n- ")}${help}`,
    );
  }
  return { ok: true as const, spec: check.spec, pictureNames: named.names };
};

const no = (
  error: "not_found" | "invalid_state" | "invalid_request",
  message: string,
): StudioAnswer<never> => ({ ok: false, error, message });
const gone = no("not_found", "This question is no longer in Studio.");
const answeredBefore = no("invalid_state", "This question was already answered. Nothing was sent.");
const closedBefore = no("invalid_state", "This question is closed. Nothing was sent.");

export const makeStudioQuestions = (deps: StudioQuestionsDeps) => {
  const { store, mailbox, feed } = deps;

  const titleOf = (scope: StudioScope, chatId: string) =>
    store
      .getChat(scope, chatId)
      .pipe(Effect.map((chat) => cleanThreadLabel(chat?.title ?? "", "Untitled thread")));

  const findImage = (scope: StudioScope, fileId: string) =>
    store
      .getLibraryFile(scope, fileId)
      .pipe(
        Effect.map((file) =>
          file !== undefined && file.deletedAt === null && file.mimeType.startsWith("image/")
            ? file
            : undefined,
        ),
      );

  /** What is wrong with the pictures a layout gives by ID, for the agent that wrote it. */
  const problemsOfImages = (
    scope: StudioScope,
    spec: GeneratedUiSpec,
    named: ReadonlyMap<string, string>,
  ) =>
    Effect.gen(function* () {
      const problems: Array<string> = [];
      const given = new Map(
        picturesIn(spec)
          .filter(({ fileId }) => !named.has(fileId))
          .map((picture) => [`${picture.fileId}:${picture.versionNumber}`, picture]),
      );
      for (const { fileId, versionNumber } of given.values()) {
        const file = yield* findImage(scope, fileId);
        const versions =
          file === undefined ? [] : yield* store.listLibraryFileVersions(scope, fileId);
        if (file === undefined) {
          problems.push(`There is no image "${fileId}" in the library.`);
        } else if (!versions.some((version) => version.versionNumber === versionNumber)) {
          problems.push(`Image "${fileId}" has no version ${versionNumber}.`);
        } else {
          const what = `Image "${fileId}"`;
          const problem = yield* deps.pictures.versionProblem(scope, file, versionNumber, what);
          if (problem !== null) problems.push(problem);
        }
      }
      return problems;
    });

  const askUser = (
    call: ZekeToolCall,
    { about, onlyPerson = false, repeat: _repeat, ...given }: AskUserArgs,
  ): Effect.Effect<ZekeToolResponse, StudioStoreError> =>
    Effect.gen(function* () {
      const { scope, runId } = call;
      const isAboutRepository = about === "repository";
      if (isAboutRepository && Object.values(given).some((value) => value !== undefined)) {
        return refuse(
          "invalid_payload",
          "`about` asks in Zeke's own words, with the repositories the person can choose. Send it without `question`, `options` or `layout`.",
        );
      }
      const written = isAboutRepository ? null : readWritten(given);
      if (written?.ok === false) {
        return written;
      }
      const body =
        written === null ? studioRepositoryQuestionText : generatedUiQuestionText(written.spec);
      if (!fitsInMail(body)) {
        return refuse(
          "limit_exceeded",
          "The question was not asked: it has too many words. Shorten its texts, or ask for less at once.",
        );
      }
      if (!call.canStillAct()) {
        return refuse("storage_error", tooLate);
      }
      // A retry is answered as the first try was, whatever became of its pictures.
      const isRetry = (yield* store.getThreadQuestion(scope, call.callKey)) !== undefined;
      let spec = written?.spec;
      if (written !== null && !isRetry) {
        // Everything is looked at before anything is taken in, or a refused question would
        // leave its pictures in the library.
        const problems = yield* problemsOfImages(scope, written.spec, written.pictureNames);
        const found = new Map<string, Extract<FoundPicture, { readonly ok: true }>>();
        for (const [placeholder, name] of written.pictureNames) {
          const picture = yield* deps.pictures.find(call, name);
          if (picture.ok) found.set(placeholder, picture);
          else problems.push(picture.message);
        }
        if (problems.length > 0) {
          return refuse("not_found", `The question was not asked. ${problems.join(" ")}`);
        }
        const refusal = yield* store.getAskRefusal(scope, runId);
        if (refusal !== null) {
          return askRefusals[refusal];
        }
        const pictures = new Map<string, LibraryPicture>();
        for (const [placeholder, { take }] of found) {
          if (!call.canStillAct()) {
            return refuse("storage_error", tooLate);
          }
          const taken = yield* take;
          if (!taken.ok) {
            return refuse("not_found", `The question was not asked. ${taken.message}`);
          }
          pictures.set(placeholder, taken.picture);
        }
        spec = withLibraryPictures(written.spec, pictures);
      }
      if (!call.canStillAct()) {
        return refuse("storage_error", tooLate);
      }
      const pictures = spec === undefined ? [] : picturesIn(spec);
      const chat = yield* store.getChat(scope, call.chatId);
      const passesAbove =
        pictures.length > 0 && !onlyPerson && (chat?.parentChatId ?? null) !== null;
      const asked = yield* store.askQuestion(scope, {
        id: call.callKey,
        fromRunId: runId,
        // Linking a repository is the person's to do, so no thread above can answer for them.
        onlyPerson: onlyPerson || isAboutRepository || pictures.length > 0,
        body,
        payload: spec === undefined ? studioRepositoryQuestionPayload : studioQuestionPayload(spec),
        pictures,
      });
      if (asked.kind !== "asked" && asked.kind !== "asked_before") {
        return askRefusals[asked.kind];
      }
      const { question } = asked;
      yield* mailbox.saved(scope, [question]);
      yield* feed.changed(scope);
      return {
        ok: true,
        data: {
          questionId: question.id,
          asked:
            question.toChatId === null
              ? { who: "person", ...(passesAbove ? { why: whyNotAbove } : {}) }
              : {
                  who: "thread_above",
                  id: question.toChatId,
                  title: yield* titleOf(scope, question.toChatId),
                },
          next: askedNext,
        },
      };
    });

  /** A question this thread was asked, or why it has none to answer any more. */
  const questionForCaller = (call: ZekeToolCall, questionId: string) =>
    Effect.gen(function* () {
      const found = yield* store.getThreadQuestion(call.scope, questionId);
      const asker = found?.question.fromChatId ?? null;
      const chat = asker === null ? undefined : yield* store.getChat(call.scope, asker);
      if (found === undefined || asker === null || chat === undefined) {
        return undefined;
      }
      const isMine =
        found.question.toChatId === call.chatId ||
        // The person has it now, and it was this thread's before.
        (found.question.toChatId === null && chat.parentChatId === call.chatId);
      return isMine
        ? { ...found, asker: { id: asker, title: cleanThreadLabel(chat.title, "Untitled thread") } }
        : undefined;
    });

  const noSuchQuestion = refuse("not_found", "No question with that ID was asked of this thread.");
  const personHasIt = refuse(
    "not_found",
    "The person has this question now, so an answer from you is not taken.",
  );

  const answerQuestion = (
    call: ZekeToolCall,
    { questionId, answer }: { readonly questionId: string; readonly answer: string },
  ): Effect.Effect<ZekeToolResponse, StudioStoreError> =>
    Effect.gen(function* () {
      const { scope, chatId, runId, callKey } = call;
      const found = yield* questionForCaller(call, questionId);
      if (found === undefined) {
        return noSuchQuestion;
      }
      const done: ZekeToolResponse = {
        ok: true,
        data: { questionId, askedBy: found.asker, state: "answered" },
      };
      if (found.answer !== null || found.question.state === "cancelled") {
        // An earlier try of this very call may have been the one that answered.
        return found.answer?.id === callKey
          ? done
          : refuse("not_found", "This question is answered or closed already. Nothing was sent.");
      }
      if (found.question.toChatId === null) {
        return personHasIt;
      }
      if (answer.trim() === "") {
        return refuse("invalid_payload", "`answer` must have words in it.");
      }
      if (!fitsInMail(answer)) {
        return refuse("limit_exceeded", "The answer is too long. Shorten it and call again.");
      }
      if (!call.canStillAct()) {
        return refuse("storage_error", tooLate);
      }
      const payload: StudioAnswerPayload = { outcome: "words" };
      const asker = yield* store.getChat(scope, found.asker.id);
      const answered = yield* store.answerQuestionAsThread(scope, {
        id: callKey,
        questionId,
        fromChatId: chatId,
        fromRunId: runId,
        toChatId: found.asker.id,
        readerMode: asker === undefined ? null : (yield* mailbox.outlookOf(scope, asker)).mode,
        body: answer,
        payload,
      });
      if (answered.kind === "asker_settled") {
        return refuse(
          "not_allowed",
          `Your answer was not sent: “${found.asker.title}” is settled, and only the person can reopen it. Leave its question.`,
        );
      }
      if (answered.kind !== "answered") {
        yield* feed.changed(scope);
        return refuse(
          "not_allowed",
          answered.kind === "more_access"
            ? `Your answer was not sent: “${found.asker.title}” has more access than this thread, so only the person may answer it. They have the question now.`
            : `Your answer was not sent: this thread and “${found.asker.title}” have gone back and forth for long without the person. They have the question now.`,
        );
      }
      yield* mailbox.saved(scope, [answered.answer]);
      yield* feed.changed(scope);
      return done;
    }).pipe(
      // Somebody else answered, or took the question, since it was read above.
      Effect.catchIf(
        (error): error is StudioInvalidTransitionError | StudioInvalidInputError =>
          error instanceof StudioInvalidTransitionError || error instanceof StudioInvalidInputError,
        () =>
          Effect.succeed(
            refuse("not_found", "This question is no longer yours to answer. Nothing was sent."),
          ),
      ),
    );

  const passQuestion = (
    call: ZekeToolCall,
    { questionId }: { readonly questionId: string },
  ): Effect.Effect<ZekeToolResponse, StudioStoreError> =>
    Effect.gen(function* () {
      const { scope, chatId } = call;
      const found = yield* questionForCaller(call, questionId);
      if (found === undefined) {
        return noSuchQuestion;
      }
      if (found.answer !== null || found.question.state === "cancelled") {
        return refuse("not_found", "This question is answered or closed already.");
      }
      if (found.question.toChatId !== null) {
        if (!call.canStillAct()) {
          return refuse("storage_error", tooLate);
        }
        yield* store.handQuestionToPerson(scope, { questionId, askedChatId: chatId });
        yield* feed.changed(scope);
      }
      const passed: ZekeToolResponse = {
        ok: true,
        data: { questionId, askedBy: found.asker, state: "with_person" },
      };
      return passed;
    }).pipe(
      Effect.catchIf(
        (error): error is StudioInvalidTransitionError | StudioInvalidInputError =>
          error instanceof StudioInvalidTransitionError || error instanceof StudioInvalidInputError,
        () => Effect.succeed(refuse("not_found", "This question is answered or closed already.")),
      ),
    );

  /** The repository the person chose, if their thread can still work in it: it may have gone since the window drew it. */
  const readRepositoryReply = (
    scope: StudioScope,
    chat: StudioChat,
    codebaseId: string,
  ): Effect.Effect<ReadReply, StudioStoreError> =>
    Effect.gen(function* () {
      const { linked } = yield* readChatRepositories(store, scope, chat);
      const codebase = linked.find((each) => each.codebaseId === codebaseId);
      if (codebase === undefined) {
        return {
          ok: false,
          message: "That repo is no longer linked to this project. Choose another one.",
        };
      }
      const name = repositoryName(codebase);
      const guard = deps.directories;
      const git = codebase.isGitRepo ? yield* deps.gitBinary : null;
      if (codebase.isGitRepo && git === null) {
        return {
          ok: false,
          message: `Git isn't installed on this computer, so no thread can work in ${name}.`,
        };
      }
      // As when a thread starts there, or its agent would be given one that is refused.
      return yield* (
        git === null
          ? requireTrustedRoot(codebase, guard, scope)
          : requireTrustedRepository({ git, codebase, guard, scope })
      ).pipe(
        Effect.as<ReadReply>({
          ok: true,
          body: name,
          payload: { outcome: "repository", codebaseId },
        }),
        Effect.catch((error) =>
          Effect.succeed<ReadReply>({
            ok: false,
            message:
              error.code === "changed"
                ? `${name} isn't where it was linked any more. Link it again, or choose another one.`
                : `Zeke could not read ${name}. Try again, or choose another one.`,
          }),
        ),
      );
    });

  /** The person's answer, or Skip. The caller holds the scope lock; the store lets one answer in. */
  const answerAsPerson = (
    scope: StudioScope,
    { questionId, reply }: StudioAnswerQuestionRequest,
  ): Effect.Effect<StudioAnswer<StudioAnswerQuestionResult>, StudioStoreError> =>
    Effect.gen(function* () {
      const found: StudioThreadQuestion | undefined = yield* store.getThreadQuestion(
        scope,
        questionId,
      );
      const asker = found?.question.fromChatId ?? null;
      const chat = asker === null ? undefined : yield* store.getChat(scope, asker);
      if (
        found === undefined ||
        chat === undefined ||
        chat.deletedAt !== null ||
        deps.isChatDeleting(scope, chat.chatId)
      ) {
        return gone;
      }
      if (found.answer !== null) {
        return answeredBefore;
      }
      if (found.question.state === "cancelled") {
        return closedBefore;
      }
      // Only their own buttons settle these (`studioWorkspaceSending.ts`, `studioSpaceEditing.ts`).
      if (isStudioSendQuestion(found.question)) {
        return no("invalid_request", "Send or decline this message on its card.");
      }
      if (isStudioSpaceEditQuestion(found.question)) {
        return no("invalid_request", "Allow or decline this change on its card.");
      }
      if (chat.status !== "active") {
        return no("invalid_state", "This thread is settled. Reopen it to answer.");
      }
      const read =
        reply.kind === "repository" && isStudioRepositoryQuestion(found.question)
          ? yield* readRepositoryReply(scope, chat, reply.codebaseId)
          : readReply(found.question, reply);
      if (!read.ok) {
        return no("invalid_request", read.message);
      }
      if (reply.kind !== "skip") {
        const reading = readSavedGeneratedUi(savedStudioQuestion(found.question));
        for (const { fileId } of reading.status === "ready" ? picturesIn(reading.spec) : []) {
          if ((yield* findImage(scope, fileId)) === undefined) {
            return no(
              "invalid_state",
              "A picture in this question was deleted, so it can't be answered. Skip it, or write in the thread instead.",
            );
          }
        }
      }
      // Both ways an agent may be given it: in words, and as JSON by question id.
      if (!fitsInMail(read.body) || !fitsInMail(JSON.stringify(read.payload))) {
        return no("invalid_request", "This answer is too long to send. Shorten it and try again.");
      }
      const answer = yield* store.answerQuestionAsPerson(scope, {
        questionId,
        body: read.body,
        payload: read.payload,
      });
      yield* mailbox.saved(scope, [answer]);
      yield* feed.changed(scope);
      const question = yield* store.getThreadQuestion(scope, questionId);
      return { ok: true as const, data: { question: question ?? { ...found, answer } } };
    }).pipe(
      Effect.catchIf(
        (error): error is StudioInvalidTransitionError | StudioNotFoundError =>
          error instanceof StudioInvalidTransitionError || error instanceof StudioNotFoundError,
        (error) =>
          Effect.succeed(
            error instanceof StudioNotFoundError
              ? gone
              : error.reason === "already_answered"
                ? answeredBefore
                : closedBefore,
          ),
      ),
    );

  return {
    tools: {
      askUser,
      questionGuide: (): Effect.Effect<ZekeToolResponse> =>
        Effect.succeed({
          ok: true,
          data: { guide: `Give a layout to zeke_ask_user as \`layout\`.\n\n${generatedUiGuide}` },
        }),
      answerQuestion,
      passQuestion,
    },
    answerAsPerson,
  };
};

export type StudioQuestions = ReturnType<typeof makeStudioQuestions>;
