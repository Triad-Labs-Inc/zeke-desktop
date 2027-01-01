import { Schema } from "effect";
import {
  connectionAccessRules,
  connectionLimits,
  connectionStatuses,
  connectionToolGroups,
  connectionToolStates,
} from "./connectionRules.ts";
import {
  StudioApprovalId,
  StudioChatId,
  StudioIsoTimestamp,
  StudioNonEmptyId,
  StudioProvider,
  StudioRunId,
} from "./DesktopStudio.ts";

/**
 * Contracts for Connections, between main, the runner and the window. The rules
 * are in `connectionRules.ts`. Nothing here ever holds a sign-in, a token or the
 * value of an environment variable: those stay in main.
 */

const Text = (maxLength: number) =>
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(maxLength));

export const ConnectionId = StudioNonEmptyId;
export type ConnectionId = typeof ConnectionId.Type;

export const ConnectionAccessRuleSchema = Schema.Literals(connectionAccessRules);
export const ConnectionToolGroupSchema = Schema.Literals(connectionToolGroups);
export const ConnectionToolStateSchema = Schema.Literals(connectionToolStates);
export const ConnectionStatusSchema = Schema.Literals(connectionStatuses);

const Fingerprint = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));

/** The app's own name for a tool. A rule saved under `__proto__` would silently be lost. */
const ToolName = Text(connectionLimits.maxToolNameLength).check(
  Schema.makeFilter((name) => name !== "__proto__", { title: "ToolName" }),
);

/** `https`, or `http` on this computer only, and never with a sign-in inside the address. */
const isServerAddress = (value: string): boolean => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  const isThisComputer = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  return (
    (url.protocol === "https:" || (url.protocol === "http:" && isThisComputer)) &&
    url.username === "" &&
    url.password === "" &&
    url.hash === ""
  );
};

/** A server at a web address, signed in to in the browser. */
export const RemoteConnectionServer = Schema.TaggedStruct("remote", {
  url: Text(2_048).check(Schema.makeFilter(isServerAddress, { title: "ServerAddress" })),
});

/** The name of an environment variable. Its value is read at each start and never saved. */
export const EnvironmentName = Schema.String.check(
  Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/),
  Schema.isMaxLength(128),
);

/** A program on this computer, started without a shell. */
export const LocalConnectionServer = Schema.TaggedStruct("local", {
  command: Text(4_096),
  args: Schema.Array(Schema.String.check(Schema.isMaxLength(4_096))).check(Schema.isMaxLength(100)),
  folder: Text(4_096),
  environmentNames: Schema.Array(EnvironmentName).check(Schema.isMaxLength(50)),
});
export type LocalConnectionServer = typeof LocalConnectionServer.Type;

export const ConnectionServer = Schema.Union([RemoteConnectionServer, LocalConnectionServer]);
export type ConnectionServer = typeof ConnectionServer.Type;

export const ConnectionRulesSchema = Schema.Struct({
  groups: Schema.Struct({
    read: ConnectionAccessRuleSchema,
    write: ConnectionAccessRuleSchema,
    delete: ConnectionAccessRuleSchema,
  }),
  tools: Schema.Record(Schema.String, ConnectionAccessRuleSchema),
  byGroup: Schema.optionalKey(
    Schema.Struct({
      read: Schema.optionalKey(Schema.Record(Schema.String, ConnectionAccessRuleSchema)),
      write: Schema.optionalKey(Schema.Record(Schema.String, ConnectionAccessRuleSchema)),
      delete: Schema.optionalKey(Schema.Record(Schema.String, ConnectionAccessRuleSchema)),
    }),
  ),
});

/** One tool of a connection as Settings shows it. */
export const ConnectionToolView = Schema.Struct({
  name: ToolName,
  title: Text(200),
  description: Schema.String.check(Schema.isMaxLength(connectionLimits.maxToolDescriptionLength)),
  group: ConnectionToolGroupSchema,
  state: ConnectionToolStateSchema,
  /** What was looked at, so a choice counts only for the tool that was on the screen. */
  fingerprint: Fingerprint,
  /** No agent can be given it: model providers refuse a tool described this way. */
  isUnusable: Schema.optionalKey(Schema.Literal(true)),
});
export type ConnectionToolView = typeof ConnectionToolView.Type;

/** One connection as the window sees it. */
export const ConnectionView = Schema.Struct({
  connectionId: ConnectionId,
  /** The entry in Zeke's directory, or `null` for an app or local tool that isn't listed. */
  appId: Schema.NullOr(StudioNonEmptyId),
  name: Text(100),
  server: ConnectionServer,
  status: ConnectionStatusSchema,
  /** Who the app says is signed in, when it says so. */
  accountLabel: Schema.NullOr(Text(320)),
  connectedAt: StudioIsoTimestamp,
  lastUsedAt: Schema.NullOr(StudioIsoTimestamp),
  workspaceIds: Schema.Array(StudioNonEmptyId),
  /** In the open workspace; `null` for all its projects and threads without one. */
  projectIds: Schema.NullOr(Schema.Array(StudioNonEmptyId)),
  isOnInNewThreads: Schema.Boolean,
  stillAsksInFullAccess: Schema.Boolean,
  rules: ConnectionRulesSchema,
  tools: Schema.Array(ConnectionToolView),
  /**
   * Reviewed tool variants from other projects of a local server whose group isn't already shown in
   * `tools` (or hasn't loaded after restart), so summaries and Full access consent stay accurate.
   */
  otherReviewedTools: Schema.optionalKey(
    Schema.Array(Schema.Struct({ name: ToolName, group: ConnectionToolGroupSchema })),
  ),
  /** The sign-in is kept in memory only, because this computer has no safe place for it. */
  endsWithApp: Schema.Boolean,
});
export type ConnectionView = typeof ConnectionView.Type;

/** A tool as an agent sees it. Gemini takes no name that starts with a digit or a hyphen. */
export const GatewayTool = Schema.Struct({
  name: Schema.String.check(Schema.isPattern(/^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/)),
  description: Schema.String.check(Schema.isMaxLength(connectionLimits.maxToolDescriptionLength)),
  inputSchema: Schema.Record(Schema.String, Schema.Unknown),
});
export type GatewayTool = typeof GatewayTool.Type;

export const connectionFailureCodes = [
  "not_found",
  "not_allowed",
  "declined",
  "expired",
  "signed_out",
  "unavailable",
  "invalid_payload",
  "limit_exceeded",
  /** It may or may not have happened; nobody can say. */
  "outcome_unknown",
] as const;
export type ConnectionFailureCode = (typeof connectionFailureCodes)[number];

/**
 * What the app answered, passed on as it is, or why Zeke did not get that far. The runner drops
 * an answer that fails to decode and the agent waits on, so a long message is let through.
 */
export const ConnectionToolResponse = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    /** MCP content blocks. The app's own error is an answer too, and says so in `isError`. */
    content: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
    structuredContent: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    isError: Schema.Boolean,
  }),
  Schema.Struct({
    ok: Schema.Literal(false),
    error: Schema.Literals(connectionFailureCodes),
    message: Schema.String,
  }),
]);
export type ConnectionToolResponse = typeof ConnectionToolResponse.Type;

/** The tools a run may see now. `notice` says why there are none, for the thread to show. */
export const ConnectionCatalog = Schema.Struct({
  tools: Schema.Array(GatewayTool).check(Schema.isMaxLength(connectionLimits.maxToolsPerThread)),
  notice: Schema.NullOr(Schema.String),
});
export type ConnectionCatalog = typeof ConnectionCatalog.Type;

export const connectionActivityOutcomes = [
  "allowed",
  "approved",
  "declined",
  "expired",
  "blocked",
  "failed",
  "unknown",
] as const;
export type ConnectionActivityOutcome = (typeof connectionActivityOutcomes)[number];

/** One line of the 30-day activity, kept on this computer, with secrets already taken out. */
export const ConnectionActivityEntry = Schema.Struct({
  activityId: StudioNonEmptyId,
  connectionId: ConnectionId,
  appName: Text(100),
  toolName: Text(connectionLimits.maxToolNameLength),
  title: Text(500),
  group: ConnectionToolGroupSchema,
  outcome: Schema.Literals(connectionActivityOutcomes),
  details: Schema.Array(Schema.Struct({ label: Text(200), value: Schema.String })),
  link: Schema.NullOr(Text(2_048)),
  provider: StudioProvider,
  chatId: Schema.NullOr(StudioChatId),
  runId: StudioRunId,
  approvalId: Schema.NullOr(StudioApprovalId),
  startedAt: StudioIsoTimestamp,
  finishedAt: Schema.NullOr(StudioIsoTimestamp),
});
export type ConnectionActivityEntry = typeof ConnectionActivityEntry.Type;

// --- Runner -> Main ---

/** Asks which tools this run may see. Main goes by its own record of the run. */
export const ConnectionCatalogRequestEvent = Schema.TaggedStruct("connection_catalog_request", {
  requestId: StudioNonEmptyId,
  runId: StudioRunId,
});

export const ConnectionToolRequestEvent = Schema.TaggedStruct("connection_tool_request", {
  requestId: StudioNonEmptyId,
  runId: StudioRunId,
  /** Both as the agent wrote them. Main checks: a frame that fails to decode is never answered. */
  tool: Schema.String,
  arguments: Schema.Unknown,
});

/** The agent stopped waiting, so a question that is still open ends and nothing is sent. */
export const ConnectionToolCancelledEvent = Schema.TaggedStruct("connection_tool_cancelled", {
  requestId: StudioNonEmptyId,
  runId: StudioRunId,
});

// --- Main -> Runner ---

export const ConnectionCatalogResponseCommand = Schema.TaggedStruct("connection_catalog_response", {
  requestId: StudioNonEmptyId,
  runId: StudioRunId,
  catalog: ConnectionCatalog,
});

export const ConnectionToolResponseCommand = Schema.TaggedStruct("connection_tool_response", {
  requestId: StudioNonEmptyId,
  runId: StudioRunId,
  response: ConnectionToolResponse,
});

/** The tools of a run at work changed, so the gateway asks again. Refusing never waits for this. */
export const ConnectionCatalogChangedCommand = Schema.TaggedStruct("connection_catalog_changed", {
  runId: StudioRunId,
});
