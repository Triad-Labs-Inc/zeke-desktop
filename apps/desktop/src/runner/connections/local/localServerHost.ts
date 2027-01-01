import type { LocalServerCommand, LocalServerEvent, LocalServerStartCommand } from "@zeke/shared";
import { basicEnvironmentNames, localServerLimits } from "@zeke/shared/localServerRules";
import { Effect } from "effect";
import type { ChildProcess } from "node:child_process";
import path from "node:path";
import { allowlistedEnvKeys } from "../../pathResolver.ts";
import type { ProcessHostService } from "../../ProcessHost.ts";
import { inspectLocalServer, searchFoldersOf } from "./localServerInspection.ts";
import { localServerOutputLimits, makeLineReader, redactStartFailure } from "./localServerLines.ts";

/**
 * Runs local MCP servers for main, which decides everything: when one starts, what is sent to
 * it, when it ends. The runner starts nothing by itself, never starts one again, and passes on
 * messages without reading them.
 *
 * Each is its own process group, registered with main like an agent's, so main can end it
 * should the runner die first.
 */

export interface LocalServerHost {
  readonly handle: (command: LocalServerCommand) => void;
  /** From now on nothing starts. What runs already is ended by `ProcessHost.terminateAll`. */
  readonly close: () => void;
}

export interface LocalServerHostOptions {
  readonly processHost: ProcessHostService;
  /** `false` when it could not be sent. */
  readonly emit: (event: LocalServerEvent) => boolean;
  readonly killGraceMillis?: number;
  readonly now?: () => number;
}

type EndReason = Extract<LocalServerEvent, { readonly _tag: "local_server_ended" }>["reason"];
type StartCommand = typeof LocalServerStartCommand.Type;

interface RunningServer {
  child: ChildProcess | undefined;
  pgid: number | undefined;
  /** Why it is being ended; `undefined` while it isn't. */
  ending: EndReason | undefined;
  /** It has sent a message, so what it says about itself is dropped from then on. */
  hasWorked: boolean;
  startingWords: Buffer;
}

/** More would be a mistake of main's. */
const maxServers = 64;

/** `ProcessHost` lets agents have more of this computer's environment than a server gets. */
const environmentFor = (command: StartCommand): Record<string, string | undefined> => {
  const basic: ReadonlySet<string> = new Set(basicEnvironmentNames);
  const { environment } = command;
  return {
    ...Object.fromEntries(
      allowlistedEnvKeys.filter((name) => !basic.has(name)).map((name) => [name, undefined]),
    ),
    ...Object.fromEntries(
      command.server.environmentNames.map((name) => [
        name,
        Object.hasOwn(environment, name) ? environment[name] : undefined,
      ]),
    ),
    PATH: searchFoldersOf(command.searchPath).join(path.delimiter),
  };
};

export const localServerRunId = (serverId: string): string => `local-server-${serverId}`;

export const makeLocalServerHost = (options: LocalServerHostOptions): LocalServerHost => {
  const { processHost, emit, now = Date.now } = options;
  const servers = new Map<string, RunningServer>();
  let isClosed = false;

  const ended = (serverId: string, reason: EndReason, detail: string | null = null) => {
    if (servers.delete(serverId)) {
      emit({ _tag: "local_server_ended", serverId, reason, detail });
    }
  };

  /** `ended` follows from the end of the process, so main hears of it once all of it is gone. */
  const end = (server: RunningServer, reason: EndReason) => {
    server.ending ??= reason;
    if (server.pgid === undefined) return;
    server.child?.stdin?.end();
    void Effect.runPromise(processHost.terminateChild(server.pgid, options.killGraceMillis));
  };

  const listen = (serverId: string, server: RunningServer, child: ChildProcess) => {
    server.child = child;
    const read = makeLineReader({
      now,
      onLine: (message) => {
        if (server.ending !== undefined) return;
        server.hasWorked = true;
        server.startingWords = Buffer.alloc(0);
        if (!emit({ _tag: "local_server_received", serverId, message })) {
          end(server, "misbehaved");
        }
      },
    });
    child.stdout?.on("data", (chunk: Buffer) => {
      // Read to the end even so, or a process that writes on would not get to its own end.
      if (server.ending === undefined && !read(chunk)) end(server, "misbehaved");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      const room = localServerOutputLimits.maxStartingWordsBytes - server.startingWords.length;
      if (!server.hasWorked && server.ending === undefined && room > 0) {
        server.startingWords = Buffer.concat([server.startingWords, chunk.subarray(0, room)]);
      }
    });
    // A server that has ended takes nothing any more, which its exit says.
    for (const stream of [child.stdin, child.stdout, child.stderr]) {
      stream?.on("error", () => undefined);
    }
  };

  const lastWords = (command: StartCommand, server: RunningServer): string | null => {
    if (server.hasWorked) return null;
    const words = server.startingWords.toString("utf8");
    const isCut = server.startingWords.length >= localServerOutputLimits.maxStartingWordsBytes;
    // Half a secret at the cut would not be known for one.
    const whole = isCut ? words.slice(0, words.lastIndexOf("\n") + 1) : words;
    try {
      return redactStartFailure(whole, Object.values(command.environment));
    } catch {
      // Its end is told all the same, and nothing that may still hold a secret.
      return null;
    }
  };

  const start = async (command: StartCommand, server: RunningServer) => {
    const { serverId } = command;
    const inspected = await inspectLocalServer(command.server, command.searchPath);
    if (server.ending !== undefined || isClosed) {
      ended(serverId, server.ending ?? "stopped");
      return;
    }
    const environment = environmentFor(command);
    // Last of all, and nothing is waited for between this and the spawn.
    if (
      !inspected.ok ||
      inspected.inspection.fingerprint !== command.fingerprint ||
      !inspected.inspection.isStillTrue()
    ) {
      ended(serverId, "changed");
      return;
    }
    const { inspection } = inspected;
    const handle = await Effect.runPromise(
      processHost.spawnTracked({
        runId: localServerRunId(serverId),
        command: inspection.command,
        args: inspection.facts.args,
        cwd: inspection.facts.folder,
        env: environment,
        // It serves no single run, so no run has to be at work for it to be registered.
        sharedDaemon: true,
        onSpawned: (child) => listen(serverId, server, child),
        onExit: () =>
          ended(
            serverId,
            // Closing ends them all by way of `ProcessHost`.
            server.ending ?? (isClosed ? "stopped" : "exited"),
            server.ending === undefined ? lastWords(command, server) : null,
          ),
      }),
    );
    server.pgid = handle.pgid;
    if (!servers.has(serverId)) return;
    if (server.ending !== undefined || isClosed) {
      end(server, "stopped");
      return;
    }
    emit({ _tag: "local_server_started", serverId });
  };

  return {
    handle: (command) => {
      const { serverId } = command;
      const server = servers.get(serverId);
      switch (command["_tag"]) {
        case "local_server_start": {
          if (server !== undefined) return;
          if (isClosed || servers.size >= maxServers) {
            const reason = isClosed ? "stopped" : "not_started";
            emit({ _tag: "local_server_ended", serverId, reason, detail: null });
            return;
          }
          const starting: RunningServer = {
            child: undefined,
            pgid: undefined,
            ending: undefined,
            hasWorked: false,
            startingWords: Buffer.alloc(0),
          };
          servers.set(serverId, starting);
          start(command, starting).catch(() => ended(serverId, starting.ending ?? "not_started"));
          return;
        }
        case "local_server_send": {
          const stdin = server?.child?.stdin;
          if (server === undefined || server.ending !== undefined || !stdin?.writable) return;
          stdin.write(`${command.message}\n`);
          // It doesn't read what it is sent.
          if (stdin.writableLength > localServerLimits.maxMessageBytes * 2) {
            end(server, "misbehaved");
          }
          return;
        }
        case "local_server_stop":
          if (server !== undefined) end(server, "stopped");
          return;
        default: {
          const exhaustive: never = command;
          void exhaustive;
        }
      }
    },
    close: () => {
      isClosed = true;
    },
  };
};
