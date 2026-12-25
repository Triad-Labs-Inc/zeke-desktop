import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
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
  const sent = path.join(home, "sent");
  const state = path.join(home, "state");
  for (const folder of [bin, sent, state]) {
    mkdirSync(folder);
  }
  for (const name of ["pnpm", "docker"]) {
    writeFileSync(
      path.join(bin, name),
      `#!/bin/bash\necho "${name} $1" >> "${home}/calls"\n[ ! -f "${home}/break-${name}" ]\n`,
    );
    chmodSync(path.join(bin, name), 0o755);
  }
  // A quiet host, decided already; the speed test takes three seconds.
  writeFileSync(path.join(state, "zeke-remote-speed"), "0\n");
  const run = (command: string, settings: Readonly<Record<string, string>> = {}) => {
    const packed = pack(root);
    writeUpload(sent, {
      pack: { ...packed, repository: `file://${root}` },
      command: ["bash", "-c", command],
      settings: {
        folder: "",
        limit: "20",
        database: "no",
        memory_files: "no",
        any_speed: "no",
        ...settings,
      },
    });
    const ran = spawnSync("bash", [path.join(sent, "job.sh"), "abc"], {
      env: {
        ...process.env,
        HOME: home,
        PATH: `${bin}${path.delimiter}${process.env["PATH"] ?? ""}`,
        ZEKE_REMOTE_TMP: state,
      },
      encoding: "utf8",
    });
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
  return { root, home, state, run, calls };
};

// Machines are Linux, and `job.sh` uses tools macOS does not have.
describe.runIf(process.platform === "linux")("on a machine", () => {
  test("the command runs on the sent code, and the next job starts clean", () => {
    const machine = makeMachine();
    writeFileSync(path.join(machine.root, "new file.txt"), "new\n");
    expect(
      machine.run("cat ../kept.txt '../new file.txt'; echo x > ../left.txt; echo e >&2; exit 4", {
        folder: "inner/",
      }),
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

  test("a failed install is the command's failure", () => {
    const machine = makeMachine();
    writeFileSync(path.join(machine.home, "break-pnpm"), "");
    expect(machine.run("echo never")).toMatchObject({ output: "", reported: ["start", "exit 1"] });
  });

  test("code that cannot be put in place is the machine's failure", () => {
    const machine = makeMachine();
    const lost = machine.run("echo never", { folder: "missing/" });
    expect(lost.reported).toEqual(["failed the folder missing/ is missing"]);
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
    expect(existsSync(path.join(machine.state, "zeke-remote.pid"))).toBe(false);
  });

  test("the speed test answers with a percentage", () => {
    const speed = path.resolve(import.meta.dirname, "../machine/speed.mjs");
    const ran = spawnSync(process.execPath, [speed], { encoding: "utf8" });
    expect(Number(ran.stdout)).toBeGreaterThanOrEqual(0);
    expect(ran.stdout.trim()).toMatch(/^\d+$/);
  });
});
