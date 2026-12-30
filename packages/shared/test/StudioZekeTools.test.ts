import { assert, describe, it } from "@effect/vitest";
import { Exit, Schema } from "effect";
import {
  defineZekeTool,
  MainToRunnerEnvelope,
  RunnerToMainEnvelope,
  studioDocumentToolSchemas,
  zekeCurrentThreadTool,
  zekeEditSpaceSheetsTool,
  zekeEditSpaceSlidesTool,
  zekeMaxToolMessageLength,
  zekeMaxToolNameLength,
  zekeReadSpaceSheetsTool,
  zekeReadSpaceSlidesTool,
  zekeToolArgumentOptions,
  zekeToolDefinitions,
  zekeTools,
} from "../src/index.ts";

const throughJson = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
const isRunnerFrame = Schema.is(RunnerToMainEnvelope);
const isMainFrame = Schema.is(MainToRunnerEnvelope);

const envelope = (payload: Readonly<Record<string, unknown>>) => ({
  protocolVersion: 1,
  epoch: 3,
  seq: 7,
  payload,
});

const request = {
  _tag: "zeke_tool_request",
  requestId: "request-1",
  runId: "run-1",
  tool: "zeke_current_thread",
  arguments: { nested: { list: [1, "two", null] } },
  deadlineAt: 1_000,
};

const response = (answer: unknown) =>
  envelope({
    _tag: "zeke_tool_response",
    requestId: "request-1",
    runId: "run-1",
    response: answer,
  });

describe("the zeke_tool_request and zeke_tool_response frames", () => {
  it("come through the wire as they went in", () => {
    const sent = envelope(request);
    assert.deepStrictEqual<unknown>(
      Schema.decodeUnknownSync(RunnerToMainEnvelope)(throughJson(sent)),
      sent,
    );
    for (const answer of [
      { ok: true, data: { threadId: "chat-1", project: null } },
      { ok: false, error: "not_found", message: "No such thread." },
    ]) {
      const frame = response(answer);
      assert.deepStrictEqual<unknown>(
        Schema.decodeUnknownSync(MainToRunnerEnvelope)(throughJson(frame)),
        frame,
      );
    }
  });

  it("are bounded, and never carry anything but an object of arguments", () => {
    const longest = "z".repeat(zekeMaxToolNameLength);
    assert.isTrue(isRunnerFrame(envelope({ ...request, tool: longest })));
    assert.isFalse(isRunnerFrame(envelope({ ...request, tool: `${longest}z` })));
    assert.isFalse(isRunnerFrame(envelope({ ...request, tool: "" })));
    assert.isFalse(isRunnerFrame(envelope({ ...request, arguments: "all of them" })));

    const refusal = { ok: false, error: "not_found", message: "" };
    const message = "m".repeat(zekeMaxToolMessageLength);
    assert.isTrue(isMainFrame(response({ ...refusal, message })));
    assert.isFalse(isMainFrame(response({ ...refusal, message: `${message}m` })));
    assert.isFalse(isMainFrame(response({ ...refusal, error: "made_up" })));
  });
});

const define = (args: Schema.Codec<unknown, unknown>) => () =>
  defineZekeTool({ name: "zeke_sample", description: "A sample.", args });

describe("the Zeke tools", () => {
  it("have names of their own, that no document tool uses", () => {
    const names = zekeTools.map(({ name }) => name);
    assert.strictEqual(new Set(names).size, names.length);
    const documentNames = studioDocumentToolSchemas.map(({ name }) => name);
    for (const name of names) {
      assert.match(name, /^zeke_[a-z_]+$/);
      assert.isAtMost(name.length, zekeMaxToolNameLength);
      assert.notInclude(documentNames, name);
    }
    for (const tool of zekeToolDefinitions) {
      assert.deepStrictEqual(Object.keys(tool), ["name", "description", "inputSchema"]);
    }
  });

  it("are all offered to agents", () => {
    assert.deepStrictEqual(
      zekeToolDefinitions.map(({ name }) => name),
      zekeTools.map(({ name }) => name),
    );
  });

  /** Offered once Studio answers them. */
  const notOffered = [
    zekeReadSpaceSlidesTool,
    zekeEditSpaceSlidesTool,
    zekeReadSpaceSheetsTool,
    zekeEditSpaceSheetsTool,
  ];

  it("are not offered before the app can do what they say", () => {
    const names = new Set<string>(zekeTools.map(({ name }) => name));
    assert.deepStrictEqual(
      notOffered.filter(({ name }) => names.has(name)),
      [],
    );
  });

  it("say what they do in no more words than every harness takes", () => {
    for (const { name, description, inputSchema } of [...zekeTools, ...notOffered]) {
      assert.isAtMost(description.length, 1_024, name);
      // Each run pays for these; the long guide has a tool of its own.
      assert.isAtMost(JSON.stringify(inputSchema).length, 2_500, name);
    }
  });

  it("show agents the schema main decodes with, down to each bound", () => {
    const Item = Schema.Struct({ label: Schema.String.check(Schema.isMaxLength(5)) });
    const { args, inputSchema } = defineZekeTool({
      name: "zeke_sample",
      description: "A sample.",
      args: Schema.Struct({
        id: Schema.String.check(Schema.isMinLength(1)).annotate({ description: "Which one." }),
        limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 9 }))),
        kind: Schema.Literals(["a", "b"]),
        items: Schema.Array(Item).check(Schema.isMaxLength(3)),
      }),
    });
    assert.deepStrictEqual<unknown>(inputSchema, {
      type: "object",
      required: ["id", "kind", "items"],
      additionalProperties: false,
      properties: {
        id: { type: "string", minLength: 1, description: "Which one." },
        limit: { type: "integer", minimum: 1, maximum: 9 },
        kind: { type: "string", enum: ["a", "b"] },
        items: {
          type: "array",
          maxItems: 3,
          items: {
            type: "object",
            required: ["label"],
            additionalProperties: false,
            properties: { label: { type: "string", maxLength: 5 } },
          },
        },
      },
    });
    const takes = (value: unknown) =>
      Exit.isSuccess(Schema.decodeUnknownExit(args, zekeToolArgumentOptions)(value));
    const call = { id: "x", kind: "a", items: [{ label: "one" }] };
    assert.isTrue(takes(call));
    assert.isFalse(takes({ ...call, limit: 10 }));
    assert.isFalse(takes({ ...call, more: true }));
    assert.isFalse(takes({ ...call, items: [{ label: "one", more: true }] }));
  });

  it("show a closed, empty object for a tool that takes nothing", () => {
    assert.deepStrictEqual<unknown>(zekeCurrentThreadTool.inputSchema, {
      type: "object",
      required: [],
      additionalProperties: false,
      properties: {},
    });
  });

  it("must take one plain object", () => {
    assert.throws(define(Schema.String), /zeke_sample/);
    assert.throws(define(Schema.Struct({})), /zeke_sample/);
  });
});
