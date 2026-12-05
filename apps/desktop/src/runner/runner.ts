import {
  isPersonalResult,
  PersonalCommand,
  type PersonalTaskUpdate,
  type PersonalUpdate,
} from "@zeke/shared";
import { Effect, Schema } from "effect";
import { agentEnvironment } from "./providers.ts";
import { startTask } from "./task.ts";

const valid = Schema.is(PersonalCommand);

// One active task per desktop. Repeated starts for the active id and
// late stops for a different id must leave the running task alone.
export function makeRunner(
  send: (update: PersonalUpdate) => void,
  env = agentEnvironment(process.env),
  timeoutMs = 5 * 60_000,
) {
  let active: { taskId: string; stop: () => void } | undefined;
  let closing = false;
  const idle = () => send({ kind: "IdleForShutdown" });
  const update = (event: PersonalTaskUpdate) => {
    if (!isPersonalResult(event)) {
      send(event);
      return;
    }
    active = undefined;
    send(event);
    if (closing) idle();
  };
  return (command: unknown) =>
    Effect.sync(() => {
      if (closing || !valid(command)) return;
      if (command.kind === "Shutdown") {
        closing = true;
        if (active) active.stop();
        else idle();
        return;
      }
      const { taskId } = command;
      if (command.kind === "Stop") {
        if (active?.taskId === taskId) active.stop();
        return;
      }
      if (active) {
        if (active.taskId !== taskId) send({ kind: "Failed", taskId, reason: "busy" });
        return;
      }
      try {
        active = { taskId, stop: startTask(command, update, env, timeoutMs) };
      } catch {
        send({ kind: "Failed", taskId, reason: "unavailable" });
      }
    });
}
