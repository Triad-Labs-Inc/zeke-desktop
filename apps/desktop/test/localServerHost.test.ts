import type { LocalConnectionServer, LocalServerEvent } from "@zeke/shared";
import { basicEnvironmentNames } from "@zeke/shared/localServerRules";
import { Effect, Schema } from "effect";
import { existsSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makeLocalServerHost } from "../src/runner/connections/local/localServerHost.ts";
import { inspectLocalServer } from "../src/runner/connections/local/localServerInspection.ts";
import { makeLineReader } from "../src/runner/connections/local/localServerLines.ts";
import { resolveFinderSafePath } from "../src/runner/pathResolver.ts";
import { type ChildRegistrationInfo, makeProcessHost } from "../src/runner/ProcessHost.ts";
import { isAlive, localServer, quickServer, writeFixtureServer } from "./localServerTestHelpers.ts";
import { cleanupTempDirs, makeTempDir, waitFor } from "./studioRunnerTestHelpers.ts";

/** The runner's side, with real processes. */

const hosts: Array<ReturnType<typeof makeProcessHost>> = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => Effect.runPromise(host.terminateAll(200))));
  cleanupTempDirs();
});

const searchPath = resolveFinderSafePath();
const isEnded = (event: LocalServerEvent) => event["_tag"] === "local_server_ended";

const decodeAnswer = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.optionalKey(Schema.Int),
      result: Schema.optionalKey(
        Schema.Struct({ content: Schema.Array(Schema.Struct({ text: Schema.String })) }),
      ),
    }),
  ),
);
const decodeEcho = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      pid: Schema.Int,
      child: Schema.NullOr(Schema.Int),
      cwd: Schema.String,
      env: Schema.Record(Schema.String, Schema.String),
    }),
  ),
);

const trust = async (server: LocalConnectionServer) => {
  const inspected = await inspectLocalServer(server, searchPath);
  if (!inspected.ok) throw new Error(inspected.refusal.reason);
  return inspected.inspection.fingerprint;
};
const makeWorld = (
  register: (info: ChildRegistrationInfo) => Promise<void> = () => Promise.resolve(),
) => {
  const folder = realpathSync(makeTempDir());
  writeFixtureServer(folder);
  const events: Array<LocalServerEvent> = [];
  const registered: Array<ChildRegistrationInfo> = [];
  const queue = { isFull: false };
  const processHost = makeProcessHost({
    registerAndAwaitAck: (info) => {
      registered.push(info);
      return register(info);
    },
    notifyExited: () => {},
  });
  hosts.push(processHost);
  const host = makeLocalServerHost({
    processHost,
    killGraceMillis: 100,
    emit: (event) => {
      if (queue.isFull && event["_tag"] === "local_server_received") return false;
      events.push(event);
      return true;
    },
  });
  const answers = () =>
    events.flatMap((event) =>
      event["_tag"] === "local_server_received" ? [decodeAnswer(event.message)] : [],
    );
  const start = async (
    serverId: string,
    server = quickServer(folder),
    environment: Readonly<Record<string, string>> = {},
    places = searchPath,
  ) => {
    host.handle({
      _tag: "local_server_start",
      serverId,
      server,
      searchPath: places,
      fingerprint: await trust(server),
      environment,
    });
    await waitFor(() => events.some((event) => event.serverId === serverId));
  };
  let lastId = 0;
  const call = (serverId: string, name: string) => {
    lastId += 1;
    const params = { name, arguments: {} };
    const message = JSON.stringify({ jsonrpc: "2.0", id: lastId, method: "tools/call", params });
    host.handle({ _tag: "local_server_send", serverId, message });
    return lastId;
  };
  const echo = async (serverId: string) => {
    const id = call(serverId, "echo");
    await waitFor(() => answers().some((answer) => answer.id === id));
    const text = answers().find((answer) => answer.id === id)?.result?.content[0]?.text;
    return decodeEcho(text);
  };
  const ended = async () => {
    await waitFor(() => events.some(isEnded));
    return events.filter(isEnded);
  };
  return { folder, events, queue, registered, processHost, host, start, call, echo, ended };
};

describe("a start", () => {
  it("runs in its folder, in a group of its own, registered before it counts", async () => {
    const world = makeWorld();
    await world.start("one");
    const said = await world.echo("one");
    expect(said.cwd).toBe(world.folder);
    expect(world.registered).toMatchObject([
      { pid: said.pid, pgid: said.pid, sharedDaemon: true, runId: "local-server-one" },
    ]);
    // What it logs to where its messages go was not passed on.
    expect(world.events.filter((event) => event["_tag"] === "local_server_received")).toHaveLength(
      1,
    );
  });

  it("gives it the basic variables and the named ones, and no other of Zeke's", async () => {
    const world = makeWorld();
    // Not by the small program: a shell sets variables of its own.
    const server = localServer(world.folder, { environmentNames: ["FERNHILL_KEY"] });
    await world.start("one", server, { FERNHILL_KEY: "abc", OPENAI_API_KEY: "not asked for" });
    const { env } = await world.echo("one");
    expect(env.FERNHILL_KEY).toBe("abc");
    expect(env.PATH).toBe(searchPath);
    // macOS adds this one to every process.
    const others = Object.keys(env).filter((name) => name !== "__CF_USER_TEXT_ENCODING");
    const allowed: ReadonlyArray<string> = [...basicEnvironmentNames, "FERNHILL_KEY"];
    expect(others.filter((name) => !allowed.includes(name))).toEqual([]);
  });

  it("looks for programs nowhere that was not looked at", async () => {
    const world = makeWorld();
    const places = `bin:.:${world.folder}/link/..:${searchPath}`;
    await world.start("one", localServer(world.folder), {}, places);
    expect((await world.echo("one")).env.PATH).toBe(searchPath);
  });

  it("does not happen for a script swapped after main looked at it", async () => {
    const world = makeWorld();
    const server = localServer(world.folder);
    const fingerprint = await trust(server);
    const mark = path.join(world.folder, "ran");
    writeFileSync(
      path.join(world.folder, "server.mjs"),
      `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(mark)}, "");`,
    );
    world.host.handle({
      _tag: "local_server_start",
      serverId: "one",
      server,
      searchPath,
      fingerprint,
      environment: {},
    });
    expect(await world.ended()).toMatchObject([{ reason: "changed", detail: null }]);
    expect(world.registered).toEqual([]);
    expect(existsSync(mark)).toBe(false);
  });

  it("does not happen once it was stopped, or the runner is closing", async () => {
    const world = makeWorld();
    const server = quickServer(world.folder);
    const command = {
      _tag: "local_server_start" as const,
      server,
      searchPath,
      fingerprint: await trust(server),
      environment: {},
    };
    world.host.handle({ ...command, serverId: "one" });
    world.host.handle({ _tag: "local_server_stop", serverId: "one" });
    world.host.handle({ ...command, serverId: "two" });
    world.host.close();
    world.host.handle({ ...command, serverId: "three" });
    await waitFor(() => world.events.filter(isEnded).length === 3);
    expect(world.registered).toEqual([]);
  });

  it("leaves nothing when main does not take the registration", async () => {
    const world = makeWorld(() => Promise.reject(new Error("refused")));
    await world.start("one");
    expect(await world.ended()).toMatchObject([{ reason: "not_started" }]);
    expect(isAlive(world.registered[0]?.pid ?? 0)).toBe(false);
  });

  it("tells why it failed, without the values it was given", async () => {
    const world = makeWorld();
    const server = quickServer(world.folder, "fails", {
      environmentNames: ["FERNHILL_KEY"],
    });
    await world.start("one", server, { FERNHILL_KEY: "hunter two" });
    expect(await world.ended()).toEqual([
      {
        _tag: "local_server_ended",
        serverId: "one",
        reason: "exited",
        detail: "Error: no access with [hidden]",
      },
    ]);
  });
});

const failWith = async (environment: Readonly<Record<string, string>>) => {
  const world = makeWorld();
  const names = { environmentNames: ["FERNHILL_KEY"] };
  await world.start("one", quickServer(world.folder, "fails", names), environment);
  return world.ended();
};

describe("the last words of one that failed", () => {
  it("hide a value that is no whole text", async () => {
    expect(await failWith({ FERNHILL_KEY: "abc\ud800def" })).toMatchObject([
      { reason: "exited", detail: "Error: no access with [hidden]" },
    ]);
  });

  it("are left out when they can't be made safe, and the end is told", async () => {
    const environment = {
      FERNHILL_KEY: "abc",
      get OTHER(): string {
        throw new Error("no value");
      },
    };
    expect(await failWith(environment)).toMatchObject([{ reason: "exited", detail: null }]);
  });
});

describe("an end", () => {
  it("takes one that ignores the polite signal, and what one started", async () => {
    const world = makeWorld();
    for (const mode of ["stubborn", "parent"]) {
      const server = quickServer(world.folder, mode);
      await world.start(mode, server);
      const { pid, child } = await world.echo(mode);
      expect(isAlive(pid)).toBe(true);
      expect(mode === "parent" ? isAlive(child ?? 0) : child).toBe(mode === "parent" ? true : null);
      world.host.handle({ _tag: "local_server_stop", serverId: mode });
      await waitFor(() => world.events.some((event) => isEnded(event) && event.serverId === mode));
      expect(isAlive(pid)).toBe(false);
      if (child !== null) await waitFor(() => !isAlive(child));
    }
    expect(world.processHost.activePgids()).toEqual([]);
  });

  it("takes the children of one that ends by itself", async () => {
    const world = makeWorld();
    await world.start("one", quickServer(world.folder, "parent"));
    const { child } = await world.echo("one");
    world.call("one", "exit");
    expect(await world.ended()).toMatchObject([{ reason: "exited", detail: null }]);
    await waitFor(() => !isAlive(child ?? 0));
  });

  it("comes with the end of the runner", async () => {
    const world = makeWorld();
    await world.start("one", quickServer(world.folder, "stubborn"));
    const { pid } = await world.echo("one");
    world.host.close();
    await Effect.runPromise(world.processHost.terminateAll(200));
    expect(isAlive(pid)).toBe(false);
    // Nobody's fault, so it must not count as a crash.
    expect(await world.ended()).toMatchObject([{ reason: "stopped" }]);
  });

  it("comes to one that says more than main takes", async () => {
    const world = makeWorld();
    await world.start("one");
    const { pid } = await world.echo("one");
    world.queue.isFull = true;
    world.call("one", "echo");
    expect(await world.ended()).toMatchObject([{ reason: "misbehaved" }]);
    expect(isAlive(pid)).toBe(false);
  });

  it.each(["huge", "flood"])("comes to one whose output is a %s", async (name) => {
    const world = makeWorld();
    await world.start("one");
    const { pid } = await world.echo("one");
    world.call("one", name);
    expect(await world.ended()).toMatchObject([{ reason: "misbehaved" }]);
    expect(isAlive(pid)).toBe(false);
  });
});

describe("lines", () => {
  it("come whole from pieces cut anywhere, also inside a letter", () => {
    const lines: Array<string> = [];
    const read = makeLineReader({ onLine: (line) => lines.push(line), now: () => 0 });
    for (const byte of Buffer.from(
      '{"jsonrpc":"é"}\r\nlog\n\n{"level":"info"}\n{"jsonrpc":1}\n{"cut"',
    )) {
      expect(read(Buffer.from([byte]))).toBe(true);
    }
    expect(lines).toEqual(['{"jsonrpc":"é"}', '{"jsonrpc":1}']);
  });

  it("may be many over time, but not at once", () => {
    let now = 0;
    const read = makeLineReader({ onLine: () => {}, now: () => now });
    const many = Buffer.from("{}\n".repeat(4_000));
    expect(read(many)).toBe(true);
    now = 10_000;
    expect(read(many)).toBe(true);
    expect(read(Buffer.from("{}\n"))).toBe(false);
  });
});
