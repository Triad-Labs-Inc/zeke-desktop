import {
  isPersonalResult,
  PersonalCommand,
  type PersonalTaskUpdate,
  PersonalUpdate,
} from "@zeke/shared";
import { Schema } from "effect";

type Start = Extract<PersonalCommand, { kind: "Start" }>;
const validCommand = Schema.is(PersonalCommand);
const validUpdate = Schema.is(PersonalUpdate);

// Keep ownership in main, including the interval between dispatch and
// Working. Quitting in that interval must still cancel the child.
export function personalRunnerClient(post: (command: PersonalCommand) => void) {
  let active: { taskId: string; report: (update: PersonalTaskUpdate) => void } | undefined;
  let closed = false;
  let resume: (() => void) | undefined;
  let timer: NodeJS.Timeout | undefined;

  const disconnected = () => {
    closed = true;
    clearTimeout(timer);
    const task = active;
    active = undefined;
    const done = resume;
    resume = undefined;
    task?.report({ kind: "Failed", taskId: task.taskId, reason: "unavailable" });
    done?.();
  };
  const send = (command: PersonalCommand) => {
    try {
      post(command);
    } catch {
      disconnected();
    }
  };
  return {
    busy: () => active !== undefined || resume !== undefined,
    start(command: Start, report: (update: PersonalTaskUpdate) => void) {
      if (closed || active || !validCommand(command)) return false;
      active = { taskId: command.taskId, report };
      send(command);
      return true;
    },
    stop(taskId: string) {
      if (!closed && active?.taskId === taskId) send({ kind: "Stop", taskId });
    },
    receive(event: unknown) {
      if (!validUpdate(event)) return;
      if (event.kind === "IdleForShutdown") {
        if (closed) disconnected();
        return;
      }
      if (!active || active.taskId !== event.taskId) return;
      const { report } = active;
      if (isPersonalResult(event)) active = undefined;
      report(event);
    },
    disconnected,
    shutdown(done: () => void) {
      if (closed) return;
      closed = true;
      resume = done;
      timer = setTimeout(disconnected, 2000);
      send({ kind: "Shutdown" });
    },
  };
}
