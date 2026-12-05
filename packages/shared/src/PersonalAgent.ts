import { Schema } from "effect";

const taskId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128));
const provider = Schema.Literals(["claude", "codex"]);
export type PersonalProvider = typeof provider.Type;

// Only the desktop main process may send these. No executable, working
// directory, credentials or command-line options come from a task.
export const PersonalCommand = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("Start"),
    taskId,
    provider,
    prompt: Schema.String.check(Schema.isMaxLength(32_768), Schema.isPattern(/\S/)),
  }),
  Schema.Struct({ kind: Schema.Literal("Stop"), taskId }),
  Schema.Struct({ kind: Schema.Literal("Shutdown") }),
]);
export type PersonalCommand = typeof PersonalCommand.Type;

export const PersonalResult = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("Completed"), taskId, answer: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("Stopped"), taskId }),
  Schema.Struct({
    kind: Schema.Literal("Failed"),
    taskId,
    reason: Schema.Literals(["busy", "unavailable", "timeout", "provider"]),
  }),
]);
export type PersonalResult = typeof PersonalResult.Type;
export const isPersonalResult = Schema.is(PersonalResult);

const taskUpdate = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("Working"), taskId }),
  Schema.Struct({ kind: Schema.Literal("Responding"), taskId }),
  PersonalResult,
]);
export type PersonalTaskUpdate = typeof taskUpdate.Type;

export const PersonalUpdate = Schema.Union([
  taskUpdate,
  Schema.Struct({ kind: Schema.Literal("IdleForShutdown") }),
]);
export type PersonalUpdate = typeof PersonalUpdate.Type;
