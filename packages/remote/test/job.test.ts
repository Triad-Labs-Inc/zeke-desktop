import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, test } from "vitest";
import { readReports } from "../src/output.ts";
import { pack, writeUpload } from "../src/pack.ts";
import { git, makeCheckout } from "./world.ts";

/** A machine's home folder, with stand-ins for pnpm and Docker that log their use. */
const makeMachine = () => {
  const root = makeCheckout();
  git(root, "config", "uploadpack.allowAnySHA1InWant", "true");
  const home = mkdtempSync(path.join(tmpdir(), "zeke-remote-machine-"));
  const bin = path.join(home, "bin");
  const sent = path.join(home, "zeke-remote", "abc");
  const state = path.join(home, "state");
  for (const folder of [bin, state]) {
    mkdirSync(folder);
  }
  for (const name of ["pnpm", "docker"]) {
    writeFileSync(
      path.join(bin, name),
      [
        "#!/bin/bash",
        `echo "${name} $1" >> "${home}/calls"`,
        `[ ! -f "${home}/${name}-does" ] || bash "${home}/${name}-does"`,
        `[ ! -f "${home}/${name}-says" ] || cat "${home}/${name}-says"`,
        `[ ! -f "${home}/break-${name}" ]`,
      ].join("\n"),
    );
    chmodSync(path.join(bin, name), 0o755);
  }
  // A quiet host, decided already; the speed test takes three seconds.
  writeFileSync(path.join(state, "zeke-remote-speed"), "0\n");
  const env = {
    ...process.env,
    HOME: home,
    PATH: `${bin}${path.delimiter}${process.env["PATH"] ?? ""}`,
    ZEKE_REMOTE_TMP: state,
  };
  const send = (command: string, settings: Readonly<Record<string, string>> = {}) => {
    const packed = pack(root);
    rmSync(sent, { recursive: true, force: true });
    mkdirSync(sent, { recursive: true });
    writeUpload(sent, {
      pack: { ...packed, repository: `file://${root}` },
      command: ["bash", "-c", command],
      settings: {
        limit: "20",
        database: "no",
        memory_files: "no",
        any_speed: "no",
        ...settings,
      },
    });
    return [path.join(sent, "job.sh"), "abc"];
  };
  /** Its raw output, once it has ended. */
  const start = async (command: string): Promise<string> => {
    const child = spawn("bash", send(command), { env });
    let output = "";
    child.stdout.on("data", (data: Buffer) => (output += data.toString()));
    await once(child, "close");
    return output;
  };
  const run = (command: string, settings?: Readonly<Record<string, string>>) => {
    const ran = spawnSync("bash", send(command, settings), { env, encoding: "utf8" });
    let output = "";
    const reported: Array<string> = [];
    const reports = readReports("abc", {
      output: (text) => (output += text),
      report: (report) => reported.push(report),
    });
    reports.push(ran.stdout);
    reports.end();
    return { output, reported, stderr: ran.stderr, preparing: reports.preparing() };
  };
  const calls = () =>
    existsSync(path.join(home, "calls"))
      ? readFileSync(path.join(home, "calls"), "utf8").trimEnd().split("\n")
      : [];
  const session = () => readFileSync(path.join(state, "zeke-remote.session"), "utf8").trim();
  return { root, home, session, start, run, calls };
};

// Machines are Linux, and `job.sh` uses tools macOS does not have.
describe.runIf(process.platform === "linux")("on a machine", () => {
  test("the command runs on the sent code, and the next job starts clean", () => {
    const machine = makeMachine();
    writeFileSync(path.join(machine.root, "new file.txt"), "new\n");
    expect(
      machine.run("cat kept.txt 'new file.txt'; echo x > left.txt; echo e >&2; exit 4"),
    ).toEqual({
      output: "two\nnew\n",
      reported: ["start", "exit 4"],
      stderr: "e\n",
      preparing: "",
    });

    writeFileSync(path.join(machine.root, "kept.txt"), "three\n");
    expect(machine.run("cat kept.txt; ls").output).toBe(
      "three\ninner\nkept.txt\nnew file.txt\nnode_modules\nremoved.txt\n",
    );
    // Nothing about the dependencies changed between the two.
    expect(machine.calls()).toEqual(["pnpm install"]);
  });

  test("Postgres starts only for a job that needs it, and is gone afterwards", () => {
    const machine = makeMachine();
    machine.run("true", { database: "yes" });
    const docker = machine.calls().filter((call) => call.startsWith("docker"));
    expect(docker).toEqual(["docker info", "docker rm", "docker run", "docker exec", "docker rm"]);
  });

  test("a failed install is the command's failure, unless the network was", () => {
    const machine = makeMachine();
    writeFileSync(path.join(machine.home, "break-pnpm"), "");
    expect(machine.run("echo never")).toMatchObject({ output: "", reported: ["start", "exit 1"] });
    writeFileSync(path.join(machine.home, "pnpm-says"), "ERR_PNPM_FETCH_503");
    expect(machine.run("echo never")).toMatchObject({
      reported: ["failed could not download the dependencies"],
      preparing: "ERR_PNPM_FETCH_503",
    });
  });

  test("an install that stopped halfway is done again", () => {
    const machine = makeMachine();
    machine.run("true");
    writeFileSync(path.join(machine.root, "package.json"), "{}");
    writeFileSync(path.join(machine.home, "break-pnpm"), "");
    machine.run("true");
    rmSync(path.join(machine.root, "package.json"));
    rmSync(path.join(machine.home, "break-pnpm"));
    expect(machine.run("echo ran").output).toBe("ran\n");
    expect(machine.calls()).toHaveLength(3);
  });

  test("a job ends the one before it, whatever that was doing", async () => {
    const machine = makeMachine();
    const installing = path.join(machine.home, "installing");
    // In git's place while the code is put there: it would come back and undo it.
    writeFileSync(
      path.join(machine.home, "pnpm-does"),
      `touch "${installing}"; sleep 3; cd "${machine.home}/zeke" && git checkout -q --force --detach HEAD && echo late > kept.txt`,
    );
    const first = machine.start("echo first");
    while (!existsSync(installing)) {
      await sleep(20);
    }
    rmSync(path.join(machine.home, "pnpm-does"));
    expect(machine.run("sleep 3; cat kept.txt").output).toBe("two\n");
    expect(await first).not.toContain("first");
  });

  test("a command that outlived its own job is ended too", async () => {
    const machine = makeMachine();
    const mark = path.join(machine.home, "running");
    const first = machine.start(`touch ${mark}; sleep 2; echo late > kept.txt`);
    while (!existsSync(mark)) {
      await sleep(20);
    }
    process.kill(Number(machine.session()), "SIGTERM");
    await sleep(100);
    expect(machine.run("sleep 2.5; cat kept.txt").output).toBe("two\n");
    await first;
  });

  test("a slow Postgres of a job that failed early does not block the next", () => {
    const machine = makeMachine();
    writeFileSync(path.join(machine.home, "docker-does"), "sleep 30");
    writeFileSync(path.join(machine.home, "break-pnpm"), "");
    expect(machine.run("true", { database: "yes" }).reported).toEqual(["start", "exit 1"]);
    rmSync(path.join(machine.home, "break-pnpm"));
    expect(machine.run("echo ran").output).toBe("ran\n");
  });

  test("commands of the checkout's own packages are found", () => {
    const machine = makeMachine();
    expect(machine.run('echo "$PATH"').output).toMatch(/^[^:]*\/zeke\/node_modules\/\.bin:/);
  });

  test("a stuck command is stopped, with everything it started", () => {
    const machine = makeMachine();
    const stuck = machine.run(
      "(sleep 60; echo late) & trap '' TERM; echo on; sleep 60 & wait; wait",
      {
        limit: "1",
      },
    );
    expect(stuck.reported[0]).toBe("start");
    expect(stuck.reported[1]).toBe("exit 124");
    expect(stuck.output).toBe("on\n");
    expect(spawnSync("pgrep", ["-s", machine.session()], { encoding: "utf8" }).stdout).toBe("");
  });

  test("the speed test answers with a percentage", () => {
    const speed = path.resolve(import.meta.dirname, "../machine/speed.mjs");
    const ran = spawnSync(process.execPath, [speed], { encoding: "utf8" });
    expect(Number(ran.stdout)).toBeGreaterThanOrEqual(0);
    expect(ran.stdout.trim()).toMatch(/^\d+$/);
  });
});
