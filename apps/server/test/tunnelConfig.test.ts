import { describe, expect, it } from "@effect/vitest";
import {
  hiddenAddress,
  makeLineSplitter,
  readTunnelConfig,
  redactHostname,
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
  - service: http_status:404
`;

describe("the tunnel's config file", () => {
  it("takes the first ingress hostname that forwards to the local Worker", () => {
    expect(readTunnelConfig(config)).toEqual({ ok: true, hostname: "zeke-dev.example.test" });
  });

  it("reads quoted values, comments, CRLF line ends and the service before the hostname", () => {
    const text =
      "ingress:\r\n  - service: \"http://localhost:1337/\" # trailing slash\r\n    hostname: 'Zeke-Dev.Example.Test'\r\n  - service: http_status:404\r\n";
    expect(readTunnelConfig(text)).toEqual({ ok: true, hostname: "zeke-dev.example.test" });
  });

  it("skips entries without a hostname before the first one with it", () => {
    const text = `ingress:
  - service: http_status:404
  - hostname: other.example.test
    service: http://localhost:1337
`;
    expect(readTunnelConfig(text)).toEqual({ ok: true, hostname: "other.example.test" });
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
      redactHostname(
        "Serving https://zeke-dev.example.test and ZEKE-DEV.EXAMPLE.TEST.",
        "zeke-dev.example.test",
      ),
    ).toBe(`Serving https://${hiddenAddress} and ${hiddenAddress}.`);
  });

  it("is redacted even when a chunk splits it, since output is relayed by whole lines", () => {
    const lines = makeLineSplitter("zeke-dev.example.test");
    const out = [
      ...lines.push("first line\nconnected to https://zeke-dev.exa"),
      ...lines.push("mple.test now\nlast"),
      ...lines.flush(),
    ];
    expect(out).toEqual(["first line", `connected to https://${hiddenAddress} now`, "last"]);
  });

  it("lets a line that never ends out in parts, never splitting the address unredacted", () => {
    const hostname = "zeke-dev.example.test";
    const lines = makeLineSplitter(hostname, 64);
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
    expect(joined).toBe(redactHostname(text, hostname));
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
