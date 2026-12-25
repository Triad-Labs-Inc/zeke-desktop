import { Schema } from "effect";

/**
 * Zeke tools: calls any Studio agent can make that Zeke's main process answers
 * (`zeke_tool_request` / `zeke_tool_response`). Document tools are separate and
 * keep their own contract (`studioDocumentToolSchemas`).
 *
 * To add a tool, put its definition here, append it to `zekeTools`, and give
 * it a handler in the desktop's `studioZekeTools.ts`, which does not compile
 * until every tool listed here has one.
 */

export interface ZekeToolDefinition {
  readonly name: string;
  readonly description: string;
  /** What the agent is shown, as JSON Schema. */
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

/** A definition with the Effect Schema its `inputSchema` is made from, which main decodes with. */
export interface ZekeTool<Name extends string, Args> extends ZekeToolDefinition {
  readonly name: Name;
  readonly args: Schema.Codec<Args, unknown>;
}

/** Main refuses arguments a tool does not name, and the schema an agent sees says so. */
export const zekeToolArgumentOptions = { onExcessProperty: "error" } as const;

export const defineZekeTool = <const Name extends `zeke_${string}`, Args>(tool: {
  readonly name: Name;
  readonly description: string;
  /** Describe a field to agents with `.annotate({ description })`. */
  readonly args: Schema.Codec<Args, unknown>;
}): ZekeTool<Name, Args> => {
  const { schema, definitions } = Schema.toJsonSchemaDocument(tool.args, zekeToolArgumentOptions);
  if (schema.type !== "object" || Object.keys(definitions).length > 0) {
    throw new Error(`${tool.name} must take one plain object, with no shared definitions.`);
  }
  // Some agents refuse a tool whose schema leaves these out.
  return { ...tool, inputSchema: { properties: {}, required: [], ...schema } };
};

/** For a tool that takes nothing. `Schema.Struct({})` would let anything through. */
const noArguments = Schema.Record(Schema.String, Schema.Never);

export const zekeCurrentThreadTool = defineZekeTool({
  name: "zeke_current_thread",
  description:
    "Return the Zeke thread you are working in: its ID, title, project, permission mode and model.",
  args: noArguments,
});

/** Every Zeke tool, in the order agents see them. */
export const zekeTools = [zekeCurrentThreadTool] as const;

export type ZekeToolName = (typeof zekeTools)[number]["name"];

/** The part of each tool that crosses to an agent. */
export const zekeToolDefinitions: ReadonlyArray<ZekeToolDefinition> = zekeTools.map(
  ({ name, description, inputSchema }) => ({ name, description, inputSchema }),
);

export const zekeMaxToolNameLength = 128;
/** A call's arguments, as JSON. The runner refuses more, and main checks again. */
export const zekeMaxToolArgumentsBytes = 256 * 1024;
/** An answer's `data`, as JSON. Main refuses to send more. */
export const zekeMaxToolResultBytes = 1024 * 1024;
export const zekeMaxToolMessageLength = 2_000;
/** How long an agent waits for an answer before it is told the outcome is unknown. */
export const zekeToolTimeoutMillis = 30_000;

export const ZekeToolFailureCode = Schema.Literals([
  "invalid_payload",
  "not_found",
  "limit_exceeded",
  /** Nothing was done; trying again is safe. */
  "storage_error",
  /** It may have been done: the agent must check before it tries again. */
  "outcome_unknown",
]);
export type ZekeToolFailureCode = typeof ZekeToolFailureCode.Type;

export const ZekeToolFailure = Schema.Struct({
  ok: Schema.Literal(false),
  error: ZekeToolFailureCode,
  message: Schema.String.check(Schema.isMaxLength(zekeMaxToolMessageLength)),
});
export type ZekeToolFailure = typeof ZekeToolFailure.Type;

export const ZekeToolResponse = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), data: Schema.Unknown }),
  ZekeToolFailure,
]);
export type ZekeToolResponse = typeof ZekeToolResponse.Type;
