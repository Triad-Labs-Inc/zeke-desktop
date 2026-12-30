import {
  type StudioScope,
  type ZekeTool,
  zekeAnswerQuestionTool,
  zekeAskUserTool,
  zekeToolArgumentOptions,
  zekeCurrentThreadTool,
  zekeEditSpaceDocTool,
  zekeEditSpaceSheetsTool,
  zekeEditSpaceSlidesTool,
  zekeEditSpaceWhiteboardTool,
  zekeListChannelsTool,
  zekeListProjectsTool,
  zekeListRepositoriesTool,
  zekeListSpaceItemsTool,
  zekeListSpacesTool,
  zekeListThreadsTool,
  zekeMaxToolArgumentsBytes,
  zekeMaxToolMessageLength,
  zekeMaxToolResultBytes,
  zekeReadChannelTool,
  zekeReadSpaceDocTool,
  zekeReadSpaceSheetsTool,
  zekeReadSpaceSlidesTool,
  zekeReadSpaceWhiteboardTool,
  zekeReadThreadTool,
  zekeSearchChannelMessagesTool,
  zekeSearchThreadsTool,
  zekeSendChannelMessageTool,
  zekeSendMessageTool,
  zekePassQuestionTool,
  zekeQuestionGuideTool,
  zekeStartThreadTool,
  zekeStopThreadTool,
  type ZekeToolFailureCode,
  type ZekeToolName,
  type ZekeToolResponse,
} from "@zeke/shared";
import { Effect, Schema } from "effect";
import type { ZekeToolCaller, ZekeToolCallHandler } from "./runnerSupervisorTypes.ts";
import type { StudioStoreError } from "./store/StudioStore.ts";
import type { SendMessageArgs } from "./studioSendMessage.ts";
import type { StudioQuestions } from "./studioQuestions.ts";
import { callKeyOf } from "./studioCallKey.ts";
import { makeListRepositories } from "./studioRepositories.ts";
import { makeStudioThreadReading, type StudioThreadReadingDeps } from "./studioThreadReading.ts";
import type { StartThreadArgs } from "./studioStartThread.ts";
import type { StopThreadArgs } from "./studioStopThreads.ts";
import type { DmGrantLookup } from "./studioDmGrants.ts";
import type { StudioWorkspaceService } from "./StudioWorkspace.ts";
import type { SpaceDocViews } from "./studioSpaceDocViews.ts";
import type { StudioSpaceEditingService } from "./studioSpaceEditing.ts";
import { makeStudioWorkspaceReading } from "./studioWorkspaceReading.ts";
import type { StudioWorkspaceSending } from "./studioWorkspaceSending.ts";

/**
 * Main's answers to the Zeke tools (`zekeTools` in `@zeke/shared`).
 *
 * Studio lets these through in every permission mode, without asking the person,
 * so a handler is where a tool's rules live. It knows who is calling only from
 * `caller`, which is Main's own run record. An ID in the arguments is a claim:
 * look it up in `caller.scope` and answer `not_found` when it is not there.
 *
 * A tool that changes something must be safe to call twice, because an agent that
 * got no answer in time may try again while the first call is still at work:
 *
 * 1. In the one transaction that makes the change, save `caller.callKey` with it
 *    under a unique constraint. If the key is there already, change nothing and
 *    answer as the first call did. The key is the same for the same tool and
 *    arguments in one run. A tool whose identical call can be meant twice (send,
 *    start, ask) therefore needs an argument that tells the calls apart, or the
 *    second one is taken for a retry and never happens.
 * 2. Right before that transaction, stop unless `caller.canStillAct()`: past the
 *    deadline the agent has been told to check, and must not find the change
 *    arriving after it looked.
 */

export interface StudioZekeToolsDeps extends StudioThreadReadingDeps {
  readonly questions: StudioQuestions["tools"];
  readonly sendMessage: ZekeToolHandler<SendMessageArgs>;
  readonly isScopeOpen: (scope: StudioScope) => boolean;
  readonly startThread: ZekeToolHandler<StartThreadArgs>;
  readonly stopThread: ZekeToolHandler<StopThreadArgs>;
  readonly sendChannelMessage: StudioWorkspaceSending["sendChannelMessage"];
  readonly spaceEditing: Pick<
    StudioSpaceEditingService,
    "editSpaceDoc" | "editSpaceSlides" | "editSpaceSheets" | "editSpaceWhiteboard" | "spaceLost"
  >;
  readonly spaceDocViews: SpaceDocViews;
  /** The channels, direct messages and Spaces of the workspace the calling thread is in. */
  readonly workspace: StudioWorkspaceService;
  readonly isWokenByAnswerAlone?: DmGrantLookup["isWokenByAnswerAlone"];
}

/** What a handler knows of the call it answers. */
export interface ZekeToolCall extends ZekeToolCaller {
  /**
   * The same for every call with this tool and these arguments within a run, whether a
   * retry or meant twice: send, start and ask need an argument that tells calls apart.
   */
  readonly callKey: string;
  /** Whether the run is still at work and the agent still waiting for this answer. */
  readonly canStillAct: () => boolean;
}

type ZekeToolHandler<Args> = (
  caller: ZekeToolCall,
  args: Args,
) => Effect.Effect<ZekeToolResponse, StudioStoreError>;

type CheckedZekeTool = ZekeToolHandler<Readonly<Record<string, unknown>>>;

const refuse = (error: ZekeToolFailureCode, message: string): ZekeToolResponse => ({
  ok: false,
  error,
  message: message.slice(0, zekeMaxToolMessageLength),
});

const jsonBytes = (value: unknown): number =>
  Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");

/** Puts a tool's own argument check in front of its handler. */
const answerWith = <Name extends string, Args>(
  tool: ZekeTool<Name, Args>,
  handler: ZekeToolHandler<Args>,
): CheckedZekeTool => {
  const decode = Schema.decodeUnknownEffect(tool.args, zekeToolArgumentOptions);
  return (caller, raw) =>
    decode(raw).pipe(
      Effect.matchEffect({
        onFailure: (issue) =>
          Effect.succeed(
            refuse("invalid_payload", `Invalid arguments for "${tool.name}": ${issue.message}`),
          ),
        onSuccess: (args) => handler(caller, args),
      }),
    );
};

const currentThread =
  ({ store }: StudioZekeToolsDeps): ZekeToolHandler<unknown> =>
  ({ scope, chatId, runId }) =>
    Effect.gen(function* () {
      const chat = yield* store.getChat(scope, chatId);
      const run = yield* store.getRun(scope, runId);
      if (chat === undefined || run === undefined) {
        return refuse("not_found", "This thread is no longer in Studio.");
      }
      const project =
        chat.projectId === null ? undefined : yield* store.getProject(scope, chat.projectId);
      return {
        ok: true,
        data: {
          threadId: chat.chatId,
          title: chat.title,
          projectId: project?.projectId ?? null,
          projectName: project?.name ?? null,
          permissionMode: run.target.options.permissionMode,
          model: run.target.model,
        },
      };
    });

/** Checks a call before its handler sees it, and the handler's answer before the agent does. */
export const dispatchZekeTools = (
  handlers: Readonly<Record<string, CheckedZekeTool>>,
  isScopeOpen: StudioZekeToolsDeps["isScopeOpen"],
): ZekeToolCallHandler => {
  const byName: ReadonlyMap<string, CheckedZekeTool> = new Map(Object.entries(handlers));

  return (caller, tool, args) =>
    Effect.gen(function* () {
      const handler = byName.get(tool);
      if (handler === undefined) {
        return refuse("not_found", `Zeke has no tool named "${tool}".`);
      }
      if (jsonBytes(args) > zekeMaxToolArgumentsBytes) {
        return refuse("limit_exceeded", `The arguments for "${tool}" are too long.`);
      }
      if (!isScopeOpen(caller.scope) || !caller.isActive()) {
        return refuse("not_found", "This run is no longer active, so Zeke did not answer.");
      }
      const canStillAct = () => caller.isActive() && Date.now() < caller.deadlineAt;
      if (!canStillAct()) {
        return refuse("storage_error", `Zeke was too busy to start "${tool}". Nothing was done.`);
      }
      const callKey = callKeyOf(caller.runId, tool, args);
      const answer = yield* handler({ ...caller, callKey, canStillAct }, args);
      if (!answer.ok) {
        // Cut to length: the runner drops an answer whose message is too long.
        return refuse(answer.error, answer.message);
      }
      return jsonBytes(answer) > zekeMaxToolResultBytes
        ? refuse("limit_exceeded", `"${tool}" ran, but its answer is too long to send.`)
        : answer;
    }).pipe(
      Effect.catch((error) =>
        Effect.logError(`Zeke tool ${tool} failed: ${error["_tag"]}`).pipe(
          Effect.as(refuse("storage_error", "Studio could not read or save its data. Try again.")),
        ),
      ),
    );
};

/** Answers a tool call from a run; the one handler `RunnerSupervisor` dispatches them to. */
export const makeStudioZekeTools = (deps: StudioZekeToolsDeps): ZekeToolCallHandler => {
  const threads = makeStudioThreadReading(deps);
  const workspace = makeStudioWorkspaceReading({
    ...deps,
    views: deps.spaceDocViews,
    spaceLost: deps.spaceEditing.spaceLost,
  });
  const handlers: Readonly<Record<ZekeToolName, CheckedZekeTool>> = {
    zeke_current_thread: answerWith(zekeCurrentThreadTool, currentThread(deps)),
    zeke_list_projects: answerWith(zekeListProjectsTool, threads.listProjects),
    zeke_list_threads: answerWith(zekeListThreadsTool, threads.listThreads),
    zeke_search_threads: answerWith(zekeSearchThreadsTool, threads.searchThreads),
    zeke_read_thread: answerWith(zekeReadThreadTool, threads.readThread),
    zeke_ask_user: answerWith(zekeAskUserTool, deps.questions.askUser),
    zeke_question_guide: answerWith(zekeQuestionGuideTool, deps.questions.questionGuide),
    zeke_answer_question: answerWith(zekeAnswerQuestionTool, deps.questions.answerQuestion),
    zeke_pass_question_to_person: answerWith(zekePassQuestionTool, deps.questions.passQuestion),
    zeke_send_message: answerWith(zekeSendMessageTool, deps.sendMessage),
    zeke_list_repositories: answerWith(zekeListRepositoriesTool, makeListRepositories(deps.store)),
    zeke_start_thread: answerWith(zekeStartThreadTool, deps.startThread),
    zeke_stop_thread: answerWith(zekeStopThreadTool, deps.stopThread),
    zeke_list_channels: answerWith(zekeListChannelsTool, workspace.listChannels),
    zeke_read_channel: answerWith(zekeReadChannelTool, workspace.readChannel),
    zeke_search_channel_messages: answerWith(
      zekeSearchChannelMessagesTool,
      workspace.searchMessages,
    ),
    zeke_send_channel_message: answerWith(zekeSendChannelMessageTool, deps.sendChannelMessage),
    zeke_list_spaces: answerWith(zekeListSpacesTool, workspace.listSpaces),
    zeke_list_space_items: answerWith(zekeListSpaceItemsTool, workspace.listSpaceItems),
    zeke_read_space_doc: answerWith(zekeReadSpaceDocTool, workspace.readSpaceDoc),
    zeke_edit_space_doc: answerWith(zekeEditSpaceDocTool, deps.spaceEditing.editSpaceDoc),
    zeke_read_space_slides: answerWith(zekeReadSpaceSlidesTool, workspace.readSpaceSlides),
    zeke_edit_space_slides: answerWith(zekeEditSpaceSlidesTool, deps.spaceEditing.editSpaceSlides),
    zeke_read_space_sheets: answerWith(zekeReadSpaceSheetsTool, workspace.readSpaceSheets),
    zeke_edit_space_sheets: answerWith(zekeEditSpaceSheetsTool, deps.spaceEditing.editSpaceSheets),
    zeke_read_space_whiteboard: answerWith(
      zekeReadSpaceWhiteboardTool,
      workspace.readSpaceWhiteboard,
    ),
    zeke_edit_space_whiteboard: answerWith(
      zekeEditSpaceWhiteboardTool,
      deps.spaceEditing.editSpaceWhiteboard,
    ),
  };
  return dispatchZekeTools(handlers, deps.isScopeOpen);
};
