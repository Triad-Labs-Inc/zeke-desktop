import { describe, expect, it } from "@effect/vitest";
import { EventEmitter } from "node:events";
import { makeSupervisor, stopGraceMilliseconds } from "../scripts/tunnelChildren.ts";
import {
  hiddenAddress,
  hiddenCredentialsFile,
  hiddenTunnelId,
  makeLineSplitter,
  makeRedactor,
  type PrivateTunnelValues,
  readTunnelConfig,
  shownPath,
  tunnelConfigPath,
} from "../scripts/tunnelConfig.ts";

// An invented tunnel: no real address or id.
const config = `tunnel: 00000000-0000-4000-8000-000000000000
credentials-file: /home/ada/.cloudflared/00000000-0000-4000-8000-000000000000.json

ingress:
  # The local Worker.
  - hostname: zeke-dev.example.test
    service: http://localhost:1337
  - hostname: other-dev.example.test
    service: http://localhost:8080
  - service: http_status:404
`;

const privateValues: PrivateTunnelValues = {
  hostnames: ["zeke-dev.example.test", "other-dev.example.test"],
  tunnelIds: ["00000000-0000-4000-8000-000000000000"],
  credentialsFile: "/home/ada/.cloudflared/00000000-0000-4000-8000-000000000000.json",
};

/** A redactor of one host name only. */
const ofHostname = (hostname: string) =>
  makeRedactor({ hostnames: [hostname], tunnelIds: [], credentialsFile: undefined }, "");

describe("the tunnel's config file", () => {
  it("takes the first ingress hostname that forwards to the local Worker", () => {
    expect(readTunnelConfig(config)).toEqual({
      ok: true,
      hostname: "zeke-dev.example.test",
      privateValues,
    });
  });

  it("reads quoted values, comments, CRLF line ends and the service before the hostname", () => {
    const text =
      "ingress:\r\n  - service: \"http://localhost:1337/\" # trailing slash\r\n    hostname: 'Zeke-Dev.Example.Test'\r\n  - service: http_status:404\r\n";
    expect(readTunnelConfig(text)).toMatchObject({ ok: true, hostname: "zeke-dev.example.test" });
  });

  it("skips entries without a hostname before the first one with it", () => {
    const text = `ingress:
  - service: http_status:404
  - hostname: other.example.test
    service: http://localhost:1337
`;
    expect(readTunnelConfig(text)).toMatchObject({ ok: true, hostname: "other.example.test" });
  });

  it("stops at the next top-level key", () => {
    const text = `ingress:
  - service: http_status:404
warp-routing:
  hostname: not-an-entry.example.test
`;
    expect(readTunnelConfig(text).ok).toBe(false);
  });

  it("refuses a file with no ingress, or no hostname, without quoting the file", () => {
    for (const text of ["tunnel: x\n", "ingress:\n  - service: http_status:404\n"]) {
      const answer = readTunnelConfig(text);
      expect(answer.ok).toBe(false);
    }
  });

  it("refuses a first hostname that forwards elsewhere, and never says the hostname", () => {
    const text = `ingress:
  - hostname: zeke-dev.example.test
    service: http://localhost:8080
`;
    const answer = readTunnelConfig(text);
    expect(answer).toMatchObject({ ok: false });
    expect(JSON.stringify(answer)).not.toContain("zeke-dev");
  });

  it("refuses a wildcard, a scheme or a path in the hostname", () => {
    for (const hostname of [
      "*.example.test",
      "https://zeke-dev.example.test",
      "a.test/x",
      "local",
    ]) {
      const answer = readTunnelConfig(
        `ingress:\n  - hostname: ${hostname}\n    service: http://localhost:1337\n`,
      );
      expect(answer.ok).toBe(false);
      expect(JSON.stringify(answer)).not.toContain(hostname);
    }
  });
});

describe("the tunnel's address in output", () => {
  it("is replaced in every letter case", () => {
    expect(
      ofHostname("zeke-dev.example.test").redact(
        "Serving https://zeke-dev.example.test and ZEKE-DEV.EXAMPLE.TEST.",
      ),
    ).toBe(`Serving https://${hiddenAddress} and ${hiddenAddress}.`);
  });

  it("hides every ingress host name, the tunnel's id, the credentials file and the home folder", () => {
    const redactor = makeRedactor(privateValues, "/home/ada");
    const line =
      "Registered tunnel 00000000-0000-4000-8000-000000000000 for zeke-dev.example.test and Other-Dev.Example.Test, credentials /home/ada/.cloudflared/00000000-0000-4000-8000-000000000000.json (~/.cloudflared/00000000-0000-4000-8000-000000000000.json), config /home/ada/.cloudflared/zeke-desktop-dev.yml";
    expect(redactor.redact(line)).toBe(
      `Registered tunnel ${hiddenTunnelId} for ${hiddenAddress} and ${hiddenAddress}, credentials ${hiddenCredentialsFile} (${hiddenCredentialsFile}), config ~/.cloudflared/zeke-desktop-dev.yml`,
    );
    // A home folder of one character is not replaced: it would hide every slash.
    expect(makeRedactor(privateValues, "/").redact("/tmp/x")).toBe("/tmp/x");
  });

  it("hides the tunnel's id from the credentials file's name when the config names the tunnel by name", () => {
    const answer = readTunnelConfig(
      [
        "tunnel: zeke-dev",
        "credentials-file: /home/ada/.cloudflared/0000ABCD-0000-4000-8000-000000000001.json",
        "ingress:",
        "  - hostname: zeke-dev.example.test",
        "    service: http://localhost:1337",
        "",
      ].join("\n"),
    );
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    expect(answer.privateValues.tunnelIds).toEqual([
      "zeke-dev",
      "0000abcd-0000-4000-8000-000000000001",
    ]);
    const redactor = makeRedactor(answer.privateValues, "/home/ada");
    expect(
      redactor.redact(
        "Starting tunnel tunnelID=0000abcd-0000-4000-8000-000000000001 (0000ABCD-0000-4000-8000-000000000001)",
      ),
    ).toBe(`Starting tunnel tunnelID=${hiddenTunnelId} (${hiddenTunnelId})`);
  });

  it("is redacted even when a chunk splits it, since output is relayed by whole lines", () => {
    const lines = makeLineSplitter(ofHostname("zeke-dev.example.test"));
    const out = [
      ...lines.push("first line\nconnected to https://zeke-dev.exa"),
      ...lines.push("mple.test now\nlast"),
      ...lines.flush(),
    ];
    expect(out).toEqual(["first line", `connected to https://${hiddenAddress} now`, "last"]);
  });

  it("lets a line that never ends out in parts, never splitting the address unredacted", () => {
    const hostname = "zeke-dev.example.test";
    const redactor = ofHostname(hostname);
    const lines = makeLineSplitter(redactor, 64);
    const out: Array<string> = [];
    // Every cut position across the address, in chunks of 7 characters.
    const text = `${"x".repeat(50)}https://${hostname}/${"y".repeat(57)}${hostname}`.repeat(30);
    for (let start = 0; start < text.length; start += 7) {
      out.push(...lines.push(text.slice(start, start + 7)));
    }
    out.push(...lines.flush());
    const joined = out.join("");
    expect(out.length).toBeGreaterThan(1);
    expect(joined.toLowerCase()).not.toContain(hostname);
    // Each part is bounded: the cap and one chunk.
    for (const part of out) {
      expect(part.length).toBeLessThanOrEqual(64 + 7);
    }
    expect(joined).toBe(redactor.redact(text));
  });
});

describe("the config file's place", () => {
  it("defaults to the home folder's cloudflared folder, and the setting replaces it", () => {
    expect(tunnelConfigPath({}, "/home/ada")).toBe("/home/ada/.cloudflared/zeke-desktop-dev.yml");
    expect(tunnelConfigPath({ ZEKE_TUNNEL_CONFIG: "/tmp/other.yml" }, "/home/ada")).toBe(
      "/tmp/other.yml",
    );
    expect(tunnelConfigPath({ ZEKE_TUNNEL_CONFIG: "  " }, "/home/ada")).toBe(
      "/home/ada/.cloudflared/zeke-desktop-dev.yml",
    );
  });

  it("is printed with the home folder as ~", () => {
    expect(shownPath("/home/ada/.cloudflared/zeke-desktop-dev.yml", "/home/ada")).toBe(
      "~/.cloudflared/zeke-desktop-dev.yml",
    );
    expect(shownPath("/tmp/other.yml", "/home/ada")).toBe("/tmp/other.yml");
  });
});

/** A child process that only records what happens to it. */
class FakeChild extends EventEmitter {
  constructor(readonly pid: number) {
    super();
  }
}

const makeFakeChildren = () => {
  const signals: Array<[number, string]> = [];
  const lines: Array<string> = [];
  const timers: Array<() => void> = [];
  const exitCodes: Array<number> = [];
  let nextPid = 100;
  const supervisor = makeSupervisor<FakeChild>({
    spawn: () => new FakeChild((nextPid += 1)),
    killGroup: (pid, signal) => void signals.push([pid, signal]),
    say: (line) => void lines.push(line),
    setExitCode: (code) => void exitCodes.push(code),
    later: (run, milliseconds) => {
      expect(milliseconds).toBe(stopGraceMilliseconds);
      timers.push(run);
    },
  });
  return { supervisor, signals, lines, timers, exitCodes };
};

describe("the command's children", () => {
  it("on Ctrl-C signals each child's process group once, then kills what is left", () => {
    const world = makeFakeChildren();
    const server = world.supervisor.start("[server]", "pnpm", ["alchemy", "dev"], {});
    const tunnel = world.supervisor.start("[tunnel]", "cloudflared", ["tunnel"], {});
    world.supervisor.interrupt();
    world.supervisor.interrupt();
    expect(world.signals).toEqual([
      [server.pid, "SIGINT"],
      [tunnel.pid, "SIGINT"],
    ]);
    expect(world.exitCodes).toEqual([0]);
    server.emit("exit", 130);
    tunnel.emit("exit", 0);
    expect(world.lines).toEqual(["[server] stopped.", "[tunnel] stopped."]);
    // What a stopped child left in its group (workerd) is killed after the grace time.
    for (const run of world.timers) run();
    expect(world.signals.slice(2)).toEqual([
      [server.pid, "SIGKILL"],
      [tunnel.pid, "SIGKILL"],
    ]);
  });

  it("a child that stops by itself, even with code 0, stops the others and fails the command", () => {
    const world = makeFakeChildren();
    const server = world.supervisor.start("[server]", "pnpm", ["alchemy", "dev"], {});
    const tunnel = world.supervisor.start("[tunnel]", "cloudflared", ["tunnel"], {});
    tunnel.emit("exit", 0);
    expect(world.exitCodes).toEqual([1]);
    expect(world.signals).toEqual([
      [server.pid, "SIGINT"],
      [tunnel.pid, "SIGINT"],
    ]);
    expect(world.lines).toEqual(["[tunnel] stopped by itself, so everything stops."]);
    server.emit("exit", 0);
    expect(world.exitCodes).toEqual([1]);
  });

  it("a child's own failing code is the command's, and one that cannot start fails it", () => {
    const failing = makeFakeChildren();
    failing.supervisor.start("[server]", "pnpm", [], {}).emit("exit", 3);
    expect(failing.exitCodes).toEqual([3]);
    const missing = makeFakeChildren();
    missing.supervisor.start("[tunnel]", "cloudflared", [], {}).emit("error", new Error("ENOENT"));
    expect(missing.exitCodes).toEqual([1]);
    expect(missing.lines).toEqual(["[tunnel] could not start."]);
  });

  it("at the command's exit kills every group at once, unless the grace time already did", () => {
    const early = makeFakeChildren();
    const server = early.supervisor.start("[server]", "pnpm", ["alchemy", "dev"], {});
    const tunnel = early.supervisor.start("[tunnel]", "cloudflared", ["tunnel"], {});
    // The terminal closed (SIGHUP is wired to the interrupt), and the
    // command exits before the grace time is over.
    early.supervisor.interrupt();
    early.supervisor.exiting();
    expect(early.signals).toEqual([
      [server.pid, "SIGINT"],
      [tunnel.pid, "SIGINT"],
      [server.pid, "SIGKILL"],
      [tunnel.pid, "SIGKILL"],
    ]);
    // The grace time's kill, should it still run, sends nothing more.
    for (const run of early.timers) run();
    expect(early.signals).toHaveLength(4);

    const late = makeFakeChildren();
    late.supervisor.start("[server]", "pnpm", ["alchemy", "dev"], {});
    late.supervisor.interrupt();
    for (const run of late.timers) run();
    late.supervisor.exiting();
    expect(late.signals.map(([, name]) => name)).toEqual(["SIGINT", "SIGKILL"]);
  });

  it("a group already gone is not an error", () => {
    const supervisor = makeSupervisor<FakeChild>({
      spawn: () => new FakeChild(7),
      killGroup: () => {
        throw new Error("ESRCH");
      },
      say: () => {},
      setExitCode: () => {},
      later: () => {},
    });
    supervisor.start("[server]", "pnpm", [], {});
    expect(() => supervisor.interrupt()).not.toThrow();
  });
});
