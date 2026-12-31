import type { StudioActivityItem, ZekeToolResponse } from "@zeke/shared";
import { afterEach, describe, expect, it } from "vitest";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type { AdapterRunEmitter } from "../src/runner/HarnessAdapter.ts";
import {
  handleAcpNotification,
  type TrackedAcpToolCall,
} from "../src/runner/adapters/antigravityProtocol.ts";
import {
  createClaudeAttemptStreamTracker,
  describeClaudeToolActivity,
} from "../src/runner/adapters/claudeStreamHelpers.ts";
import { codexToolCallOf, mapCodexItemActivity } from "../src/runner/adapters/codexProtocol.ts";
import {
  createOpenCodeStreamState,
  handleOpenCodeSseEvent,
} from "../src/runner/adapters/opencodeProtocol.ts";
import {
  createOpenCode2StreamState,
  handleOpenCode2SseEvent,
} from "../src/runner/adapters/opencodeV2Protocol.ts";
import { withParagraphBreaks } from "../src/runner/adapters/paragraphBreaks.ts";
import {
  createPiEventHandlerState,
  handlePiRpcStreamEvent,
} from "../src/runner/adapters/piProtocol.ts";
import { makeZekeToolActivities } from "../src/runner/zekeToolActivity.ts";
import {
  cleanupTempDirs,
  makeDirectRuntimeHarness,
  makeStartRunCommand,
  makeTempDir,
  waitFor,
} from "./studioRunnerTestHelpers.ts";

afterEach(cleanupTempDirs);

type Args = Readonly<Record<string, unknown>>;
/** Reports a call as the harness does, first as it starts and then as it ends. */
type Harness = (
  emitter: AdapterRunEmitter,
  tool: string,
  args: Args,
) => { readonly start: () => void; readonly end: (failed?: boolean) => void };

const claude: Harness = (emitter, tool, args) => {
  const tracker = createClaudeAttemptStreamTracker(emitter);
  const name = `mcp__studio_documents__${tool}`;
  return {
    start: () =>
      tracker.recordToolUse({
        id: "call",
        kind: "tool",
        ...describeClaudeToolActivity(name, args, null),
        backgrounded: false,
        call: { name, input: args },
      }),
    end: (failed = false) => tracker.recordToolResult("call", failed, failed ? "No thread" : "{}"),
  };
};

const codex =
  (item: Args): Harness =>
  (emitter, tool, args) => {
    const report = (status: "running" | "completed", more: Args = {}) => {
      const reported = { ...item, id: "call", tool, arguments: args, ...more };
      const activity = mapCodexItemActivity(reported, status);
      if (activity !== null) emitter.emitActivity(activity, codexToolCallOf(reported));
    };
    return {
      start: () => report("running"),
      end: (failed = false) => report("completed", failed ? { status: "failed" } : {}),
    };
  };

/** As one run registers it. */
const antigravityServer = "studio_documents_k3v9x2ab";

const antigravity =
  (title: (tool: string) => string, input: (tool: string, args: Args) => unknown): Harness =>
  (emitter, tool, args) => {
    const tracked = new Map<string, TrackedAcpToolCall>();
    const report = (update: Args) =>
      handleAcpNotification(
        { emitter },
        {
          method: "session/update",
          params: { update: { toolCallId: "call", ...update } },
        },
        tracked,
        antigravityServer,
      );
    return {
      start: () =>
        report({
          sessionUpdate: "tool_call",
          kind: "other",
          title: title(tool),
          rawInput: input(tool, args),
        }),
      end: (failed = false) =>
        report({ sessionUpdate: "tool_call_update", status: failed ? "failed" : "completed" }),
    };
  };

const openCode: Harness = (emitter, tool, input) => {
  const state = createOpenCodeStreamState("session");
  const report = (status: string) =>
    void handleOpenCodeSseEvent(
      emitter,
      {
        type: "message.part.updated",
        properties: {
          part: {
            type: "tool",
            sessionID: "session",
            messageID: "message",
            callID: "call",
            tool: `studio_documents_${tool}`,
            state: { status, input },
          },
        },
      },
      state,
    );
  return {
    start: () => report("running"),
    end: (failed = false) => report(failed ? "error" : "completed"),
  };
};

const openCode2: Harness = (emitter, tool, input) => {
  const state = createOpenCode2StreamState("session");
  const report = (type: string, more: Args = {}) =>
    void handleOpenCode2SseEvent(
      emitter,
      { type, data: { sessionID: "session", id: "call", ...more } },
      state,
    );
  return {
    start: () => {
      report("session.tool.input.started", { name: `studio_documents_${tool}` });
      report("session.tool.called", { input });
    },
    end: (failed = false) => report(failed ? "session.tool.failed" : "session.tool.success"),
  };
};

const pi: Harness = (emitter, toolName, args) => {
  const state = createPiEventHandlerState();
  const report = (event: Args) =>
    void handlePiRpcStreamEvent(emitter, { toolCallId: "call", toolName, ...event }, state);
  return {
    start: () => report({ type: "tool_execution_start", args }),
    end: (failed = false) => report({ type: "tool_execution_end", isError: failed }),
  };
};

const harnesses: ReadonlyArray<readonly [string, Harness]> = [
  ["Claude Code", claude],
  ["Codex", codex({ type: "dynamicToolCall" })],
  ["a resumed Codex thread", codex({ type: "mcpToolCall", server: "studio_documents" })],
  [
    "Antigravity",
    antigravity(
      (tool) => `mcp(${antigravityServer}/${tool})`,
      (_tool, args) => args,
    ),
  ],
  [
    "Antigravity's own call_mcp_tool",
    antigravity(
      (tool) => `MCP Tool ${tool}`,
      (ToolName, Arguments) => ({ ServerName: antigravityServer, ToolName, Arguments }),
    ),
  ],
  [
    "Antigravity with no arguments shown",
    antigravity(
      (tool) => `Run mcp_${antigravityServer}_${tool}?`,
      () => undefined,
    ),
  ],
  ["OpenCode 1", openCode],
  ["OpenCode 2", openCode2],
  ["Pi", pi],
];

const id = "0b9f1c1e-8f1d-4c1b-9a51-3d7f1f0f8c11";
const pricing: ZekeToolResponse = {
  ok: true,
  data: { thread: { id, title: "Pricing ideas" } },
};

const unused = () => {};

/** The steps one call leaves in the conversation. */
const stepsOf = (
  harness: Harness,
  tool: string,
  args: Args,
  response: ZekeToolResponse,
): ReadonlyArray<StudioActivityItem> => {
  const steps: Array<StudioActivityItem> = [];
  const activities = makeZekeToolActivities("own");
  const emitter: AdapterRunEmitter = withParagraphBreaks({
    emitStarted: unused,
    emitPromptHandedOver: unused,
    emitTextDelta: unused,
    emitActivity: (item, call) => steps.push(activities.describe(item, call)),
    emitPlan: unused,
    requestApproval: () => Promise.reject(new Error("unused")),
    emitApprovalSettled: unused,
    emitProviderSessionBound: unused,
    emitTerminal: unused,
  });
  const call = harness(emitter, tool, args);
  call.start();
  activities.answered(tool, args, response, 0);
  call.end(!response.ok);
  return steps;
};

const readStep = (step: string, status: StudioActivityItem["status"]): StudioActivityItem => ({
  id: step,
  kind: "tool",
  title: "zeke_read_thread",
  detail: null,
  status,
  startedAt: "2026-01-01T00:00:00.000Z",
  finishedAt: null,
});
const readCall = (thread: string) => ({ name: "zeke_read_thread", input: { thread } });

const startStep = (status: "running" | "completed"): StudioActivityItem => ({
  ...readStep("call", status),
  title: "zeke_start_thread",
});

const tooMany: ZekeToolResponse = { ok: false, error: "limit_exceeded", message: "Too many" };
const late = (step: string, status: "completed" | "failed", input?: Args) =>
  [readStep(step, status), { name: "zeke_read_thread", input }] as const;
const answerRead = (activities: ReturnType<typeof makeZekeToolActivities>, title: string) =>
  activities.answered(
    "zeke_read_thread",
    { thread: title },
    title === "Secret" ? tooMany : { ok: true, data: { thread: { id: title, title } } },
    0,
  );

describe("a call to a Zeke tool in the conversation", () => {
  it.each(harnesses)("reads plainly from %s", (_name, harness) => {
    const read = stepsOf(harness, "zeke_read_thread", { thread: id }, pricing);
    expect(read[0]).toMatchObject({ title: "Read a thread", kind: "tool", status: "running" });
    expect(read.at(-1)).toMatchObject({
      title: "Read Pricing ideas",
      kind: "tool",
      detail: null,
      status: "completed",
    });

    const search = stepsOf(
      harness,
      "zeke_search_threads",
      { query: "walnut\ndesks" },
      { ok: true, data: { threads: [] } },
    );
    expect(search.at(-1)?.title).toBe("Searched threads for “walnut”");

    const inProject = stepsOf(
      harness,
      "zeke_list_threads",
      { project: "p" },
      { ok: true, data: { project: { id: "p", name: "Shop" }, threads: [] } },
    );
    expect(inProject.at(-1)?.title).toBe("Listed threads in Shop");
    for (const step of [...read, ...search, ...inProject]) {
      expect(`${step.title} ${step.detail ?? ""}`).not.toMatch(/zeke_|studio_documents|0b9f1c1e/);
    }

    const missing = stepsOf(
      harness,
      "zeke_read_thread",
      { thread: id },
      { ok: false, error: "not_found", message: "No thread" },
    );
    // Whatever the harness says of it, the reason is Zeke's.
    expect(missing.at(-1)).toMatchObject({
      title: "Read a thread",
      status: "failed",
      detail: "No thread",
    });
  });

  it.each(["studio_documents", "studio_documents_abcdefgh"])(
    "is not one on Antigravity when it names %s, which this run did not register",
    (server) => {
      for (const title of [
        `mcp(${server}/zeke_read_thread)`,
        `mcp__${server}__zeke_read_thread`,
        `Run mcp_${server}_zeke_read_thread?`,
        `${server}_zeke_read_thread`,
      ]) {
        const harness = antigravity(
          () => title,
          () => undefined,
        );
        const steps = stepsOf(harness, "zeke_read_thread", { thread: id }, pricing);
        expect(steps.map((step) => step.title)).toEqual([title, title]);
      }
      const proxied = antigravity(
        (tool) => `MCP Tool ${tool}`,
        (ToolName, Arguments) => ({ ServerName: server, ToolName, Arguments }),
      );
      const steps = stepsOf(proxied, "zeke_read_thread", { thread: id }, pricing);
      expect(steps.map((step) => step.title)).toEqual([
        "MCP Tool zeke_read_thread",
        "MCP Tool zeke_read_thread",
      ]);
    },
  );

  it("shows a document tool on Antigravity without the random part of the server's name", () => {
    const harness = antigravity(
      (tool) => `mcp(${antigravityServer}/${tool})`,
      (_tool, args) => args,
    );
    const steps = stepsOf(harness, "studio_document_read", {}, pricing);
    expect(steps.at(-1)?.title).toBe("mcp(studio_documents/studio_document_read)");
  });

  it.each([
    ["zeke_list_channels", {}, {}, "Listed channels", "Tried to list channels"],
    [
      "zeke_read_channel",
      { channel: id },
      { channel: { name: "#launch" } },
      "Read #launch",
      "Tried to read a channel",
    ],
    [
      "zeke_read_channel",
      { channel: id },
      { channel: { name: "DM with Grace" } },
      "Read DM with Grace",
      "Tried to read a channel",
    ],
    [
      "zeke_search_channel_messages",
      { channel: id, query: "walnut" },
      { channel: { name: "#launch" } },
      "Searched #launch for “walnut”",
      "Tried to search a channel",
    ],
    [
      "zeke_send_channel_message",
      { channel: id, text: "Hello" },
      { state: "sent", to: { kind: "channel", name: "# launch" } },
      "Sent a message to # launch",
      "Tried to send a message",
    ],
    [
      "zeke_send_channel_message",
      { channel: id, text: "Hello" },
      { state: "waiting", to: { kind: "dm", name: "Priya Raman" } },
      "Asked you to send a message to Priya Raman",
      "Tried to send a message",
    ],
    ["zeke_list_spaces", {}, {}, "Listed Spaces", "Tried to list Spaces"],
    [
      "zeke_list_space_items",
      { space: id },
      { space: { name: "Product" } },
      "Listed items in Product",
      "Tried to list items in Spaces",
    ],
    ["zeke_list_space_items", {}, {}, "Listed items in Spaces", "Tried to list items in Spaces"],
    [
      "zeke_read_space_doc",
      { doc: id },
      { doc: { title: "Product principles" } },
      "Read Product principles",
      "Tried to read a doc",
    ],
    [
      "zeke_edit_space_doc",
      { doc: id, ops: [] },
      { state: "edited", doc: { title: "Launch plan" } },
      "Edited Launch plan",
      "Tried to edit a doc",
    ],
    [
      "zeke_edit_space_doc",
      { doc: id, ops: [] },
      { state: "waiting", doc: { title: "Launch plan" } },
      "Asked you to edit Launch plan",
      "Tried to edit a doc",
    ],
    [
      "zeke_read_space_slides",
      { deck: id },
      { deck: { title: "December update" } },
      "Read December update",
      "Tried to read slides",
    ],
    [
      "zeke_edit_space_slides",
      { deck: id, slideOps: [] },
      { state: "waiting", deck: { title: "December update" } },
      "Asked you to edit December update",
      "Tried to edit slides",
    ],
    [
      "zeke_read_space_sheets",
      { workbook: id },
      { workbook: { title: "Release checklist" } },
      "Read Release checklist",
      "Tried to read a sheet",
    ],
    [
      "zeke_edit_space_sheets",
      { workbook: id, sheetOps: [] },
      { state: "edited", workbook: { title: "Release checklist" } },
      "Edited Release checklist",
      "Tried to edit a sheet",
    ],
    [
      "zeke_read_space_whiteboard",
      { whiteboard: id },
      { whiteboard: { title: "Onboarding ideas" } },
      "Read Onboarding ideas",
      "Tried to read a whiteboard",
    ],
    [
      "zeke_edit_space_whiteboard",
      { whiteboard: id, boardOps: [] },
      { state: "waiting", whiteboard: { title: "Onboarding ideas" } },
      "Asked you to edit Onboarding ideas",
      "Tried to edit a whiteboard",
    ],
  ] as const)("says what %s did in the workspace", (tool, args, data, done, tried) => {
    for (const [, harness] of harnesses) {
      const steps = stepsOf(harness, tool, args, { ok: true, data });
      expect(steps.at(-1)).toMatchObject({ title: done, status: "completed" });
      for (const { title, detail } of steps) {
        expect(`${title} ${detail ?? ""}`).not.toMatch(/zeke_|0b9f1c1e/);
      }
      const refused = stepsOf(harness, tool, args, {
        ok: false,
        error: "not_allowed",
        message: "The person has not opened it.",
      });
      expect(refused.at(-1)).toMatchObject({
        title: tried,
        status: "failed",
        detail: "The person has not opened it.",
      });
    }
  });

  it.each(harnesses)("names the thread it started, from %s", (_name, harness) => {
    const args = { title: "Landing page", brief: "Build it." };
    const started = stepsOf(harness, "zeke_start_thread", args, {
      ok: true,
      data: { threadId: id, title: "Landing page", link: null },
    });
    expect(started[0]?.startedThread).toBeUndefined();
    expect(started.at(-1)).toMatchObject({
      status: "completed",
      startedThread: { chatId: id, title: "Landing page" },
    });
    const refused = stepsOf(harness, "zeke_start_thread", args, {
      ok: false,
      error: "limit_exceeded",
      message: "Too many",
    });
    // Refused, it stays a step like any other.
    expect(refused.at(-1)).toMatchObject({ title: "Tried to start a thread", status: "failed" });
    expect(refused.at(-1)?.startedThread).toBeUndefined();
  });

  it.each(harnesses)(
    "tells which other threads %s read, went through or answered",
    (_name, harness) => {
      const shown = (tool: string, args: Args, data: Args) => {
        const steps = stepsOf(harness, tool, args, { ok: true, data });
        expect(steps[0]).not.toHaveProperty("otherThreads");
        return steps.at(-1)?.otherThreads;
      };
      const own = { id: "own", title: "This one" };
      const site = { id: "site", title: "Website refresh", status: "idle" };
      expect(
        shown("zeke_read_thread", { thread: id }, { thread: site, secret: "said there" }),
      ).toEqual({
        how: "read",
        threads: [{ chatId: "site", title: "Website refresh" }],
      });
      expect(shown("zeke_read_thread", { thread: "own" }, { thread: own })).toBeUndefined();
      expect(
        shown(
          "zeke_list_threads",
          { project: "p" },
          { project: { id: "p", name: "Spring launch" }, threads: [own, site] },
        ),
      ).toEqual({
        how: "looked",
        inside: "Spring launch",
        threads: [{ chatId: "site", title: "Website refresh" }],
      });
      expect(shown("zeke_search_threads", { query: "desks" }, { threads: [] })).toEqual({
        how: "looked",
        threads: [],
      });
      expect(shown("zeke_answer_question", { questionId: "q" }, { askedBy: site })).toMatchObject({
        how: "answered",
      });
      expect(shown("zeke_list_projects", {}, { projects: [] })).toBeUndefined();
    },
  );

  it("tells at the end of what no step told, once", () => {
    const activities = makeZekeToolActivities("own");
    activities.answered("zeke_read_thread", { thread: id }, pricing, 3);
    activities.answered("zeke_read_thread", { thread: "b" }, pricing, 7);
    activities.answered("zeke_current_thread", {}, { ok: true, data: {} }, 9);
    activities.answered(
      "zeke_read_thread",
      { thread: "c" },
      {
        ok: false,
        error: "not_found",
        message: "No thread",
      },
      9,
    );
    activities.describe(readStep("a", "running"), readCall(id));
    activities.describe(readStep("a", "completed"));
    expect(activities.unreported()).toMatchObject([
      {
        title: "Read Pricing ideas",
        status: "completed",
        contentOffset: 7,
        otherThreads: { how: "read" },
      },
    ]);
    expect(activities.unreported()).toEqual([]);
  });

  it("has plain words for how Claude Code loads the tools", () => {
    const query = { query: "select:mcp__studio_documents__zeke_start_thread" };
    expect(describeClaudeToolActivity("ToolSearch", query, null)).toEqual({
      title: "Looked up its tools",
      detail: null,
    });
  });

  it("takes no refusal of a sub-agent's like call from before for a step's own answer", () => {
    const activities = makeZekeToolActivities("own");
    const call = { name: "zeke_start_thread", input: { title: "Landing page" } };
    // The sub-agent's, which no step is ever told of.
    const refusal = { ok: false, error: "limit_exceeded", message: "Too many" } as const;
    activities.answered("zeke_start_thread", call.input, refusal, 0);
    activities.describe(startStep("running"), call);
    const data = { threadId: "new", title: "Landing page" };
    activities.answered("zeke_start_thread", call.input, { ok: true, data }, 0);
    expect(activities.describe(startStep("completed"), call)).toMatchObject({
      status: "completed",
      title: "Started “Landing page”",
      detail: null,
      startedThread: { chatId: "new", title: "Landing page" },
    });
  });

  it.each([
    ["Pricing", "Secret"],
    ["Secret", "Pricing"],
    ["Pricing", "Launch"],
  ])("claims nothing for a step told of late that %s or %s may have answered", (...titles) => {
    const activities = makeZekeToolActivities("own");
    for (const title of titles) answerRead(activities, title);
    const told = activities.describe(...late("a", "completed"));
    expect(told).toMatchObject({ title: "Read a thread", detail: null, status: "completed" });
    expect(told).not.toHaveProperty("otherThreads");
    // An answer to a later call is no more its own, however often it is told of.
    answerRead(activities, "Later");
    expect(activities.describe(...late("a", "completed"))).toEqual(told);
    // Nor is one that was left over taken for a later call's.
    expect(activities.describe(...late("b", "completed")).title).toBe("Read a thread");
    // None of the threads is lost for it.
    expect(activities.unreported().map(({ title }) => title)).toEqual(
      [...titles, "Later"].filter((title) => title !== "Secret").map((title) => `Read ${title}`),
    );
  });

  it("clears up such a step once its arguments or its failure are told", () => {
    const activities = makeZekeToolActivities("own");
    for (const title of ["Pricing", "Secret", "Launch"]) answerRead(activities, title);
    for (const step of ["a", "b"]) activities.describe(...late(step, "completed"));
    expect(activities.describe(...late("a", "completed", { thread: "Launch" }))).toMatchObject({
      title: "Read Launch",
      otherThreads: { threads: [{ chatId: "Launch" }] },
    });
    expect(activities.describe(...late("b", "failed"))).toMatchObject({
      status: "failed",
      detail: "Too many",
    });
    // Only one is left that can be this one's.
    expect(activities.describe(...late("c", "completed")).title).toBe("Read Pricing");
  });

  it("doesn't say that a thread was started where that isn't clear", () => {
    const activities = makeZekeToolActivities("own");
    activities.answered("zeke_start_thread", { title: "Pricing" }, tooMany, 0);
    const data = { threadId: "landing", title: "Landing" };
    activities.answered("zeke_start_thread", { title: "Landing" }, { ok: true, data }, 0);
    const told = activities.describe(startStep("completed"));
    expect(told).toMatchObject({ title: "Tried to start a thread", detail: null });
    expect(told).not.toHaveProperty("startedThread");
  });

  it("says a refused call failed, also when the harness calls it done", () => {
    const activities = makeZekeToolActivities("own");
    const step = (stepId: string, status: "running" | "completed") =>
      activities.describe(
        { ...readStep(stepId, status), title: "zeke_start_thread" },
        { name: "zeke_start_thread", input: args },
      );
    const args = { title: "Landing page", brief: "Build it." };
    step("a", "running");
    activities.answered(
      "zeke_start_thread",
      args,
      { ok: false, error: "not_found", message: "No such model" },
      0,
    );
    expect(step("a", "completed")).toMatchObject({
      title: "Tried to start a thread",
      status: "failed",
      detail: "No such model",
    });
    // Arguments that are no JSON are refused too, and must not get in the way.
    const refused = { ok: false, error: "invalid_payload", message: "No" } as const;
    activities.answered("zeke_current_thread", { size: 1n }, refused, 0);
    // The same call once more, which works, is told as what it did.
    step("b", "running");
    activities.answered(
      "zeke_start_thread",
      args,
      { ok: true, data: { threadId: id, title: "Landing page" } },
      0,
    );
    expect(step("b", "completed")).toMatchObject({
      title: "Started “Landing page”",
      status: "completed",
      startedThread: { chatId: id },
    });
  });

  it("forgets no thread however many calls no step told", () => {
    const activities = makeZekeToolActivities("own");
    for (let call = 0; call < 200; call += 1) {
      const thread = { id: `t${call % 100}`, title: `Thread ${call % 100}` };
      activities.answered("zeke_read_thread", { call }, { ok: true, data: { thread } }, call);
    }
    const told = activities.unreported();
    const threads = told.flatMap(({ otherThreads }) => otherThreads?.threads ?? []);
    expect(new Set(threads.map(({ chatId }) => chatId)).size).toBe(100);
    expect(told.length).toBeLessThan(40);
    expect(told[0]).toMatchObject({ title: "Read 100 threads", contentOffset: 167 });
    expect(new Set(told.map(({ id: step }) => step)).size).toBe(told.length);
  });

  it("says what is searched for from the start, where the harness shows it", () => {
    const answer: ZekeToolResponse = { ok: true, data: { threads: [] } };
    for (const harness of [claude, openCode, pi]) {
      const [started] = stepsOf(harness, "zeke_search_threads", { query: "walnut" }, answer);
      expect(started).toMatchObject({ title: "Searched threads for “walnut”", status: "running" });
    }
  });

  it("names the right thread when several are read at once", () => {
    const activities = makeZekeToolActivities("own");
    activities.describe(readStep("a", "running"), readCall("one"));
    activities.describe(readStep("b", "running"), readCall("two"));
    for (const [thread, title] of [
      ["two", "Second"],
      ["one", "First"],
    ] as const) {
      const data = { thread: { id: thread, title } };
      activities.answered("zeke_read_thread", { thread }, { ok: true, data }, 0);
    }
    expect(activities.describe(readStep("a", "completed")).title).toBe("Read First");
    expect(activities.describe(readStep("b", "completed")).title).toBe("Read Second");
    expect(activities.describe(readStep("b", "completed")).title).toBe("Read Second");
  });

  it("keeps two reads with no arguments shown in the order they began", () => {
    const activities = makeZekeToolActivities("own");
    const call = { name: "zeke_read_thread", input: undefined };
    for (const step of ["a", "b"]) activities.describe(readStep(step, "running"), call);
    for (const title of ["Pricing", "Launch"]) answerRead(activities, title);
    expect(activities.describe(...late("a", "completed")).title).toBe("Read Pricing");
    expect(activities.describe(...late("b", "completed")).title).toBe("Read Launch");
  });

  it("never puts our words on any other step", () => {
    const { describe: titled } = makeZekeToolActivities("own");
    for (const [title, input] of [
      ["mcp__other__zeke_read_thread", { thread: id }],
      ["mcp(other/zeke_read_thread)", {}],
      ["MCP Tool zeke_read_thread", { ServerName: "other", ToolName: "zeke_read_thread" }],
      ["echo zeke_read_thread", { command: "echo zeke_read_thread" }],
      ["zeke_made_up", {}],
      ["mcp__studio_documents__studio_document_read", {}],
    ] as const) {
      const item: StudioActivityItem = {
        id: title,
        kind: "command",
        title,
        detail: "kept",
        status: "completed",
        startedAt: "2026-01-01T00:00:00.000Z",
        finishedAt: null,
      };
      expect(titled(item, { name: title, input })).toBe(item);
      expect(codexToolCallOf({ type: "mcpToolCall", server: "other", tool: title })).toBe(
        undefined,
      );
    }
  });

  it("gets the name Zeke answered with on its way through the runner", async () => {
    const { outbound, sendMain, runtime } = makeDirectRuntimeHarness({
      adapters: [
        {
          ...makeFakeAdapter({ provider: "claude-code" }),
          startRun: async (input) => {
            input.emitter.emitStarted();
            const args = { thread: id };
            const step = claude(input.emitter, "zeke_read_thread", args);
            step.start();
            const done = input.zekeTools!.execute("zeke_read_thread", args).then(() => {
              step.end();
              input.emitter.emitTerminal({ status: "completed" });
            });
            return { cancel: async () => {}, done };
          },
        },
      ],
      onOutbound: ({ payload }, send) => {
        if (payload["_tag"] === "zeke_tool_request") {
          const { requestId, runId } = payload;
          send({ _tag: "zeke_tool_response", requestId, runId, response: pricing }, 3);
        }
      },
    });
    try {
      const limits = {
        maxInFlightBytesPerRun: 65_536,
        maxInFlightBytesGlobal: 131_072,
        controlReserveBytes: 4_096,
      };
      sendMain({ _tag: "Initialize", limits }, 1);
      sendMain(makeStartRunCommand("run", "chat", makeTempDir()), 2);
      await waitFor(() => outbound.some(({ payload }) => payload["_tag"] === "RunTerminal"));
      const titles = outbound.flatMap(({ payload }) =>
        payload["_tag"] === "ActivityEvent" ? [payload.item.title] : [],
      );
      expect(titles).toEqual(["Read a thread", "Read Pricing ideas"]);
    } finally {
      await runtime.stop();
    }
  });
});
