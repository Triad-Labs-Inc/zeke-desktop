/**
 * The children of `pnpm dev:tunnel` (`devTunnel.ts`): starting them, and
 * stopping them all when one stops or on Ctrl-C. Written over what it
 * needs of Node (`spawn` and `kill`), so the tests drive it with fake
 * children.
 *
 * - Each child starts in a process group of its own (`detached`), and is
 *   signalled as that group (`kill(-pid, …)`): `pnpm alchemy dev` runs
 *   `workerd` under it, which would otherwise keep port 1337 after its
 *   parent stopped. A group of its own also keeps the terminal's Ctrl-C
 *   from reaching the children directly: this command signals each group
 *   once, instead of every child getting the interrupt twice.
 * - A child that stops by itself stops the others, and the command fails,
 *   even when the child's exit code is 0: both are meant to run until
 *   stopped.
 * - Ten seconds after the interrupt every group is killed, whatever is
 *   left in it.
 * - Closing the terminal sends the command SIGHUP, which a group of its
 *   own keeps from the children: it stops them as Ctrl-C does. And when
 *   the command exits before those ten seconds are over (the timer does
 *   not keep it alive), every group is killed at once, synchronously, in
 *   its `exit` handler ({@link makeSupervisor}'s `exiting`), so nothing
 *   it started outlives it.
 */

/** What the supervisor needs of a child process. */
export interface ChildLike {
  readonly pid?: number | undefined;
  on(event: "exit", listener: (code: number | null) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
}

export interface SupervisorDependencies<Child extends ChildLike> {
  /** Starts a child in a process group of its own (`detached: true`). */
  readonly spawn: (
    command: string,
    args: ReadonlyArray<string>,
    env: Readonly<Record<string, string>>,
  ) => Child;
  /** Signals a whole process group: `process.kill(-pid, signal)`. */
  readonly killGroup: (pid: number, signal: "SIGINT" | "SIGKILL") => void;
  /** Writes one line of the command's own. */
  readonly say: (line: string) => void;
  /** Sets the command's exit code, used once every child has stopped. */
  readonly setExitCode: (code: number) => void;
  /** Runs `run` after `milliseconds`, without keeping the command alive. */
  readonly later: (run: () => void, milliseconds: number) => void;
}

/** How long a group has to stop after the interrupt before it is killed. */
export const stopGraceMilliseconds = 10_000;

export const makeSupervisor = <Child extends ChildLike>(deps: SupervisorDependencies<Child>) => {
  const children: Array<Child> = [];
  let stopping = false;
  /** Whether every group was killed already: after the grace time, or at the exit. */
  let killed = false;

  /**
   * Signals a child's group, even when the child itself has stopped: what
   * it started (`workerd`) may still run in the group. A group already
   * gone is fine.
   */
  const signal = (child: Child, name: "SIGINT" | "SIGKILL") => {
    if (child.pid === undefined) {
      return;
    }
    try {
      deps.killGroup(child.pid, name);
    } catch {
      // The group ended between the check and the signal.
    }
  };

  /** Kills every group, once: what is left after the grace time, or at the exit. */
  const killAll = () => {
    if (killed) {
      return;
    }
    killed = true;
    for (const child of children) {
      signal(child, "SIGKILL");
    }
  };

  /** Stops every child still running, once, and fails with `code` unless it is 0. */
  const stopAll = (code: number) => {
    if (stopping) {
      return;
    }
    stopping = true;
    deps.setExitCode(code);
    for (const child of children) {
      signal(child, "SIGINT");
    }
    deps.later(killAll, stopGraceMilliseconds);
  };

  return {
    /** Starts a child; `name` is how the command's own lines call it. */
    start: (
      name: string,
      command: string,
      args: ReadonlyArray<string>,
      env: Readonly<Record<string, string>>,
    ): Child => {
      const child = deps.spawn(command, args, env);
      children.push(child);
      child.on("error", () => {
        deps.say(`${name} could not start.`);
        stopAll(1);
      });
      child.on("exit", (code) => {
        if (stopping) {
          deps.say(`${name} stopped.`);
          return;
        }
        // Nothing asked it to stop: whatever its code, that is a failure.
        deps.say(`${name} stopped by itself, so everything stops.`);
        stopAll(code === null || code === 0 ? 1 : code);
      });
      return child;
    },
    /** Ctrl-C, a termination signal or the terminal closing: every child is signalled once. */
    interrupt: () => stopAll(0),
    /**
     * The command is exiting (Node's `exit` event, so only synchronous
     * work counts): every group not killed yet is killed now, since the
     * grace time's kill would never run.
     */
    exiting: killAll,
  };
};
