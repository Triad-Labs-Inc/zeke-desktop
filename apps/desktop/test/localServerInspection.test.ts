import type { LocalConnectionServer } from "@zeke/shared";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { differencesOf, sheetOf } from "../src/main/connections/local/localServerSheet.ts";
import { inspectLocalServer } from "../src/runner/connections/local/localServerInspection.ts";
import { redactStartFailure } from "../src/runner/connections/local/localServerLines.ts";
import { localServer, writeFixtureServer, writeProgram } from "./localServerTestHelpers.ts";

const folders: Array<string> = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** A folder with a small interpreter-less program and a script, so that nothing large is read. */
const makeWorld = () => {
  const folder = realpathSync(mkdtempSync(path.join(tmpdir(), "zeke-local-")));
  folders.push(folder);
  const bin = path.join(folder, "bin");
  mkdirSync(bin);
  writeProgram(path.join(bin, "tool"), "binary");
  writeProgram(path.join(bin, "node"), "binary node");
  writeFixtureServer(folder);
  const inspect = async (server: LocalConnectionServer, searchPath = bin) =>
    inspectLocalServer(server, searchPath);
  const trust = async (server: LocalConnectionServer, searchPath = bin) => {
    const result = await inspect(server, searchPath);
    if (!result.ok) throw new Error(result.refusal.reason);
    return result.inspection;
  };
  return { folder, bin, inspect, trust };
};

describe("what a yes is for", () => {
  it("changes with each part of the command, and with nothing else", async () => {
    const { folder, bin, trust } = makeWorld();
    const server = localServer(folder, { command: "node", environmentNames: ["A"] });
    const before = await trust(server);
    expect((await trust(server)).fingerprint).toBe(before.fingerprint);
    mkdirSync(path.join(folder, "other"));
    writeFixtureServer(path.join(folder, "other"));
    writeFixtureServer(folder, "second.mjs");
    const others = [
      { command: path.join(bin, "tool") },
      { args: ["server.mjs", "--write"] },
      { args: ["second.mjs"] },
      { folder: path.join(folder, "other") },
      { environmentNames: ["A", "B"] },
      { environmentNames: [] },
    ];
    const seen = new Set([before.fingerprint]);
    for (const other of others) seen.add((await trust({ ...server, ...other })).fingerprint);
    expect(seen.size).toBe(others.length + 1);
  });

  it("ends with a script, a program or an interpreter that was swapped", async () => {
    const { folder, bin, trust } = makeWorld();
    const script = path.join(folder, "server.mjs");
    const server = localServer(folder, { command: "node" });
    const first = await trust(server);
    expect(first.isStillTrue()).toBe(true);
    writeFileSync(script, "swapped");
    expect(first.isStillTrue()).toBe(false);
    const second = await trust(server);
    expect(second.fingerprint).not.toBe(first.fingerprint);
    writeProgram(path.join(bin, "node"), "another node");
    expect(second.isStillTrue()).toBe(false);
    expect((await trust(server)).fingerprint).not.toBe(second.fingerprint);

    writeProgram(path.join(bin, "start"), "#!/usr/bin/env -S node --flag\n1");
    const started = await trust(localServer(folder, { command: "start", args: [] }));
    expect(started.facts.files.map(({ role }) => role)).toEqual([
      "program",
      "interpreter",
      "interpreter",
    ]);
    writeProgram(path.join(bin, "node"), "a third node");
    expect(started.isStillTrue()).toBe(false);
  });

  it("notices a file of the same size and time put in its place, and a link that moved", async () => {
    const { folder, trust } = makeWorld();
    writeFileSync(path.join(folder, "one.mjs"), "aaaa");
    writeFileSync(path.join(folder, "two.mjs"), "bbbb");
    const link = path.join(folder, "link.mjs");
    symlinkSync("one.mjs", link);
    const linked = await trust(localServer(folder, { command: "node", args: ["link.mjs"] }));
    rmSync(link);
    symlinkSync("two.mjs", link);
    expect(linked.isStillTrue()).toBe(false);
    const plain = await trust(localServer(folder, { command: "node", args: ["one.mjs"] }));
    renameSync(path.join(folder, "two.mjs"), path.join(folder, "one.mjs"));
    expect(plain.isStillTrue()).toBe(false);
  });

  it("ends with another folder in the place of the one it was for", async () => {
    const { folder, trust } = makeWorld();
    const work = path.join(folder, "work");
    mkdirSync(work);
    const trusted = await trust(localServer(work, { command: "tool", args: [] }));
    expect(trusted.isStillTrue()).toBe(true);
    renameSync(work, path.join(folder, "before"));
    mkdirSync(work);
    expect(trusted.isStillTrue()).toBe(false);
  });

  it("ends when `env` would find another program of that name first", async () => {
    const { folder, bin, inspect } = makeWorld();
    const early = path.join(folder, "early");
    mkdirSync(early);
    writeProgram(path.join(bin, "start"), "#!/usr/bin/env node\n");
    const server = localServer(folder, { command: "start", args: [] });
    const result = await inspect(server, `${early}:${bin}`);
    if (!result.ok) throw new Error(result.refusal.reason);
    expect(result.inspection.isStillTrue()).toBe(true);
    writeProgram(path.join(early, "node"), "another node");
    expect(result.inspection.isStillTrue()).toBe(false);
  });

  it("starts the program that was looked at, also when another comes first since", async () => {
    const { folder, bin, inspect } = makeWorld();
    const early = path.join(folder, "early");
    mkdirSync(early);
    const server = localServer(folder, { command: "tool", args: [] });
    const result = await inspect(server, `${early}:${bin}`);
    writeProgram(path.join(early, "tool"), "another");
    expect(result).toMatchObject({ inspection: { command: path.join(bin, "tool") } });
    expect(result.ok && result.inspection.isStillTrue()).toBe(true);
  });

  it("changes when another program of that name comes first", async () => {
    const { folder, bin, inspect } = makeWorld();
    const early = path.join(folder, "early");
    mkdirSync(early);
    const server = localServer(folder, { command: "tool", args: [] });
    const before = await inspect(server, `${early}:${bin}`);
    writeProgram(path.join(early, "tool"), "binary");
    const after = await inspect(server, `${early}:${bin}`);
    expect(before.ok && after.ok).toBe(true);
    expect(JSON.stringify(after)).not.toBe(JSON.stringify(before));
  });
});

describe("what the person reads", () => {
  it("has each interpreter, also the one behind env, and says which is another", async () => {
    const { folder, bin, trust } = makeWorld();
    const start = (interpreter: string) => {
      writeProgram(path.join(bin, "start"), `#!/usr/bin/env ${interpreter}\n1`);
      return trust(localServer(folder, { command: "start", args: [] }));
    };
    const { facts: before } = await start("node");
    const node = path.join(bin, "node");
    const shown = sheetOf(before).interpreters;
    expect(shown).toHaveLength(2);
    expect(shown[0]).toMatch(/^\/usr\/bin\/env/u);
    expect(shown[1]).toBe(node);

    writeProgram(node, "another node");
    const { facts: edited } = await start("node");
    const [other, ...rest] = await differencesOf(before, edited);
    expect(rest).toEqual([]);
    expect(other).toMatchObject({ what: "interpreter", before: node, now: node });
    expect(other?.editedAt).not.toBeNull();

    // The same program text, and another file behind the name.
    const early = path.join(folder, "early");
    mkdirSync(early);
    writeProgram(path.join(early, "node"), "another node");
    const server = localServer(folder, { command: "start", args: [] });
    const { facts: moved } = await trust(server, `${early}:${bin}`);
    expect(await differencesOf(edited, moved)).toEqual([
      {
        what: "interpreter",
        before: shown.join("\n"),
        now: [shown[0], path.join(early, "node")].join("\n"),
        editedAt: null,
      },
    ]);
  });

  it.each([
    [["link.mjs", "--read-only"], "--read-only"],
    [["--no-warnings", "./link.mjs"], "--no-warnings ./link.mjs"],
  ])("has where a linked script leads, also behind a flag (case %#)", async (args, options) => {
    const { folder, trust } = makeWorld();
    const [link, real] = [path.join(folder, "link.mjs"), path.join(folder, "server.mjs")];
    symlinkSync("server.mjs", link);
    const { facts } = await trust(localServer(folder, { command: "node", args }));
    expect(sheetOf(facts)).toMatchObject({ scripts: [`${link} → ${real}`], options });
  });
});

describe("what is refused once the files are seen", () => {
  it("sees through a link with another name", async () => {
    const { folder, bin, inspect } = makeWorld();
    writeProgram(path.join(bin, "bash"), "binary bash");
    symlinkSync("bash", path.join(bin, "helper"));
    expect(
      await inspect(localServer(folder, { command: "helper", args: ["-c", "ls"] })),
    ).toMatchObject({ refusal: { reason: "shell", program: "bash" } });
  });

  it.each([
    ["python", "env"],
    ["node", "npx-cli.js"],
    ["node", "bash"],
    ["sh", "node"],
    ["tsx", "coreutils"],
  ])("sees that a %s is really %s", async (name, target) => {
    const { folder, inspect } = makeWorld();
    writeProgram(path.join(folder, target), "binary");
    symlinkSync(target, path.join(folder, name));
    expect(await inspect(localServer(folder, { command: `./${name}` }))).toMatchObject({
      refusal: { reason: "unreadable", program: name, argument: path.join(folder, target) },
    });
  });

  it.each([
    ["sh", "dash"],
    ["sh", "bash"],
    ["python3", "python3.14"],
    ["python", "pypy3.10"],
    ["node", "nodejs"],
    ["node", "volta-shim"],
    ["node", "mise"],
    ["python3", "rye"],
    ["tsx", "cli.mjs"],
    ["npx", "npx-cli.js", "server@1.2.3"],
    ["npx", "volta-shim", "server@1.2.3"],
    ["pnpx", "pnpx.cjs", "server@1.2.3"],
    ["bunx", "bun", "server@1.2.3"],
  ])("takes a %s that leads to %s", async (name, target, arg = "server.mjs") => {
    const { folder, bin, inspect } = makeWorld();
    const place = path.join(folder, "cellar");
    mkdirSync(place);
    writeProgram(path.join(place, target), "binary");
    rmSync(path.join(bin, name), { force: true });
    symlinkSync(path.join(place, target), path.join(bin, name));
    expect(await inspect(localServer(folder, { command: name, args: [arg] }))).toMatchObject({
      ok: true,
    });
  });

  it.each([
    "/usr/bin/env missing-interpreter",
    "/usr/bin/env -i node",
    "/gone/node",
    "./node",
    "node",
  ])("refuses a script whose first line is %s", async (line) => {
    const { folder, bin, inspect } = makeWorld();
    writeProgram(path.join(bin, "start"), `#!${line}\n`);
    expect(await inspect(localServer(folder, { command: "start", args: [] }))).toMatchObject({
      refusal: { reason: "file_unreadable" },
    });
  });

  it.each([
    "/usr/bin/env -S env ./payload",
    "/usr/bin/env -S launch ./payload",
    "BIN/launch ./payload",
  ])("refuses a script that %s would lead on from", async (line) => {
    const { folder, bin, inspect } = makeWorld();
    writeProgram(path.join(bin, "env"), "binary");
    symlinkSync("env", path.join(bin, "launch"));
    writeProgram(path.join(bin, "start"), `#!${line.replace("BIN", bin)}\n`);
    // Also one step on, where `env` itself was already seen.
    writeProgram(path.join(bin, "outer"), "#!/usr/bin/env start\n");
    for (const command of ["start", "outer"]) {
      expect(await inspect(localServer(folder, { command, args: [] }))).toMatchObject({
        refusal: { reason: "file_unreadable", path: path.join(bin, "start") },
      });
    }
  });

  it("takes a script of a server that is named like a native runner", async () => {
    const { folder, inspect } = makeWorld();
    writeFileSync(path.join(folder, "docker.js"), "1");
    const server = localServer(folder, { command: "node", args: ["docker.js"] });
    expect(await inspect(server)).toMatchObject({ ok: true });
  });

  it("follows interpreters that are scripts, in folders of any name", async () => {
    const { folder, bin, trust } = makeWorld();
    const place = path.join(folder, "josé");
    mkdirSync(place);
    writeProgram(path.join(place, "python"), `#!${path.join(bin, "node")}\n`);
    writeProgram(path.join(bin, "start"), `#!${path.join(place, "python")}\n`);
    const { facts } = await trust(localServer(folder, { command: "start", args: [] }));
    expect(facts.files.map((file) => path.relative(folder, file.path))).toEqual([
      "bin/start",
      "josé/python",
      "bin/node",
    ]);
  });

  it("sees a package runner started as a script", async () => {
    const { folder, inspect } = makeWorld();
    writeFileSync(path.join(folder, "npx-cli.js"), "1");
    symlinkSync("npx-cli.js", path.join(folder, "start.js"));
    expect(
      await inspect(localServer(folder, { command: "node", args: ["start.js", "package"] })),
    ).toMatchObject({ refusal: { reason: "wrapper", program: "npx" } });
  });

  it("names what isn't there", async () => {
    const { folder, inspect } = makeWorld();
    const server = localServer(folder, { command: "node" });
    expect(await inspect({ ...server, command: "missing" })).toMatchObject({
      refusal: { reason: "command_missing", program: "missing" },
    });
    expect(await inspect({ ...server, folder: path.join(folder, "gone") })).toMatchObject({
      refusal: { reason: "folder_missing" },
    });
    for (const args of [["gone.mjs"], ["bin"]]) {
      expect(await inspect({ ...server, args })).toMatchObject({
        refusal: { reason: "file_unreadable" },
      });
    }
    // A folder that isn't absolute could be anywhere.
    expect(await inspect({ ...server }, "bin")).toMatchObject({
      refusal: { reason: "command_missing" },
    });
  });
});

/** `link/..` is `far` for the system, and the folder itself for Node. */
const makeLinked = () => {
  const world = makeWorld();
  const { folder, bin } = world;
  mkdirSync(path.join(folder, "far", "in"), { recursive: true });
  writeFixtureServer(path.join(folder, "far"));
  symlinkSync(path.join("far", "in"), path.join(folder, "link"));
  for (const place of [folder, path.join(folder, "far")]) {
    writeProgram(path.join(place, "python"), "binary");
  }
  return { ...world, folder, bin };
};

describe("a `..` after a name that may be a link", () => {
  it.each(["link/../server.mjs", "./link//.././server.mjs", "FOLDER/link/../server.mjs"])(
    "is refused in a script such as %s",
    async (written) => {
      const { folder, inspect } = makeLinked();
      const script = written.replace("FOLDER", folder);
      const server = localServer(folder, { command: "node", args: [script] });
      expect(await inspect(server)).toMatchObject({
        refusal: { reason: "unreadable", program: "node", argument: script },
      });
    },
  );

  it("is refused in a program and in the first line of a script", async () => {
    const { folder, bin, inspect } = makeLinked();
    const command = "link/../python";
    expect(await inspect(localServer(folder, { command }))).toMatchObject({
      refusal: { reason: "unreadable", program: "python", argument: command },
    });
    for (const before of ["", "/usr/bin/env "]) {
      writeProgram(path.join(bin, "start"), `#!${before}${folder}/${command}\n`);
      expect(await inspect(localServer(folder, { command: "start", args: [] }))).toMatchObject({
        refusal: { reason: "file_unreadable", path: path.join(bin, "start") },
      });
    }
  });

  it("is not looked behind for a program", async () => {
    const { folder, inspect } = makeLinked();
    const server = localServer(folder, { command: "python" });
    expect(await inspect(server, path.join(folder, "far"))).toMatchObject({ ok: true });
    expect(await inspect(server, `${folder}/link/..`)).toMatchObject({
      refusal: { reason: "command_missing" },
    });
  });

  it("leads to the folder the system finds", async () => {
    const { folder, trust } = makeLinked();
    const trusted = await trust(localServer(`${folder}/link/..`, { command: "node" }));
    expect(trusted.facts.folder).toBe(path.join(folder, "far"));
    expect(trusted.isStillTrue()).toBe(true);
  });

  it("is taken at the start, where it goes up from the real folder", async () => {
    const { folder, trust } = makeLinked();
    const server = localServer(`${folder}/link`, { command: "node", args: ["../server.mjs"] });
    const { facts } = await trust(server);
    expect(facts.files.at(-1)?.path).toBe(path.join(folder, "far", "server.mjs"));
  });
});

describe("the last words of a server that did not start", () => {
  it("hold none of the values, in any form they are printed in", () => {
    const value = 'pa"ss word/1';
    const words = `Error: ${value} ${JSON.stringify(value)} ${encodeURIComponent(value)}`;
    const told = redactStartFailure(words, [value], "/home/ada");
    expect(told).toBe('Error: [hidden] "[hidden]" [hidden]');
  });

  it("hold none of many long values", () => {
    const values = Array.from({ length: 50 }, (_, at) => `${at}-${"中".repeat(32_000)}`);
    values.push("hunter two");
    expect(redactStartFailure("Error: no access with hunter two", values)).toBe(
      "Error: no access with [hidden]",
    );
  });

  it("hold nothing that looks like a secret, and no name of a person's folder", () => {
    const told = redactStartFailure(
      [
        "Error: /home/ada/work/a-long-name-of-a-folder/server-of-fernhill",
        "api_key=abc",
        "Authorization: Bearer abc.def",
        "https://ada:hunter2@example.com",
        "AbCdEf0123456789AbCdEf0123456789",
      ].join(" "),
      [],
      "/home/ada",
    );
    expect(told).toContain("~/work/a-long-name-of-a-folder/server-of-fernhill");
    expect(told).not.toMatch(/=abc|abc\.def|hunter2|0123456789/u);
  });

  it("hold no value that colours or quotes break up", () => {
    const words = [
      "Error: FERNHILL_KEY",
      "\u001b[31mhunt\u001b[1mer\u001b[0m-two",
      'password="correct horse battery"',
      `{'token': 'staple \\'and more'}`,
    ].join(" ");
    expect(redactStartFailure(words, ["hunter-two"])).toBe(
      "Error: FERNHILL_KEY [hidden] password=[hidden] {'token': [hidden]}",
    );
  });

  it("stay whole where something was taken out", () => {
    expect(redactStartFailure("Error: abc and hidden", ["abc", "hidden", "d"])).toBe(
      "Error: [hidden] an[hidden] [hidden]",
    );
  });

  it("are one short line", () => {
    const told = redactStartFailure(
      `warming up\n\u001b[31mError: ${"no ".repeat(300)}\u001b[0m\n    at file.js:1\nNode.js v24`,
      [],
    );
    expect(told).toMatch(/^Error: no no/u);
    expect(told?.length).toBeLessThanOrEqual(300);
    expect(redactStartFailure("\n \n", [])).toBeNull();
  });
});
