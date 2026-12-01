import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { makeSupervisor } from "./tunnelChildren.ts";
import {
  makeLineSplitter,
  makeRedactor,
  readTunnelConfig,
  shownPath,
  tunnelConfigPath,
  tunnelConfigVariable,
} from "./tunnelConfig.ts";

/**
 * `pnpm dev:tunnel` and `pnpm dev:tunnel:app`: the local server, or the
 * desktop app, at a developer's own Cloudflare tunnel address, for Slack
 * and for a second computer. See `docs/operations/dev-tunnel.md`.
 *
 * - `server`: runs `pnpm alchemy dev` with `ZEKE_PUBLIC_URL` set to the
 *   tunnel's address, and `cloudflared tunnel --config <file> run` beside
 *   it. When either stops, or on Ctrl-C, both stop (`tunnelChildren.ts`:
 *   each in a process group of its own, signalled once as a group, so
 *   `workerd` never keeps port 1337).
 * - `app`: runs `pnpm --filter @zeke/desktop dev` with `ZEKE_SERVER_URL`
 *   set to the same address.
 *
 * The address comes from the cloudflared config file (`tunnelConfig.ts`)
 * and is never printed: this script names the file instead, and in every
 * line its children print replaces every ingress host name with
 * `<tunnel address>`, the tunnel's id and the credentials file's path with
 * placeholders, and the home folder with `~` (`makeRedactor`).
 * Without the file, or without `cloudflared`, it says what is missing and
 * how to set it up, and exits with 1. Plain `pnpm alchemy dev` on
 * `localhost` is unchanged.
 */

const repositoryRoot = path.resolve(import.meta.dirname, "../../..");
const home = homedir();
const guide = "docs/operations/dev-tunnel.md";

const say = (line: string) => process.stdout.write(`[dev:tunnel] ${line}\n`);

const giveUp = (lines: ReadonlyArray<string>): never => {
  for (const line of lines) {
    process.stderr.write(`[dev:tunnel] ${line}\n`);
  }
  process.exit(1);
};

const mode = process.argv[2];
if (mode !== "server" && mode !== "app") {
  giveUp(["Run it as `pnpm dev:tunnel` (the server) or `pnpm dev:tunnel:app` (the desktop app)."]);
}

const configPath = tunnelConfigPath(process.env, home);
const configName = shownPath(configPath, home);

let configText = "";
try {
  configText = readFileSync(configPath, "utf8");
} catch {
  giveUp([
    `No cloudflared config file at ${configName}.`,
    `Create a named tunnel and its config file as ${guide} shows,`,
    `or name another file with ${tunnelConfigVariable}=<path>.`,
    "Plain `pnpm alchemy dev` on localhost needs none of this.",
  ]);
}

const config = readTunnelConfig(configText);
if (!config.ok) {
  giveUp([`The cloudflared config file ${configName} cannot be used: ${config.problem}`]);
}
const hostname = config.ok ? config.hostname : "";
const publicUrl = `https://${hostname}`;
const redactor = makeRedactor(
  config.ok
    ? config.privateValues
    : { hostnames: [], tunnelId: undefined, credentialsFile: undefined },
  home,
);

if (mode === "server") {
  const check = spawnSync("cloudflared", ["--version"], { stdio: "ignore" });
  if (check.error !== undefined || check.status !== 0) {
    giveUp([
      "cloudflared is not installed, or does not start.",
      `Install it (on a Mac: \`brew install cloudflared\`), then follow ${guide}.`,
    ]);
  }
}

/** Relays a child's output, line by line, with what is private hidden and a prefix. */
const relay = (child: ChildProcess, prefix: string) => {
  for (const [stream, target] of [
    [child.stdout, process.stdout],
    [child.stderr, process.stderr],
  ] as const) {
    if (stream === null) {
      continue;
    }
    const lines = makeLineSplitter(redactor);
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      for (const line of lines.push(chunk)) {
        target.write(`${prefix} ${line}\n`);
      }
    });
    stream.on("end", () => {
      for (const line of lines.flush()) {
        target.write(`${prefix} ${line}\n`);
      }
    });
  }
};

const supervisor = makeSupervisor<ChildProcess>({
  spawn: (command, args, env) =>
    spawn(command, args, {
      cwd: repositoryRoot,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
      // A process group of its own, signalled as one (`tunnelChildren.ts`).
      detached: true,
    }),
  killGroup: (pid, signal) => process.kill(-pid, signal),
  say,
  setExitCode: (code) => {
    process.exitCode = code;
  },
  later: (run, milliseconds) => void setTimeout(run, milliseconds).unref(),
});

const start = (
  prefix: string,
  command: string,
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string>>,
) => relay(supervisor.start(prefix, command, args, env), prefix);

process.on("SIGINT", supervisor.interrupt);
process.on("SIGTERM", supervisor.interrupt);
// The terminal closed: its SIGHUP never reaches the children's own groups.
process.on("SIGHUP", supervisor.interrupt);
// `process.kill` is synchronous, so the kill goes out before the exit.
process.on("exit", supervisor.exiting);

if (mode === "server") {
  say(`Starting the local server at the address in ${configName}, and the tunnel to it.`);
  start("[server]", "pnpm", ["alchemy", "dev"], { ZEKE_PUBLIC_URL: publicUrl });
  start("[tunnel]", "cloudflared", ["tunnel", "--config", configPath, "run"], {});
} else {
  say(`Starting the desktop app with the server at the address in ${configName}.`);
  start("[app]", "pnpm", ["--filter", "@zeke/desktop", "dev"], { ZEKE_SERVER_URL: publicUrl });
}
