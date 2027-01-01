import { Schema } from "effect";
import {
  RunTarget,
  StudioActivityItem,
  StudioApprovalDecision,
  StudioApprovalId,
  StudioApprovalKind,
  StudioAttachmentRef,
  StudioChatId,
  StudioIsoTimestamp,
  StudioNonEmptyId,
  StudioNonNegativeInt,
  StudioPermissionMode,
  StudioPlan,
  StudioProvider,
  StudioProviderHealthStatus,
  StudioProviderSessionId,
  StudioReasoningEffort,
  StudioRunId,
  StudioTerminalRunStatus,
  StudioTitle,
} from "./DesktopStudio.ts";
import {
  ConnectionCatalogChangedCommand,
  ConnectionCatalogRequestEvent,
  ConnectionCatalogResponseCommand,
  ConnectionToolCancelledEvent,
  ConnectionToolRequestEvent,
  ConnectionToolResponseCommand,
  EnvironmentName,
  LocalConnectionServer,
} from "./StudioConnections.ts";
import { localServerLimits } from "./localServerRules.ts";
import { StudioDocumentOpResponseSchema } from "./StudioDocuments.ts";
import { runnerModelOptionLimits } from "./studioState.ts";
import { zekeMaxToolNameLength, ZekeToolResponse } from "./StudioZekeTools.ts";

/**
 * Bidirectional `UtilityProcess.postMessage` <-> `process.parentPort` wire
 * protocol between Electron's Main process (`RunnerSupervisor`) and the
 * supervised `runner.js` utility process.
 *
 * Every message carries a `protocolVersion`, a monotonically increasing `epoch`
 * fenced by Main on each Runner boot, and a `seq` used for cumulative
 * durability acknowledgements (`Ack`) after SQLite commit.
 */

export const studioRunnerProtocolVersion = 1 as const;

const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
/** Safe POSIX process-group target (`>= 2` so `-1` can never signal the user session). */
const SafePgid = Schema.Int.check(Schema.isGreaterThanOrEqualTo(2));

export const RunnerLimits = Schema.Struct({
  maxInFlightBytesPerRun: PositiveInt,
  maxInFlightBytesGlobal: PositiveInt,
  controlReserveBytes: PositiveInt,
});
export type RunnerLimits = typeof RunnerLimits.Type;

export const defaultRunnerLimits: RunnerLimits = {
  maxInFlightBytesPerRun: 1024 * 1024,
  maxInFlightBytesGlobal: 8 * 1024 * 1024,
  controlReserveBytes: 256 * 1024,
};

const RunnerModelOptionText = (maxLength: number) =>
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(maxLength));

export const RunnerModelOptionValue = Schema.Struct({
  id: RunnerModelOptionText(runnerModelOptionLimits.maxIdLength),
  label: RunnerModelOptionText(runnerModelOptionLimits.maxLabelLength),
});
export type RunnerModelOptionValue = typeof RunnerModelOptionValue.Type;

/**
 * One harness-declared per-model setting (such as reasoning effort), so a new
 * harness can describe its own knobs without a schema change. Bounded so a
 * misbehaving runner cannot flood Main or the renderer.
 */
export const RunnerModelOptionDescriptor = Schema.Struct({
  id: RunnerModelOptionText(runnerModelOptionLimits.maxIdLength),
  label: RunnerModelOptionText(runnerModelOptionLimits.maxLabelLength),
  values: Schema.Array(RunnerModelOptionValue).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(runnerModelOptionLimits.maxValuesPerOption),
  ),
  default: Schema.NullOr(RunnerModelOptionText(runnerModelOptionLimits.maxIdLength)),
});
export type RunnerModelOptionDescriptor = typeof RunnerModelOptionDescriptor.Type;

export const RunnerModelInfo = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  label: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  description: Schema.NullOr(Schema.String.check(Schema.isMaxLength(300))),
  isDefault: Schema.optionalKey(Schema.Boolean),
  overflow: Schema.optionalKey(Schema.Boolean),
  supportsEffort: Schema.optionalKey(Schema.Boolean),
  supportedEfforts: Schema.optionalKey(Schema.Array(StudioReasoningEffort)),
  /** Optional so older runners, disk caches, and SQLite rows still decode. */
  options: Schema.optionalKey(
    Schema.Array(RunnerModelOptionDescriptor).check(
      Schema.isMaxLength(runnerModelOptionLimits.maxOptionsPerModel),
    ),
  ),
});
export type RunnerModelInfo = typeof RunnerModelInfo.Type;

export const RunnerProviderCapability = Schema.Struct({
  provider: StudioProvider,
  /**
   * Harness family that drives this provider (`claude-code`, `codex`, ...).
   * Optional so `schemaVersion: 1` caches and older runners still decode;
   * readers default it to `provider`.
   */
  driverKind: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  ),
  /** Instance runs bind to; readers default it to `defaultProviderInstanceId(provider)`. */
  providerInstanceId: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  ),
  status: StudioProviderHealthStatus,
  binaryPath: Schema.NullOr(Schema.String),
  version: Schema.NullOr(Schema.String),
  minimumVersion: Schema.NullOr(Schema.String),
  configDir: Schema.NullOr(Schema.String),
  /**
   * Private, one-way hashed CLI account fingerprint (never raw email/token/org)
   * used strictly by Main to detect same-profile account switches; stripped before
   * projecting capabilities to the renderer.
   */
  accountFingerprint: Schema.optionalKey(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(64))),
  ),
  models: Schema.Array(Schema.String),
  modelInfos: Schema.optionalKey(Schema.Array(RunnerModelInfo)),
  /**
   * Permission modes the harness can enforce. Optional so older runners and
   * disk-seeded capabilities still decode; readers fall back to
   * `studioProviderPermissionModes`.
   */
  supportedPermissionModes: Schema.optionalKey(
    Schema.Array(StudioPermissionMode).check(Schema.isMaxLength(8)),
  ),
  authCommand: Schema.NullOr(Schema.String),
  installCommand: Schema.NullOr(Schema.String),
  detail: Schema.NullOr(Schema.String),
});
export type RunnerProviderCapability = typeof RunnerProviderCapability.Type;

// --- Main -> Runner payloads ---

export const InitializeCommand = Schema.TaggedStruct("Initialize", {
  limits: RunnerLimits,
});

export const AckCommand = Schema.TaggedStruct("Ack", {
  ackedSeq: StudioNonNegativeInt,
});

export const ChildRegisteredAckCommand = Schema.TaggedStruct("ChildRegisteredAck", {
  runId: StudioRunId,
  pgid: SafePgid,
});

export const StartRunCommand = Schema.TaggedStruct("StartRun", {
  runId: StudioRunId,
  chatId: StudioChatId,
  prompt: Schema.String,
  fallbackPrompt: Schema.NullOr(Schema.String),
  workDir: Schema.String.check(Schema.isMinLength(1)),
  /**
   * Folders outside `workDir` the run may also write: a linked worktree's
   * verified Git common dir, so `git add` and `git commit` work there, and in
   * Full access the project's other codebases.
   */
  extraWritableRoots: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMinLength(1)))),
  /** Folders the run may read but never write, such as a worktree thread's main checkout. */
  readOnlyRoots: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMinLength(1)))),
  /** Zeke's own app data, which the run may neither read nor write; its own folders in it stay open. */
  privateRoots: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMinLength(1)))),
  /** The run may change nothing at all: the runner denies whatever would need an approval. */
  readOnly: Schema.optionalKey(Schema.Boolean),
  /** The harness loads nothing set up for it that it would use without asking. */
  withoutOwnSetup: Schema.optionalKey(Schema.Boolean),
  inputsDir: Schema.NullOr(Schema.String),
  attachments: Schema.Array(StudioAttachmentRef),
  target: RunTarget,
  providerSessionId: Schema.NullOr(StudioProviderSessionId),
  nativeSessionRef: Schema.NullOr(Schema.String),
  sessionCredentialGeneration: Schema.optionalKey(Schema.NullOr(StudioNonNegativeInt)),
  expectedAccountFingerprint: Schema.optionalKey(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(64))),
  ),
  resumeGeneration: StudioNonNegativeInt,
});

export const CancelRunCommand = Schema.TaggedStruct("CancelRun", {
  runId: StudioRunId,
  reason: Schema.String,
});

export const DecideApprovalCommand = Schema.TaggedStruct("DecideApproval", {
  runId: StudioRunId,
  approvalId: StudioApprovalId,
  decision: StudioApprovalDecision,
  decisionNote: Schema.NullOr(Schema.String),
});

export const ProbeLivenessCommand = Schema.TaggedStruct("ProbeLiveness", {
  probeId: StudioNonEmptyId,
  runIds: Schema.Array(StudioRunId),
});

export const ProbeCapabilitiesCommand = Schema.TaggedStruct("ProbeCapabilities", {
  probeId: StudioNonEmptyId,
  providers: Schema.optionalKey(Schema.Array(StudioProvider)),
});

/**
 * One tool-free, sessionless turn that titles a chat after its first reply.
 * Runs beside the scheduler, never as a run: it keeps no provider session
 * and writes nothing to the chat's folder.
 */
export const GenerateTitleCommand = Schema.TaggedStruct("GenerateTitle", {
  probeId: StudioNonEmptyId,
  provider: StudioProvider,
  model: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  prompt: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(8_000)),
});

export const ProviderSetupStep = Schema.Literals(["install", "update", "sign_in", "sign_out"]);
export type ProviderSetupStep = typeof ProviderSetupStep.Type;

/** The install a check found a newer version for, so an update touches that one and no other. */
export const CliUpdateOffer = Schema.Struct({
  realBinaryPath: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4_096)),
  fromVersion: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  toVersion: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
});
export type CliUpdateOffer = typeof CliUpdateOffer.Type;

/** One click-started setup step for a provider Studio can install, update, sign in to or sign out of. */
export const RunProviderSetupCommand = Schema.TaggedStruct("RunProviderSetup", {
  probeId: StudioNonEmptyId,
  provider: StudioProvider,
  step: ProviderSetupStep,
  /** What an `update` was offered for; missing for every other step. */
  update: Schema.optionalKey(CliUpdateOffer),
});

/** The one-time code a person pasted for the provider's running `sign_in` step. Never logged. */
export const SubmitSignInCodeCommand = Schema.TaggedStruct("SubmitSignInCode", {
  probeId: StudioNonEmptyId,
  provider: StudioProvider,
  code: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4_096)),
});

export const CancelProviderSetupCommand = Schema.TaggedStruct("CancelProviderSetup", {
  provider: StudioProvider,
});

export const RetireSessionsCommand = Schema.TaggedStruct("RetireSessions", {
  provider: StudioProvider,
  configDir: Schema.NullOr(Schema.String),
  credentialGeneration: StudioNonNegativeInt,
});

export const ShutdownCommand = Schema.TaggedStruct("Shutdown", {
  reason: Schema.String,
  graceMillis: StudioNonNegativeInt,
});

export const DocumentOpResponseCommand = Schema.TaggedStruct("document_op_response", {
  requestId: StudioNonEmptyId,
  runId: StudioRunId,
  response: StudioDocumentOpResponseSchema,
});

export const ZekeToolResponseCommand = Schema.TaggedStruct("zeke_tool_response", {
  requestId: StudioNonEmptyId,
  runId: StudioRunId,
  response: ZekeToolResponse,
});

/** One start of a local MCP server. A later one of the same server has another id. */
const LocalServerId = StudioNonEmptyId;
/** JSON-RPC as text, so the runner passes on what only Main reads. */
const LocalServerText = Schema.String.check(Schema.isMaxLength(localServerLimits.maxMessageBytes));

/** Starts a local MCP server the person trusts, if it still is what they trusted. */
export const LocalServerStartCommand = Schema.TaggedStruct("local_server_start", {
  serverId: LocalServerId,
  server: LocalConnectionServer,
  /** The `PATH` Main looked for the program in, and the one the server gets. */
  searchPath: Schema.String,
  /** What the person said yes to; the runner looks at the files again and compares. */
  fingerprint: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  /** The named variables with their values. Never logged, and never sent back. */
  environment: Schema.Record(
    EnvironmentName,
    Schema.String.check(Schema.isMaxLength(localServerLimits.maxEnvironmentValueLength)),
  ),
});

export const LocalServerSendCommand = Schema.TaggedStruct("local_server_send", {
  serverId: LocalServerId,
  message: LocalServerText,
});

/** Always answered with `local_server_ended`, unless that was sent already. */
export const LocalServerStopCommand = Schema.TaggedStruct("local_server_stop", {
  serverId: LocalServerId,
});

export type LocalServerCommand =
  | typeof LocalServerStartCommand.Type
  | typeof LocalServerSendCommand.Type
  | typeof LocalServerStopCommand.Type;

export const MainToRunnerMessage = Schema.Union([
  InitializeCommand,
  AckCommand,
  ChildRegisteredAckCommand,
  StartRunCommand,
  CancelRunCommand,
  DecideApprovalCommand,
  DocumentOpResponseCommand,
  ZekeToolResponseCommand,
  ConnectionCatalogResponseCommand,
  ConnectionToolResponseCommand,
  ConnectionCatalogChangedCommand,
  LocalServerStartCommand,
  LocalServerSendCommand,
  LocalServerStopCommand,
  ProbeLivenessCommand,
  ProbeCapabilitiesCommand,
  GenerateTitleCommand,
  RunProviderSetupCommand,
  SubmitSignInCodeCommand,
  CancelProviderSetupCommand,
  RetireSessionsCommand,
  ShutdownCommand,
]);
export type MainToRunnerMessage = typeof MainToRunnerMessage.Type;

export const MainToRunnerEnvelope = Schema.Struct({
  protocolVersion: Schema.Literal(studioRunnerProtocolVersion),
  epoch: StudioNonNegativeInt,
  seq: StudioNonNegativeInt,
  payload: MainToRunnerMessage,
});
export type MainToRunnerEnvelope = typeof MainToRunnerEnvelope.Type;

// --- Runner -> Main payloads ---

export const HelloEvent = Schema.TaggedStruct("Hello", {
  runnerPid: PositiveInt,
});

export const ReadyEvent = Schema.TaggedStruct("Ready", {});

export const ChildRegisteredEvent = Schema.TaggedStruct("ChildRegistered", {
  runId: StudioRunId,
  pid: SafePgid,
  pgid: SafePgid,
  binary: Schema.String.check(Schema.isMinLength(1)),
});

export const ChildExitedEvent = Schema.TaggedStruct("ChildExited", {
  runId: StudioRunId,
  pid: SafePgid,
  pgid: SafePgid,
  exitCode: Schema.NullOr(Schema.Int),
  signal: Schema.NullOr(Schema.String),
});

export const RunStartedEvent = Schema.TaggedStruct("RunStarted", {
  runId: StudioRunId,
  startedAt: StudioIsoTimestamp,
});

export const TextDeltaEvent = Schema.TaggedStruct("TextDelta", {
  runId: StudioRunId,
  delta: Schema.String,
  createdAt: StudioIsoTimestamp,
});

export const ActivityEvent = Schema.TaggedStruct("ActivityEvent", {
  runId: StudioRunId,
  item: StudioActivityItem,
});

export const PlanUpdatedEvent = Schema.TaggedStruct("PlanUpdated", {
  runId: StudioRunId,
  plan: StudioPlan,
});

export const ApprovalRequestedEvent = Schema.TaggedStruct("ApprovalRequested", {
  runId: StudioRunId,
  approvalId: StudioApprovalId,
  kind: StudioApprovalKind,
  title: StudioTitle,
  plainSummary: Schema.String,
  technicalDetails: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
  targetPath: Schema.NullOr(Schema.String),
  requestedAt: StudioIsoTimestamp,
});

export const ApprovalSettledEvent = Schema.TaggedStruct("ApprovalSettled", {
  runId: StudioRunId,
  approvalId: StudioApprovalId,
  settledAt: StudioIsoTimestamp,
});

export const ProviderSessionBoundEvent = Schema.TaggedStruct("ProviderSessionBound", {
  runId: StudioRunId,
  providerSessionId: StudioProviderSessionId,
  provider: StudioProvider,
  providerInstanceId: StudioNonEmptyId,
  nativeSessionRef: Schema.String.check(Schema.isMinLength(1)),
  configDir: Schema.NullOr(Schema.String),
  accountFingerprint: Schema.optionalKey(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(64))),
  ),
  credentialGeneration: StudioNonNegativeInt,
  /** The folder the run worked in, so Main resumes the session only there. */
  workDir: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

/**
 * The account a run works on is out of usage, or was sent too many requests,
 * and works again after a while. Never set for an overload, a sign-in that
 * ended, or missing credit: waiting does not help with those.
 */
export const RunProviderLimit = Schema.Struct({
  /** When the provider said it works again; `null` when it did not say. */
  resetsAt: Schema.NullOr(StudioIsoTimestamp),
  /** The model or model family it is about. Missing for the whole account, or when unknown. */
  model: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
});
export type RunProviderLimit = typeof RunProviderLimit.Type;

export const RunTerminalEvent = Schema.TaggedStruct("RunTerminal", {
  runId: StudioRunId,
  status: StudioTerminalRunStatus,
  errorCode: Schema.NullOr(Schema.String),
  errorMessage: Schema.NullOr(Schema.String),
  finishedAt: StudioIsoTimestamp,
  /**
   * The run ended before its prompt was handed to the agent. Missing means it
   * may have been: a crash never gets to say, so nothing is assumed.
   */
  neverReachedAgent: Schema.optionalKey(Schema.Boolean),
  /** Why a `failed` run failed, when it was its account's limit. */
  limit: Schema.optionalKey(RunProviderLimit),
});

export const LivenessReportEvent = Schema.TaggedStruct("LivenessReport", {
  probeId: StudioNonEmptyId,
  aliveRunIds: Schema.Array(StudioRunId),
  deadRunIds: Schema.Array(StudioRunId),
});

export const CapabilitiesReportEvent = Schema.TaggedStruct("CapabilitiesReport", {
  probeId: StudioNonEmptyId,
  capabilities: Schema.Array(RunnerProviderCapability),
});

/** The title a `GenerateTitle` probe produced, or `null` when the harness could not make one. */
export const TitleGeneratedEvent = Schema.TaggedStruct("TitleGenerated", {
  probeId: StudioNonEmptyId,
  title: Schema.NullOr(Schema.String.check(Schema.isMaxLength(200))),
});

/** How a `RunProviderSetup` step ended; `message` is the plain reason when it failed. */
export const ProviderSetupFinishedEvent = Schema.TaggedStruct("ProviderSetupFinished", {
  probeId: StudioNonEmptyId,
  outcome: Schema.Literals(["done", "cancelled", "failed"]),
  message: Schema.NullOr(Schema.String.check(Schema.isMaxLength(500))),
});

/**
 * The vendor's sign-in page for a running `sign_in` step. Main checks it and opens it;
 * it holds the sign-in's one-time state, so it never goes to the window or a log.
 */
export const ProviderSignInReadyEvent = Schema.TaggedStruct("ProviderSignInReady", {
  probeId: StudioNonEmptyId,
  url: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(16_384)),
  /** A page that ends in a code to paste, for a browser that can't come back to this Mac. */
  codeUrl: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(16_384)),
  ),
});

/** What became of a pasted code: why it can't be used, or `null` once the CLI has it. */
export const SignInCodeAnsweredEvent = Schema.TaggedStruct("SignInCodeAnswered", {
  probeId: StudioNonEmptyId,
  refusal: Schema.NullOr(Schema.String.check(Schema.isMaxLength(500))),
});

/** What a setup step tells the window. */
export type ProviderSetupResult = Pick<
  typeof ProviderSetupFinishedEvent.Type,
  "outcome" | "message"
>;

export const ShutdownCompleteEvent = Schema.TaggedStruct("ShutdownComplete", {});

export const RunnerErrorEvent = Schema.TaggedStruct("RunnerError", {
  runId: Schema.NullOr(StudioRunId),
  code: StudioNonEmptyId,
  message: Schema.String,
});

export const DocumentOpRequestEvent = Schema.TaggedStruct("document_op_request", {
  requestId: StudioNonEmptyId,
  runId: StudioRunId,
  /**
   * Kept as a structured record on the envelope so Main's `studioDocumentOps`
   * always replies with a typed `document_op_response` (`invalid_payload`,
   * `unauthorized_asset`, `limit_exceeded`, etc.) instead of dropping the frame.
   */
  request: Schema.Record(Schema.String, Schema.Unknown),
});

export const ZekeToolRequestEvent = Schema.TaggedStruct("zeke_tool_request", {
  requestId: StudioNonEmptyId,
  runId: StudioRunId,
  tool: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(zekeMaxToolNameLength)),
  /**
   * Checked by main's tool registry, not here: a frame that fails to decode is
   * dropped, and the agent would wait for an answer that never comes.
   */
  arguments: Schema.Record(Schema.String, Schema.Unknown),
  /** When the runner stops waiting, in epoch milliseconds on the clock both share. */
  deadlineAt: StudioNonNegativeInt,
});

export const LocalServerStartedEvent = Schema.TaggedStruct("local_server_started", {
  serverId: LocalServerId,
});

export const LocalServerReceivedEvent = Schema.TaggedStruct("local_server_received", {
  serverId: LocalServerId,
  message: LocalServerText,
});

export const localServerEndReasons = [
  "stopped",
  /** The files are not what the person trusted any more, so it was not started. */
  "changed",
  "not_started",
  "exited",
  /** It wrote too much, or what is no MCP message, or did not read what it was sent. */
  "misbehaved",
] as const;

/** The process and all it started in its group are gone, or it never ran. Sent once. */
export const LocalServerEndedEvent = Schema.TaggedStruct("local_server_ended", {
  serverId: LocalServerId,
  reason: Schema.Literals(localServerEndReasons),
  /** Only of one that never got to work: what it said last, with secrets taken out. */
  detail: Schema.NullOr(
    Schema.String.check(Schema.isMaxLength(localServerLimits.maxFailureDetailLength)),
  ),
});

export type LocalServerEvent =
  | typeof LocalServerStartedEvent.Type
  | typeof LocalServerReceivedEvent.Type
  | typeof LocalServerEndedEvent.Type;

export const RunnerToMainMessage = Schema.Union([
  HelloEvent,
  ReadyEvent,
  ChildRegisteredEvent,
  ChildExitedEvent,
  RunStartedEvent,
  TextDeltaEvent,
  ActivityEvent,
  PlanUpdatedEvent,
  ApprovalRequestedEvent,
  ApprovalSettledEvent,
  ProviderSessionBoundEvent,
  DocumentOpRequestEvent,
  ZekeToolRequestEvent,
  ConnectionCatalogRequestEvent,
  ConnectionToolRequestEvent,
  ConnectionToolCancelledEvent,
  LocalServerStartedEvent,
  LocalServerReceivedEvent,
  LocalServerEndedEvent,
  RunTerminalEvent,
  LivenessReportEvent,
  CapabilitiesReportEvent,
  TitleGeneratedEvent,
  ProviderSetupFinishedEvent,
  ProviderSignInReadyEvent,
  SignInCodeAnsweredEvent,
  ShutdownCompleteEvent,
  RunnerErrorEvent,
]);
export type RunnerToMainMessage = typeof RunnerToMainMessage.Type;

export const RunnerToMainEnvelope = Schema.Struct({
  protocolVersion: Schema.Literal(studioRunnerProtocolVersion),
  epoch: StudioNonNegativeInt,
  seq: StudioNonNegativeInt,
  payload: RunnerToMainMessage,
});
export type RunnerToMainEnvelope = typeof RunnerToMainEnvelope.Type;

export const RunnerEnvelope = Schema.Union([MainToRunnerEnvelope, RunnerToMainEnvelope]);
export type RunnerEnvelope = typeof RunnerEnvelope.Type;
