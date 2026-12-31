import {
  canonicalJsonStringify,
  type StudioActivityItem,
  type ZekeToolName,
  type ZekeToolResponse,
  zekeTools,
} from "@zeke/shared";
import { withPlainStudioMentions } from "@zeke/shared/studioMentions";
import { clampStudioTitle, firstSingleLine, isRecord } from "./adapters/adapterUtils.ts";
import { studioDocumentMcpServerName } from "./adapters/documentOpsTools.ts";
import type { AdapterToolCall } from "./HarnessAdapter.ts";

/**
 * Plain words for the steps that are calls to Zeke's own tools. A harness
 * titles such a step with the tool's name, in a form of its own, and often
 * with the ID it was given; the person should read "Read Pricing ideas".
 *
 * The name of a thread, channel or doc is only known from Zeke's answer, which the runner
 * passes on before the harness reports the step as done. So a step starts with
 * what its arguments say, and gets its last title when it ends.
 */

const textAt = (value: unknown, ...keys: ReadonlyArray<string>): string | undefined => {
  const found = keys.reduce<unknown>((at, key) => (isRecord(at) ? at[key] : undefined), value);
  return typeof found === "string" && found.trim() !== ""
    ? firstSingleLine(withPlainStudioMentions(found), 100)
    : undefined;
};

/** What a step says for `args`, and once Zeke answered, for `data` too. */
type ToolTitle = (args: unknown, data: unknown) => string;

const editedTitle = (data: unknown, title: string): string =>
  textAt(data, "state") === "waiting" ? `Asked you to edit ${title}` : `Edited ${title}`;

const titles: Readonly<Record<ZekeToolName, ToolTitle>> = {
  zeke_current_thread: () => "Checked this thread",
  zeke_list_projects: () => "Listed projects",
  zeke_list_threads: (_args, data) => {
    const inside = textAt(data, "parent", "title") ?? textAt(data, "project", "name");
    return inside === undefined ? "Listed threads" : `Listed threads in ${inside}`;
  },
  zeke_search_threads: (args) => {
    const query = textAt(args, "query");
    return query === undefined ? "Searched threads" : `Searched threads for “${query}”`;
  },
  zeke_read_thread: (_args, data) => `Read ${textAt(data, "thread", "title") ?? "a thread"}`,
  zeke_ask_user: (args, data) => {
    if (textAt(args, "about") === "repository") return "Asked you which repo this is for";
    const parent = textAt(data, "asked", "title");
    return parent === undefined ? "Asked you a question" : `Asked ${parent}`;
  },
  zeke_question_guide: () => "Read how to lay out a question",
  zeke_answer_question: (_args, data) =>
    `Answered ${textAt(data, "askedBy", "title") ?? "another thread"}`,
  zeke_pass_question_to_person: (_args, data) =>
    `Passed you a question from ${textAt(data, "askedBy", "title") ?? "another thread"}`,
  zeke_send_message: (_args, data) =>
    `Wrote to ${textAt(data, "thread", "title") ?? "another thread"}`,
  zeke_list_repositories: () => "Looked at linked repos",
  zeke_start_thread: (args) => {
    const title = textAt(args, "title");
    return title === undefined ? "Started a thread" : `Started “${title}”`;
  },
  zeke_stop_thread: (_args, data) => {
    const title = textAt(data, "title");
    return title === undefined ? "Stopped a thread" : `Stopped “${title}”`;
  },
  zeke_list_channels: () => "Listed channels",
  zeke_read_channel: (_args, data) => `Read ${textAt(data, "channel", "name") ?? "a channel"}`,
  zeke_search_channel_messages: (args, data) => {
    const query = textAt(args, "query");
    const searched = `Searched ${textAt(data, "channel", "name") ?? "a channel"}`;
    return query === undefined ? searched : `${searched} for “${query}”`;
  },
  zeke_send_channel_message: (_args, data) => {
    const place = textAt(data, "to", "name");
    return textAt(data, "state") === "waiting"
      ? `Asked you to send a message${place === undefined ? "" : ` to ${place}`}`
      : `Sent a message${place === undefined ? "" : ` to ${place}`}`;
  },
  zeke_list_spaces: () => "Listed Spaces",
  zeke_list_space_items: (_args, data) => {
    const space = textAt(data, "space", "name");
    return space === undefined ? "Listed items in Spaces" : `Listed items in ${space}`;
  },
  zeke_read_space_doc: (_args, data) => `Read ${textAt(data, "doc", "title") ?? "a doc"}`,
  zeke_edit_space_doc: (_args, data) => editedTitle(data, textAt(data, "doc", "title") ?? "a doc"),
  zeke_read_space_slides: (_args, data) => `Read ${textAt(data, "deck", "title") ?? "slides"}`,
  zeke_edit_space_slides: (_args, data) =>
    editedTitle(data, textAt(data, "deck", "title") ?? "slides"),
  zeke_read_space_sheets: (_args, data) => `Read ${textAt(data, "workbook", "title") ?? "a sheet"}`,
  zeke_edit_space_sheets: (_args, data) =>
    editedTitle(data, textAt(data, "workbook", "title") ?? "a sheet"),
  zeke_read_space_whiteboard: (_args, data) =>
    `Read ${textAt(data, "whiteboard", "title") ?? "a whiteboard"}`,
  zeke_edit_space_whiteboard: (_args, data) =>
    editedTitle(data, textAt(data, "whiteboard", "title") ?? "a whiteboard"),
};

type StartedThread = NonNullable<StudioActivityItem["startedThread"]>;

/** The thread an answer says was started, which the window shows as a card in place of the step. */
const startedThreadIn = (tool: ZekeToolName, data: unknown): StartedThread | undefined => {
  if (tool !== "zeke_start_thread") return undefined;
  const chatId = textAt(data, "threadId");
  return chatId === undefined ? undefined : { chatId, title: textAt(data, "title") ?? "" };
};

export type OtherThreads = NonNullable<StudioActivityItem["otherThreads"]>;

const threadIn = (value: unknown): OtherThreads["threads"] => {
  const chatId = textAt(value, "id");
  return chatId === undefined ? [] : [{ chatId, title: textAt(value, "title") ?? "" }];
};

/**
 * The other threads a call by the agent of `ownChatId` was about, for a line the person
 * always sees. What it sent or started is told by a card of its own.
 */
const otherThreadsIn = (
  tool: ZekeToolName,
  data: unknown,
  ownChatId: string,
): OtherThreads | undefined => {
  if (!isRecord(data)) return undefined;
  if (tool === "zeke_read_thread") {
    const [read] = threadIn(data.thread);
    return read === undefined || read.chatId === ownChatId
      ? undefined
      : { how: "read", threads: [read] };
  }
  if (tool === "zeke_answer_question") {
    return { how: "answered", threads: threadIn(data.askedBy) };
  }
  if (tool !== "zeke_list_threads" && tool !== "zeke_search_threads") return undefined;
  const threads = (Array.isArray(data.threads) ? data.threads : [])
    .flatMap(threadIn)
    .filter(({ chatId }) => chatId !== ownChatId);
  const inside = textAt(data, "parent", "title") ?? textAt(data, "project", "name");
  return { how: "looked", threads, ...(inside === undefined ? {} : { inside }) };
};

/** What a step says that failed, or may have: the tool's own words would claim it was done. */
const failedTitles: Partial<Readonly<Record<ZekeToolName, string>>> = {
  zeke_ask_user: "Tried to ask you a question",
  zeke_answer_question: "Tried to answer another thread",
  zeke_pass_question_to_person: "Tried to pass you a question",
  zeke_send_message: "Tried to write to another thread",
  zeke_start_thread: "Tried to start a thread",
  zeke_stop_thread: "Tried to stop a thread",
  zeke_list_channels: "Tried to list channels",
  zeke_read_channel: "Tried to read a channel",
  zeke_search_channel_messages: "Tried to search a channel",
  zeke_send_channel_message: "Tried to send a message",
  zeke_list_spaces: "Tried to list Spaces",
  zeke_list_space_items: "Tried to list items in Spaces",
  zeke_read_space_doc: "Tried to read a doc",
  zeke_edit_space_doc: "Tried to edit a doc",
  zeke_read_space_slides: "Tried to read slides",
  zeke_edit_space_slides: "Tried to edit slides",
  zeke_read_space_sheets: "Tried to read a sheet",
  zeke_edit_space_sheets: "Tried to edit a sheet",
  zeke_read_space_whiteboard: "Tried to read a whiteboard",
  zeke_edit_space_whiteboard: "Tried to edit a whiteboard",
};

const names: ReadonlySet<string> = new Set(zekeTools.map(({ name }) => name));
const isZekeToolName = (name: string): name is ZekeToolName => names.has(name);

/**
 * The names harnesses give a tool of Studio's own server: `mcp__server__tool`
 * (Claude Code), `server_tool` (OpenCode), and Antigravity's `mcp(server/tool)` and
 * `Run mcp_server_tool?`. Whole, so a tool of another server never gets our words.
 */
const nameWithServer = /^(?:Run )?(?:mcp\(|mcp__?)?(\w+?)(?:__|[/:._])(zeke_[a-z_]+)\)?\??$/;

const toolNamed = (
  name: string,
  { input, serverName }: Partial<AdapterToolCall> = {},
): ZekeToolName | undefined => {
  const server = serverName ?? studioDocumentMcpServerName;
  const besideName = isRecord(input) ? input.ServerName : undefined;
  if (besideName !== undefined && besideName !== server) return undefined;
  const text = name.trim();
  const withServer = nameWithServer.exec(text);
  let tool: string | undefined;
  if (withServer !== null) {
    tool = withServer[1] === server ? withServer[2] : undefined;
  } else if (besideName !== undefined) {
    // Antigravity's `MCP Tool tool`, which alone could be any server's.
    tool = /^MCP Tool (\w+)\??$/.exec(text)?.[1];
  } else if (serverName === undefined) {
    // Codex and Pi name the tool alone.
    tool = text;
  }
  return tool !== undefined && isZekeToolName(tool) ? tool : undefined;
};

/** The arguments themselves, also when Antigravity wraps them in a call of its own. */
const argumentsOf = (input: unknown): Readonly<Record<string, unknown>> | undefined => {
  if (!isRecord(input)) return undefined;
  if (input.ToolName === undefined) return input;
  return isRecord(input.Arguments) ? input.Arguments : {};
};

/**
 * Answers kept for steps not yet reported done; a harness that never reports one must not
 * add up. Of older ones only the threads are kept, each once.
 */
const maxAnswersKept = 32;

const howWords = { read: "Read", looked: "Looked through", answered: "Answered" } as const;

export interface ZekeToolActivities {
  /** Notes what Zeke answered a call, before the harness hears it, and how much text came before. */
  readonly answered: (
    tool: string,
    args: unknown,
    response: ZekeToolResponse,
    contentOffset: number,
  ) => void;
  /** The step as the person should read it; any that isn't a Zeke tool's comes back as it is. */
  readonly describe: (item: StudioActivityItem, call?: AdapterToolCall) => StudioActivityItem;
  /**
   * Steps for calls about other threads that the harness never reported, such as a
   * sub-agent's, so the person always sees them. For the end of the run, each with the
   * place its answer had in the text: what was written after it is no older for it.
   */
  readonly unreported: () => ReadonlyArray<StudioActivityItem>;
}

/** What a step is told by Zeke's answer to its call. */
interface ToolAnswer {
  readonly title: string;
  /** Why Zeke refused the call. Some harnesses report such a step as done all the same. */
  readonly refusal: string | undefined;
  readonly startedThread: StartedThread | undefined;
  readonly otherThreads: OtherThreads | undefined;
  readonly at: string;
  readonly contentOffset: number;
}

/** All that an answer tells a step, to see whether two say the same. */
const wordsOf = ({ title, refusal, startedThread, otherThreads }: ToolAnswer): string =>
  JSON.stringify([title, refusal, startedThread, otherThreads]);

/** What a call and its step are matched by; `undefined` for arguments that are no JSON, which Zeke refuses. */
const keyOf = (args: unknown): string | undefined => {
  try {
    return canonicalJsonStringify(args);
  } catch {
    return undefined;
  }
};

/** One for each run, by the thread it is in. */
export const makeZekeToolActivities = (ownChatId: string): ZekeToolActivities => {
  const steps = new Map<
    string,
    {
      readonly tool: ZekeToolName;
      /** How many calls were answered when the step was first told of. */
      readonly since: number;
      /** And when it was first told of as done: its own answer is before that. */
      until: number | undefined;
      args: Readonly<Record<string, unknown>> | undefined;
      answer: ToolAnswer | undefined;
    }
  >();
  const answers: Array<
    ToolAnswer & {
      readonly tool: ZekeToolName;
      readonly args: string;
      /** Which one of the run it is, from 0. */
      readonly nth: number;
    }
  > = [];
  let answeredCalls = 0;

  /** The threads of answers no longer kept, by what was done with them and where they are. */
  const older = new Map<
    string,
    {
      readonly how: OtherThreads["how"];
      readonly inside: string | undefined;
      readonly threads: Map<string, OtherThreads["threads"][number]>;
      at: string;
      contentOffset: number;
    }
  >();
  const keepThreads = ({ otherThreads, at, contentOffset }: ToolAnswer) => {
    if (otherThreads === undefined || otherThreads.threads.length === 0) return;
    const { how, inside, threads } = otherThreads;
    const key = JSON.stringify([how, inside]);
    const kept = older.get(key) ?? { how, inside, threads: new Map(), at, contentOffset };
    for (const thread of threads) kept.threads.set(thread.chatId, thread);
    older.set(key, Object.assign(kept, { at, contentOffset }));
  };
  const olderAnswers = () =>
    [...older.values()].map(({ how, inside, threads, at, contentOffset }) => {
      const [first, ...more] = threads.values();
      return {
        title: `${howWords[how]} ${more.length === 0 ? first?.title || "a thread" : `${threads.size} threads`}`,
        otherThreads: {
          how,
          threads: [...threads.values()],
          ...(inside === undefined ? {} : { inside }),
        },
        at,
        contentOffset,
      };
    });

  /**
   * The answer to a step's call. No harness tells which of two like calls was answered, and a
   * sub-agent's may have no step at all. So it is the first since the step began. A step told of
   * only once it was answered has no such order to go by: it takes an answer only if every one that
   * could be its own says the same. The threads of an answer no step took are shown all the same.
   */
  const takeAnswer = (
    step: { tool: ZekeToolName; args: unknown; since: number; until: number },
    onlyRefused: boolean,
  ): ToolAnswer | undefined => {
    const key = step.args === undefined ? undefined : canonicalJsonStringify(step.args);
    const like = answers.filter(
      ({ tool, args, nth, refusal }) =>
        tool === step.tool &&
        nth < step.until &&
        (key === undefined || args === key) &&
        (!onlyRefused || refusal !== undefined),
    );
    const inOrder = like.find(({ nth }) => nth >= step.since);
    const isClear = inOrder !== undefined || new Set(like.map(wordsOf)).size === 1;
    const answer = isClear ? (inOrder ?? like[0]) : undefined;
    if (answer !== undefined) answers.splice(answers.indexOf(answer), 1);
    return answer;
  };

  return {
    answered: (tool, args, response, contentOffset) => {
      if (!isZekeToolName(tool)) return;
      const key = keyOf(args);
      if (key === undefined) return;
      const data = response.ok ? response.data : undefined;
      answers.push({
        tool,
        args: key,
        nth: answeredCalls,
        title: (response.ok ? undefined : failedTitles[tool]) ?? titles[tool](args, data),
        refusal: response.ok ? undefined : response.message,
        startedThread: startedThreadIn(tool, data),
        otherThreads: otherThreadsIn(tool, data, ownChatId),
        at: new Date().toISOString(),
        contentOffset,
      });
      answeredCalls += 1;
      const dropped = answers.length > maxAnswersKept ? answers.shift() : undefined;
      if (dropped !== undefined) keepThreads(dropped);
    },

    describe: (item, call) => {
      const tool = toolNamed(call?.name ?? item.title, call);
      const step =
        steps.get(item.id) ??
        (tool === undefined
          ? undefined
          : { tool, since: answeredCalls, until: undefined, args: undefined, answer: undefined });
      if (step === undefined) return item;
      steps.set(item.id, step);
      step.args = argumentsOf(call?.input) ?? step.args;
      const isDone = item.status === "completed" || item.status === "failed";
      if (isDone) {
        const until = (step.until ??= answeredCalls);
        step.answer ??= takeAnswer({ ...step, until }, item.status === "failed");
      }
      const { answer } = step;
      const refusal = answer?.refusal;
      const status = refusal === undefined ? item.status : "failed";
      return {
        ...item,
        status,
        kind: "tool",
        title: clampStudioTitle(
          answer?.title ??
            (isDone ? failedTitles[step.tool] : undefined) ??
            titles[step.tool](step.args, undefined),
          "Used Zeke",
        ),
        // A harness repeats the arguments here; only what went wrong adds to the title.
        detail:
          status !== "failed"
            ? null
            : refusal === undefined
              ? item.detail
              : firstSingleLine(refusal, 300),
        ...(answer?.startedThread === undefined ? {} : { startedThread: answer.startedThread }),
        ...(answer?.otherThreads === undefined ? {} : { otherThreads: answer.otherThreads }),
      };
    },

    unreported: () => {
      const untold = [...olderAnswers(), ...answers.splice(0)];
      older.clear();
      return untold.flatMap(({ title, otherThreads, at, contentOffset }, index) =>
        otherThreads === undefined
          ? []
          : [
              {
                id: `zeke-threads-${index}`,
                kind: "tool" as const,
                title: clampStudioTitle(title, "Used Zeke"),
                detail: null,
                status: "completed" as const,
                startedAt: at,
                finishedAt: at,
                contentOffset,
                otherThreads,
              },
            ],
      );
    },
  };
};
