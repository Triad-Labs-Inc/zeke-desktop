#!/usr/bin/env node
import { spawn } from "node:child_process";
import { appendFileSync, cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * Stands in for the `boat` command: the same arguments and output shapes, no
 * machines. `FAKE_BOAT` is its folder: `calls.log` gets every call, and
 * `next.json` can hold how the next `exec`s go: "ok", "slow", "lost", "failed".
 */
const folder = process.env["FAKE_BOAT"] ?? "";
const args = process.argv.slice(2);
const [name = "", id = ""] = args;
appendFileSync(path.join(folder, "calls.log"), `${args.join(" ")}\n`);

const print = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);
const broken = existsSync(path.join(folder, `break-${name}`));

const exec = async () => {
  const nextFile = path.join(folder, "next.json");
  const next: unknown = existsSync(nextFile) ? JSON.parse(readFileSync(nextFile, "utf8")) : [];
  const queued: ReadonlyArray<unknown> = Array.isArray(next) ? next : [];
  const [how = "ok", ...rest] = queued;
  if (existsSync(nextFile)) {
    writeFileSync(nextFile, JSON.stringify(rest));
  }
  const token = args.at(-1) ?? "";
  const report = (text: string) => print({ type: "stdout", data: `\n<<${token} ${text}>>\n` });
  print({ type: "started", commandId: "cmd_1" });
  if (how === "slow") {
    report("slow");
    return;
  }
  if (how === "lost") {
    process.exit(1);
  }
  if (how === "failed") {
    print({ type: "stdout", data: "network is down\n" });
    report("failed could not fetch the code");
    return;
  }
  report("start");
  const child = spawn("bash", [path.join(folder, id, "command.sh")], {
    cwd: folder,
    stdio: ["ignore", "pipe", "pipe"],
  });
  process.on("SIGINT", () => child.kill("SIGKILL"));
  child.stdout.on("data", (data: Buffer) => print({ type: "stdout", data: data.toString() }));
  child.stderr.on("data", (data: Buffer) => print({ type: "stderr", data: data.toString() }));
  const code = await new Promise<number>((resolve) => {
    child.on("close", (ended) => resolve(ended ?? 137));
  });
  report(`exit ${code}`);
  print({ type: "exit", exitCode: 0 });
};

if (broken) {
  print({ code: "sandbox_error" });
  process.exitCode = 1;
} else if (name === "limits") {
  process.stdout.write(readFileSync(path.join(folder, "limits.json"), "utf8"));
} else if (name === "new") {
  const made = `bx_${process.pid.toString(36)}${Date.now().toString(36)}`;
  print({ event: "created", id: made });
  print({ event: "ready", id: made });
} else if (name === "push") {
  cpSync(args[2] ?? "", path.join(folder, id), { recursive: true });
} else if (name === "exec") {
  await exec();
}
