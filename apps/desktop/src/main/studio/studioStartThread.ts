import {
  type RunnerProviderCapability,
  type RunTarget,
  type StudioChat,
  type StudioProjectCodebase,
  type StudioProvider,
  type StudioScope,
  type StudioThreadMessage,
  type ZekeToolFailureCode,
  type ZekeToolResponse,
  type zekeStartThreadTool,
} from "@zeke/shared";
import { readStudioReference, studioLinkOf } from "@zeke/shared/studioLinks";
import { studioMarkdownLink, withPlainStudioMentions } from "@zeke/shared/studioMentions";
import { studioTalkLimits } from "@zeke/shared/studioThreadTalks";
import { Effect } from "effect";
import { whyCantOnlyRead, whyItMightNotAsk } from "../../studio/readOnlyAgents.ts";
import {
  type CreateChildChatInput,
  type CreateChildChatResult,
  StudioInvalidInputError,
  StudioNotFoundError,
  type StudioStoreError,
  type StudioStoreService,
} from "./store/StudioStore.ts";
import { cleanAgentText } from "./studioAgentText.ts";
import type { makeStudioChatWorktree } from "./studioChatWorktree.ts";
import {
  requireTrustedRepository,
  requireTrustedRoot,
  type StudioCodebaseRootGuard,
} from "./studioCodebases.ts";
import { firstOutputLine, runStudioGitCommand } from "./studioGitCommand.ts";
import { parsePorcelainStatusZ, withoutPrivateCopies } from "./studioGitDiff.ts";
import { fitsInMail } from "./studioMailFormat.ts";
import { findPersonsWords, standsAlone } from "./studioPersonsWords.ts";
import {
  type ChatRepositories,
  chooseRepository,
  readChatRepositories,
  repositoryFolder,
  repositoryName,
} from "./studioRepositories.ts";
import { chooseThreadTarget } from "./studioThreadTarget.ts";
import { readThreadStart, threadBriefId, type ThreadStart } from "./studioThreadStart.ts";
import { hasWorktreeBase } from "./studioWorktreeBase.ts";
import type { ZekeToolCall } from "./studioZekeTools.ts";

/**
 * `zeke_start_thread`: an agent starts a thread inside its own, or on its own.
 *
 * One on its own is a main thread: it reports to nobody, and neither the Stop nor the
 * limits of this tree reach it. So it takes the person's own words for it, found as
 * for a message outside the tree (`studioPersonsWords.ts`), and nothing of the
 * starting thread's work goes along. Everything else holds the same for both.
 *
 * Everything that can be refused is checked first, and then the thread and its
 * brief are saved in one transaction. From there it is an ordinary thread with
 * a message waiting: the mailbox wakes it, also after a restart, and its
 * worktree is made at its first run like any other. The thread's ID comes from
 * the call's key, so a repeated call finds the thread the first one made.
 *
 * Nothing here may take Studio's scope lock: closing a scope holds it while it
 * waits for calls like this one to end.
 */

/** Against an agent that starts threads in a loop; there is no limit on how deep they go. */
export const maxThreadsStartedPerRun = 20;

const gitTimeoutMillis = 10_000;

export type StartThreadArgs = typeof zekeStartThreadTool.args.Type;

export interface StartThreadDeps {
  readonly store: StudioStoreService;
  readonly chatWorktree: Pick<
    ReturnType<typeof makeStudioChatWorktree>,
    "readContext" | "gitFolderOfContext" | "workingFolderOfContext"
  >;
  readonly gitBinary: Effect.Effect<string | null>;
  readonly directories: StudioCodebaseRootGuard;
  readonly capabilities: (scope: StudioScope) => ReadonlyArray<RunnerProviderCapability>;
  /** Whether a thread in this one's tree may start on `provider` without the person (`mayWake`). */
  readonly mayStart: (
    scope: StudioScope,
    chatId: string,
    provider: StudioProvider,
  ) => Effect.Effect<boolean, StudioStoreError>;
  /** A main thread was started in this one's tree, where the person had their say (`mayWake`). */
  readonly startedOnItsOwn: (
    scope: StudioScope,
    chatId: string,
    startedId: string,
  ) => Effect.Effect<void>;
  /** Shows a new thread in the window. */
  readonly showThread: (scope: StudioScope, chatId: string) => Effect.Effect<void>;
  readonly mailSaved: (
    scope: StudioScope,
    messages: ReadonlyArray<StudioThreadMessage | null>,
  ) => Effect.Effect<void>;
}

/** Stops the work with an answer for the agent. */
interface Refusal {
  readonly refused: ZekeToolResponse;
}
const refuse = (error: ZekeToolFailureCode, message: string): Refusal => ({
  refused: { ok: false, error, message },
});
const isRefusal = (value: object): value is Refusal => "refused" in value;

const noGit =
  "Git isn't installed on this computer, so a thread can't get its own copy of the repository.";

/** Where the thread will work, as the store and its first run need it. */
interface Workplace {
  readonly start: ThreadStart;
  readonly chat: Pick<
    CreateChildChatInput,
    "codebaseId" | "executionMode" | "access" | "readsChatId" | "startsFromParentCommit"
  >;
}

const ownWorkNote =
  "It is a main thread of its own in the sidebar: it sends no report here, and stopping this thread does not stop it.";

const workplaceWords: Readonly<Record<ThreadStart["workplace"], string>> = {
  own_copy: "its own copy and branch of the repository",
  other_copy: "its own copy and branch of the repository you named",
  folder: "the same folder as this thread, once this turn has ended",
  other_folder: "the folder you named, directly: it isn't a Git repository",
  review: "the folder of the thread it reviews, where it can only read",
  no_repository: "an empty folder of its own, with no repository",
};

const noRepository: Workplace = {
  start: { workplace: "no_repository", base: null, notes: [] },
  chat: { codebaseId: null, executionMode: "project_only" },
};

/** The thread a call makes, as a uuid because its link and its folders need one. */
const threadIdOf = (callKey: string): string =>
  callKey
    .slice(0, 32)
    .replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12})$/u, "$1-$2-4$3-8$4-$5")
    .toLowerCase();

const isLive = (chat: StudioChat | undefined): chat is StudioChat =>
  chat !== undefined && chat.deletedAt === null;

const answerFor = (
  chat: StudioChat,
  target: RunTarget | null,
  start: ThreadStart | undefined,
): ZekeToolResponse => ({
  ok: true,
  data: {
    threadId: chat.chatId,
    link: studioLinkOf({ kind: "thread", id: chat.chatId }) ?? null,
    markdownLink: studioMarkdownLink({ kind: "thread", id: chat.chatId }, chat.title),
    title: chat.title,
    provider: target?.provider ?? null,
    model: target?.model ?? null,
    permissionMode: target?.options.permissionMode ?? null,
    access: chat.access,
    ...(start === undefined
      ? {}
      : { worksIn: workplaceWords[start.workplace], notes: start.notes }),
  },
});

const askWhich =
  'Ask the person with zeke_ask_user and `about: "repository"`: they can link one there. Then end your turn.';

/** Which repository the call names: the parent's own, one linked to its project, or none. */
const pickRepository = (
  parent: StudioChat,
  repositories: ChatRepositories,
  wanted: string | undefined,
): "own" | "none" | StudioProjectCodebase | Refusal => {
  const ownId = parent.executionMode === "project_only" ? null : parent.codebaseId;
  const name = wanted?.trim();
  if (name === undefined) return ownId === null ? "none" : "own";
  if (name.toLowerCase() === "none") return "none";
  if (name === ownId) return "own";
  const choice = chooseRepository(repositories, name);
  switch (choice.kind) {
    case "linked":
      return choice.codebase.codebaseId === ownId ? "own" : choice.codebase;
    case "several":
      return refuse(
        "invalid_payload",
        `More than one linked repository has that name. Name one by its ID: ${choice.codebases
          .map(
            (codebase) =>
              `${codebase.codebaseId} (${repositoryFolder(codebase, repositories.linked)})`,
          )
          .join(", ")}. If you can't tell which is meant, ask the person.`,
      );
    case "elsewhere":
      return refuse(
        "not_found",
        `${repositoryName(choice.codebase)} isn't linked to this thread's project, and only the person can link it. ${askWhich}`,
      );
    default:
      return refuse(
        "not_found",
        `No repository with that name or ID is linked to this thread's project. zeke_list_repositories has those that are. ${askWhich}`,
      );
  }
};

/** Why the person's words for a thread on its own are missing. */
const refuseUnasked = (askedFor: string, questionId: string | undefined): Refusal =>
  refuse(
    "not_allowed",
    `Nothing was started: ${
      askedFor === ""
        ? "a thread on its own needs the person's own words for it in `askedFor`."
        : questionId !== undefined
          ? "`askedFor` does not match what the person answered to the question in `questionId`."
          : !standsAlone(askedFor)
            ? `\`askedFor\` is too short to stand alone. If it answered a question, give its \`questionId\`; else quote at least ${studioTalkLimits.quotedWords} of the person's own words.`
            : `\`askedFor\` does not match anything the person wrote or answered in this thread or one above it. Quote at least ${studioTalkLimits.quotedWords} of their own words exactly.`
    } If they did not ask for a separate thread, leave \`where\` out to start it under this one, or ask them "Where should this thread go?" with \`zeke_ask_user\`.`,
  );

/** The store's reasons to refuse a new thread, for the agent. */
const refusedStarts: Readonly<Record<string, readonly [ZekeToolFailureCode, string]>> = {
  too_many_from_run: [
    "limit_exceeded",
    `One turn can start ${maxThreadsStartedPerRun} threads at most, and this one has. Do the rest yourself, or end your turn and wait for the reports.`,
  ],
  group_full: [
    "limit_exceeded",
    "Nothing was started: these threads have started as much as they may without the person. Tell them what you wanted to start; it works again once they write in this thread, or in the main thread above it.",
  ],
  talk_stopped: [
    "not_allowed",
    "Nothing was started: the person stopped these threads from going on together. It works again once they write in this thread.",
  ],
};

export const makeStartThread = (deps: StartThreadDeps) => {
  const { store, chatWorktree } = deps;

  /** What the first call was told, whatever the person has sent in the thread since. */
  const answerAgain = (
    scope: StudioScope,
    chat: StudioChat,
  ): Effect.Effect<ZekeToolResponse, StudioStoreError> =>
    Effect.gen(function* () {
      const target = yield* store.getMadeWithTarget(scope, chat.chatId);
      return answerFor(chat, target, yield* readThreadStart(store, scope, chat.chatId));
    });

  /** The parent's own copy of its repository as it is now: the commit to start from. */
  const ownCopy = (
    scope: StudioScope,
    parent: StudioChat,
  ): Effect.Effect<Workplace | Refusal, StudioStoreError> =>
    Effect.gen(function* () {
      const context = yield* chatWorktree.readContext(scope, parent.chatId);
      const codebase = context?.codebase;
      if (context === null || codebase === undefined) {
        return refuse("not_found", "This thread's repository is no longer part of its project.");
      }
      if (!codebase.isGitRepo) {
        return {
          start: {
            workplace: "folder",
            base: null,
            notes: [
              `${codebase.name} isn't a Git repository, so both threads work in the same folder, one at a time.`,
            ],
          },
          chat: { codebaseId: codebase.codebaseId, executionMode: "folder" },
        };
      }
      const git = yield* deps.gitBinary;
      if (git === null) {
        return refuse("not_found", noGit);
      }
      const checkout = yield* chatWorktree.gitFolderOfContext(context);
      if (checkout === null) {
        return refuse(
          "not_found",
          `This thread's own copy of ${codebase.name} is missing or moved, so there is nothing to start from.`,
        );
      }
      const { folder, privateCopies } = checkout;
      const read = (command: ReadonlyArray<string>) =>
        runStudioGitCommand(git, command, {
          cwd: folder,
          timeoutMillis: gitTimeoutMillis,
          readOnly: true,
        });
      const commit = firstOutputLine(
        yield* read(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]),
      );
      if (!/^[0-9a-f]{40,64}$/u.test(commit)) {
        return refuse(
          "not_found",
          `${codebase.name} has no commit to start from yet. Commit your work first.`,
        );
      }
      const cleanStart = yield* store.getCleanStart(scope, {
        chatId: parent.chatId,
        codebaseId: codebase.codebaseId,
      });
      const status = yield* read([
        "status",
        "--porcelain=v1",
        "-z",
        // Git names a new folder rather than the private file in it unless asked for all.
        `--untracked-files=${privateCopies.files.length > 0 ? "all" : "normal"}`,
      ]);
      const uncommitted = status.ok
        ? (yield* withoutPrivateCopies(
            git,
            folder,
            privateCopies,
            parsePorcelainStatusZ(status.stdout),
          )).length
        : null;
      const short = commit.slice(0, 9);
      return {
        start: {
          workplace: "own_copy",
          base: {
            codebaseId: codebase.codebaseId,
            commit,
            label: `the last commit of “${parent.title}” (${short})`,
            isClean: commit === cleanStart,
          },
          notes: [
            `It starts from your commit ${short}.`,
            ...(uncommitted === 0
              ? []
              : [
                  uncommitted === null
                    ? "Zeke could not check for uncommitted changes. Any you have are not included."
                    : `You have uncommitted changes (${uncommitted} ${uncommitted === 1 ? "file" : "files"}), which are not included.`,
                ]),
          ],
        },
        chat: {
          codebaseId: codebase.codebaseId,
          executionMode: "worktree",
          startsFromParentCommit: true,
        },
      };
    });

  /** A repository of the project, where the thread starts from the latest and not from its parent's work. */
  const latestOf = (
    scope: StudioScope,
    codebase: StudioProjectCodebase,
    [copy, folder]: readonly ["own_copy", "folder"] | readonly ["other_copy", "other_folder"],
  ): Effect.Effect<Workplace | Refusal> =>
    Effect.gen(function* () {
      const guard = deps.directories;
      const name = repositoryName(codebase);
      const place = { codebaseId: codebase.codebaseId };
      if (!codebase.isGitRepo) {
        yield* requireTrustedRoot(codebase, guard, scope);
        return {
          start: {
            workplace: folder,
            base: null,
            notes: [`${name} isn't a Git repository, so its work changes that folder directly.`],
          },
          chat: { ...place, executionMode: "folder" as const },
        };
      }
      const git = yield* deps.gitBinary;
      if (git === null) return refuse("not_found", noGit);
      yield* requireTrustedRepository({ git, codebase, guard, scope });
      const hasBase = yield* hasWorktreeBase({
        git,
        repoRoot: codebase.rootPath,
        defaultBranch: codebase.defaultBranch,
      });
      if (hasBase !== true) {
        return refuse(
          "not_found",
          hasBase === "unknown"
            ? `${name} has no commit on this computer, and Zeke could not reach its remote to get one. Try again later.`
            : `${name} has no commit to start from yet. The person has to make the first one.`,
        );
      }
      return {
        start: {
          workplace: copy,
          base: null,
          notes: [
            `It starts from the latest default branch of ${name}. Nothing you changed in this thread is there.`,
          ],
        },
        chat: { ...place, executionMode: "worktree" as const },
      };
    }).pipe(
      Effect.catch((error) =>
        Effect.succeed(
          refuse(
            "not_found",
            error.code === "changed"
              ? `${repositoryName(codebase)} isn't where the person linked it any more. Tell them: they can link it again.`
              : `Zeke could not read ${repositoryName(codebase)}. Try again.`,
          ),
        ),
      ),
    );

  /** The folder of the thread to review: the caller's own, one inside it, or the one it reads itself. */
  const review = (
    scope: StudioScope,
    parent: StudioChat,
    reference: string,
  ): Effect.Effect<Workplace | Refusal, StudioStoreError> =>
    Effect.gen(function* () {
      const id = readStudioReference("thread", reference);
      const named = id === undefined ? undefined : yield* store.getChat(scope, id);
      if (!isLive(named)) {
        return refuse("not_found", "Zeke knows no thread with that ID or link to review.");
      }
      const isAllowed =
        named.chatId === parent.chatId ||
        named.chatId === parent.readsChatId ||
        (yield* store.listChatAncestors(scope, named.chatId)).some(
          ({ chatId }) => chatId === parent.chatId,
        );
      if (!isAllowed) {
        return refuse(
          "invalid_payload",
          "A reviewer can only read your own thread's folder, or that of a thread inside yours.",
        );
      }
      // A reviewer has no folder of its own, so reviewing one means reading what it reads.
      const read =
        named.access === "read_only"
          ? named.readsChatId === null
            ? undefined
            : yield* store.getChat(scope, named.readsChatId)
          : named;
      const context = isLive(read) ? yield* chatWorktree.readContext(scope, read.chatId) : null;
      const folder = context === null ? null : yield* chatWorktree.workingFolderOfContext(context);
      if (context === null || folder === null) {
        return refuse(
          "not_found",
          `"${cleanAgentText(named.title)}" has no folder to read yet. Wait until it has started.`,
        );
      }
      return {
        start: { workplace: "review", base: null, notes: [] },
        chat: {
          codebaseId: null,
          executionMode: "project_only",
          access: "read_only",
          readsChatId: context.chat.chatId,
        },
      };
    });

  const findWorkplace = (
    scope: StudioScope,
    parent: StudioChat,
    args: StartThreadArgs,
  ): Effect.Effect<Workplace | Refusal, StudioStoreError> =>
    Effect.gen(function* () {
      const isSeparate = args.where === "on_its_own";
      if (args.reviewOf !== undefined) {
        if (isSeparate) {
          return refuse(
            "invalid_payload",
            "A review reports back, so it goes under this thread. Leave `where` out.",
          );
        }
        return args.repository === undefined
          ? yield* review(scope, parent, args.reviewOf)
          : refuse("invalid_payload", "Pass `reviewOf` or `repository`, not both.");
      }
      if (parent.access === "read_only") {
        if (isSeparate) {
          return refuse(
            "not_allowed",
            "This thread may only read, so it can't start a thread on its own. Tell the person what it should do.",
          );
        }
        return refuse(
          "invalid_payload",
          "This thread may only read, so the threads it starts may too. Pass `reviewOf`.",
        );
      }
      const repository = pickRepository(
        parent,
        yield* readChatRepositories(store, scope, parent),
        args.repository,
      );
      if (repository === "none") return noRepository;
      if (repository !== "own") {
        return isRefusal(repository)
          ? repository
          : yield* latestOf(scope, repository, ["other_copy", "other_folder"]);
      }
      const own =
        isSeparate && parent.codebaseId !== null
          ? yield* store.getCodebase(scope, parent.codebaseId)
          : undefined;
      return own === undefined
        ? yield* ownCopy(scope, parent)
        : yield* latestOf(scope, own, ["own_copy", "folder"]);
    });

  const start = (
    caller: ZekeToolCall,
    args: StartThreadArgs,
  ): Effect.Effect<ZekeToolResponse, StudioStoreError> =>
    Effect.gen(function* () {
      const { scope, runId } = caller;
      const chatId = threadIdOf(caller.callKey);
      const made = yield* store.getChat(scope, chatId);
      if (made !== undefined && made.spawnedByRunId === runId) {
        return yield* answerAgain(scope, made);
      }
      // An agent wrote it, and both the person and other agents read it.
      const title = cleanAgentText(withPlainStudioMentions(args.title))
        .replace(/\s+/gu, " ")
        .trim();
      const brief = args.brief.trim();
      if (title === "" || brief === "") {
        return refuse("invalid_payload", "A thread needs a title and a brief.").refused;
      }
      if (!fitsInMail(brief)) {
        return refuse(
          "limit_exceeded",
          "Nothing was started: Zeke marks tags, and paths that look like commands, in a brief, and with that this one is too long to arrive whole. Shorten it: leave out pasted code and lists of paths, and say where to find them. The new thread's agent can read the rest in this thread with zeke_read_thread.",
        ).refused;
      }
      const parent = yield* store.getChat(scope, caller.chatId);
      const run = yield* store.getRun(scope, runId);
      if (!isLive(parent) || parent.status !== "active" || run === undefined) {
        return refuse("not_found", "This thread was settled or deleted, so it can't start others.")
          .refused;
      }

      const isSeparate = args.where === "on_its_own";
      const askedFor = args.askedFor?.trim() ?? "";
      const words = isSeparate
        ? yield* findPersonsWords(store, scope, parent.chatId, {
            quote: askedFor,
            questionId: args.questionId,
          })
        : undefined;
      if (isSeparate && words === undefined)
        return refuseUnasked(askedFor, args.questionId).refused;

      const workplace = yield* findWorkplace(scope, parent, args);
      if (isRefusal(workplace)) return workplace.refused;
      const readOnly = workplace.start.workplace === "review";
      const isInOtherRepository =
        workplace.start.workplace === "other_copy" || workplace.start.workplace === "other_folder";
      const chosen = chooseThreadTarget(run.target, deps.capabilities(scope), {
        ...args,
        readOnly,
        whyNot: (agent, permissionMode) =>
          readOnly
            ? whyCantOnlyRead(agent)
            : // Else a thread that must ask could get round it by handing its work to an agent that doesn't.
              // The same goes for work in another repository, which brings a setup of its own.
              (agent.provider !== run.target.provider || isInOtherRepository) &&
                permissionMode !== "full_access"
              ? whyItMightNotAsk(agent)
              : null,
      });
      if (!chosen.ok) return refuse("not_found", chosen.message).refused;
      const { target } = chosen;
      if (!(yield* deps.mayStart(scope, parent.chatId, target.provider))) {
        return refuse(
          "invalid_payload",
          "Antigravity may only work while the person is here, and they have written nothing in this thread or the ones around it since Zeke started. Name another `provider`, or ask the person.",
        ).refused;
      }

      const above = yield* readThreadStart(store, scope, parent.chatId);
      const threadStart: ThreadStart = {
        ...workplace.start,
        withoutOwnSetup:
          target.provider !== run.target.provider ||
          isInOtherRepository ||
          above?.withoutOwnSetup === true,
        byFullAccess: run.target.options.permissionMode === "full_access",
        notes: [...(isSeparate ? [ownWorkNote] : []), ...workplace.start.notes, ...chosen.notes],
      };
      const chat = {
        ...workplace.chat,
        chatId,
        spawnedByRunId: runId,
        title,
        // An agent chose the words, so the person may change them and no model need.
        titleSource: "generated",
        lastTarget: target,
        maxFromRun: maxThreadsStartedPerRun,
        brief: {
          id: threadBriefId(chatId),
          body: brief,
          payload: { start: threadStart, ...words },
        },
      } as const;
      return yield* Effect.suspend(
        (): Effect.Effect<CreateChildChatResult | Refusal, StudioStoreError> =>
          caller.canStillAct()
            ? isSeparate
              ? store.createSeparateChat(scope, chat)
              : store.createChildChat(scope, { ...chat, parentChatId: parent.chatId })
            : Effect.succeed(
                refuse(
                  "storage_error",
                  "This turn was stopped, or Zeke took too long, before the thread was made. Nothing was started.",
                ),
              ),
      ).pipe(
        Effect.catch((error) =>
          error instanceof StudioInvalidInputError || error instanceof StudioNotFoundError
            ? Effect.succeed(
                refuse(
                  ...((error instanceof StudioInvalidInputError
                    ? refusedStarts[error.reason]
                    : undefined) ?? [
                    "not_found",
                    "This thread, its project or its repository changed just now. Nothing was started.",
                  ]),
                ),
              )
            : Effect.fail(error),
        ),
        Effect.flatMap((created) =>
          isRefusal(created)
            ? Effect.succeed(created.refused)
            : created.replayed
              ? answerAgain(scope, created.chat)
              : (isSeparate
                  ? deps.startedOnItsOwn(scope, parent.chatId, chatId)
                  : Effect.void
                ).pipe(
                  Effect.andThen(deps.showThread(scope, chatId)),
                  Effect.andThen(deps.mailSaved(scope, [created.brief])),
                  Effect.as(answerFor(created.chat, target, threadStart)),
                ),
        ),
      );
    });

  return start;
};
