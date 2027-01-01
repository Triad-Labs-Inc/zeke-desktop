import { describe, expect, it } from "vitest";
import {
  isRefusedEnvironmentName,
  type LocalServerFacts,
  localServerIdentity,
  mayKeepEnvironmentValue,
  plainName,
  readCommand,
  readLocalServer,
  shownArguments,
} from "../src/localServerRules.ts";

const read = (line: string) => {
  const [command = "", ...args] = line.split(" ");
  return readCommand(command, args);
};
const reasonOf = (line: string) => {
  const result = read(line);
  return result.ok ? "runs" : result.refusal.reason;
};
const digest = `sha256:${"0a".repeat(32)}`;

describe("packages", () => {
  it.each([
    ["npx -y server@1.2.3 --stdio", "server", "1.2.3"],
    ["npx @scope/server@1.2.3-beta.1 /data", "@scope/server", "1.2.3-beta.1"],
    ["npx --yes --package=@scope/server@1.2.3 -- serve --port 1", "@scope/server", "1.2.3"],
    ["npx -p server@1.2.3 serve", "server", "1.2.3"],
    ["npm exec --package server@1.2.3 -- serve --port 1", "server", "1.2.3"],
    ["npm x server@1.2.3 -- --port 1", "server", "1.2.3"],
    ["pnpm dlx server@1.2.3", "server", "1.2.3"],
    ["pnpm dlx --package=server@1.2.3 serve", "server", "1.2.3"],
    ["yarn dlx -p server@1.2.3 serve", "server", "1.2.3"],
    ["bunx server@1.2.3", "server", "1.2.3"],
    ["bun x --bun server@1.2.3", "server", "1.2.3"],
    ["uvx server==1.2.3", "server", "1.2.3"],
    ["uvx server@1.2", "server", "1.2"],
    ["uvx --python 3.12 --from server[cli]==1.2.3 serve", "server[cli]", "1.2.3"],
    ["uv tool run server==1.2.3rc1", "server", "1.2.3rc1"],
    ["pipx run --spec server==1.2.3 serve", "server", "1.2.3"],
    [`docker run -i --rm -e TOKEN example/server@${digest} stdio`, "example/server", digest],
    [
      `docker container run --env=TOKEN ghcr.io/example/server:1@${digest}`,
      "ghcr.io/example/server:1",
      digest,
    ],
  ])("reads the version in %s", (line, name, version) => {
    expect(read(line)).toMatchObject({ ok: true, packages: [{ name, version }] });
  });

  it.each([
    "npx server",
    "npx -y server@latest",
    "npx server@1",
    "npx server@1.2",
    "npx server@^1.2.3",
    "npx server@~1.2.3",
    "npx server@>=1.2.3",
    "npx server@1.x",
    "npx server@next",
    "npx @scope/server",
    "npx @scope/server@latest",
    "npx --package=server serve",
    "npx -p server@1.2.3 -p other serve",
    "npx someone/server",
    "npx github:someone/server",
    "npx https://example.com/server.tgz",
    "npx other@npm:server@1.2.3",
    "npx ./server",
    "npm exec -- server",
    "pnpm dlx server",
    "pnpx server@latest",
    "yarn dlx server",
    "bunx server",
    "bun x server@latest",
    "uvx server",
    "uvx server@latest",
    "uvx server>=1.2",
    "uvx server==1.*",
    "uvx --from server serve",
    "uvx --from git+https://example.com/server serve",
    "uvx --from server==1.2.3 --with other serve",
    "pipx run server",
    "pipx run --spec server~=1.2 serve",
    "docker run server",
    "docker run -i example/server:latest",
    "docker run -i example/server:1.2.3",
    "podman run example/server@sha256:12",
    "/usr/local/bin/npx server",
    "/usr/lib/npm/bin/npx-cli.js server",
    "pnpm.js dlx server",
    "pnpm.cjs dlx server",
  ])("blocks %s, which can change by itself", (line) => {
    expect(reasonOf(line)).toBe("unpinned_package");
  });

  it.each([
    "npx",
    "npx -y",
    "npx --registry=https://example.com server@1.2.3",
    "npx --prefix ./x server@1.2.3",
    // npm takes this one for itself, and runs the other package.
    "npm exec server@1.2.3 --package=other",
    "npm start",
    "npm run serve",
    "npm install server@1.2.3",
    "pnpm serve",
    "pnpm exec serve",
    "yarn serve",
    "bun run serve",
    "bun serve",
    "uv run server.py",
    "uvx --index-url https://example.com server==1.2.3",
    "uvx --python ./evil server==1.2.3",
    "uvx --from server==1.2.3 other@latest",
    "npx -p server@1.2.3 ./evil.sh",
    "pipx install server==1.2.3",
    "docker compose up",
    `docker run --privileged example/server@${digest}`,
    `docker run -d example/server@${digest}`,
    `docker run --entrypoint sh example/server@${digest}`,
  ])("refuses %s, which can't be read for certain", (line) => {
    expect(reasonOf(line)).toBe("unreadable");
  });

  it("takes no value of a variable in the command line", () => {
    expect(read(`docker run -e TOKEN=abc example/server@${digest}`)).toEqual({
      ok: false,
      refusal: { reason: "environment_value", name: "TOKEN" },
    });
  });
});

describe("shells and code in the command line", () => {
  it.each([
    "sh -c ls",
    "bash -lc ls",
    "/bin/BASH -c ls",
    "zsh -ic ls",
    "bash",
    "sh -s",
    "fish -c ls",
    "cmd /c dir",
    "cmd.exe /C dir",
    "powershell -Command ls",
    "pwsh -EncodedCommand AAAA",
    "osascript -e beep",
    "npx -c ls",
    "npx --call=ls",
    "npx -p server@1.2.3 sh -c ls",
    "npm exec -c ls",
    "pnpm dlx -c ls",
    "uvx --from server==1.2.3 bash -c ls",
    `docker run -i example/server@${digest} sh -c ls`,
    "sh -- -",
    "bash -eu -- -",
    "bash -- +x",
    "rbash -c ls",
    "rksh -c ls",
    "rzsh -c ls",
  ])("refuses the shell in %s", (line) => {
    expect(reasonOf(line)).toBe("shell");
  });

  it.each([
    "node -e 1",
    "node --eval=1",
    "node -p 1",
    "node --no-warnings -e 1",
    "nodejs -e 1",
    "python -c 1",
    "python3.12 -c1",
    "/usr/bin/python3 -u -c 1",
    "ruby -e 1",
    "perl -e1",
    "php -r 1",
    "bun -e 1",
    "npx tsx@4.0.0 -e 1",
    "uvx python@3.12 -c 1",
    `docker run example/server@${digest} node -e 1`,
    "python3.13t -c 1",
    "luajit -e 1",
  ])("refuses the code in %s", (line) => {
    expect(reasonOf(line)).toBe("inline_code");
  });

  it.each([
    "env node server.js",
    "env TOKEN=1 sh -c ls",
    "/usr/bin/env -S bash -c ls",
    "sudo node server.js",
    "nohup node server.js",
    "timeout 5 sh -c ls",
    "xargs sh",
    "busybox sh -c ls",
    "npx env@1.0.0 sh -c ls",
    "deno run server.ts",
    "make serve",
    `docker run example/server@${digest} env sh -c ls`,
    "corepack.js pnpm dlx server",
  ])("refuses %s, which only starts another", (line) => {
    expect(reasonOf(line)).toBe("wrapper");
  });

  it.each([
    "node",
    "node -",
    "node -r ./hook.js server.js",
    "node --import=./hook.js server.js",
    "node --unknown server.js",
    "python -m server",
    "python",
    "bash --norc -c ls",
    "bash --rcfile x server.sh",
    "java -javaagent:x.jar -jar server.jar",
    "java -jar @options",
    "java21 -javaagent:x.jar -jar server.jar",
    "javaw @options",
    "node -- -",
    "python3 -- -",
    `docker run example/server@${digest} bash -l -c ls`,
    `docker run example/server@${digest} node -r ./hook.js server.js`,
    `docker run example/server@${digest} python -m server`,
  ])("refuses %s, as it may load what nobody saw", (line) => {
    expect(reasonOf(line)).toBe("unreadable");
  });

  it.each([
    ["node server.js -e 1", "server.js"],
    ["node --no-warnings -- ./dist/server.js", "./dist/server.js"],
    ["python3 -u server.py -c x", "server.py"],
    ["bash -eu start.sh", "start.sh"],
    ["tsx server.ts", "server.ts"],
    ["npx tsx@4.0.0 server.ts", "server.ts"],
    ["bun run ./server.ts", "./server.ts"],
    ["java -jar server.jar", "server.jar"],
    ["javaw.exe -jar server.jar", "server.jar"],
    ["java21 -jar server.jar", "server.jar"],
  ])("finds the script in %s", (line, script) => {
    expect(read(line)).toMatchObject({ ok: true, scripts: [script] });
  });

  it("says when it knows nothing about a program", () => {
    expect(read("./server --stdio")).toEqual({
      ok: true,
      scripts: [],
      packages: [],
      isKnownProgram: false,
    });
    expect(readCommand("server", ["a\0b"]).ok).toBe(false);
  });
});

describe("variables and the folder", () => {
  it.each([
    "NODE_OPTIONS",
    "node_options",
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "DYLD_INSERT_LIBRARIES",
    "PYTHONPATH",
    "TS_NODE_COMPILER_OPTIONS",
    "LUA_PATH_5_4",
    "LUA_INIT_5_4",
    "FPATH",
    "__proto__",
    "PYTHONSTARTUP",
    "RUBYOPT",
    "PERL5LIB",
    "BASH_ENV",
    "JAVA_TOOL_OPTIONS",
    "npm_config_registry",
    "UV_INDEX_URL",
    "PIP_INDEX_URL",
    "GIT_SSH_COMMAND",
    "ELECTRON_RUN_AS_NODE",
    "Electron_Run_As_Node",
    "PATH",
    "HOME",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "GITHUB_TOKEN",
  ])("refuses %s", (name) => {
    expect(isRefusedEnvironmentName(name)).toBe(true);
    const server = {
      _tag: "local" as const,
      command: "./server",
      args: [],
      folder: "/",
      environmentNames: ["OK", name],
    };
    expect(readLocalServer(server)).toEqual({
      ok: false,
      refusal: { reason: "environment_name", name },
    });
  });

  it("keeps no value for GitHub or an agent's provider, which may still be named", () => {
    for (const name of ["GITHUB_PERSONAL_ACCESS_TOKEN", "OPENAI_API_KEY"]) {
      expect(isRefusedEnvironmentName(name)).toBe(false);
      expect(mayKeepEnvironmentValue(name)).toBe(false);
    }
    expect(mayKeepEnvironmentValue("FERNHILL_API_KEY")).toBe(true);
    expect(mayKeepEnvironmentValue("NODE_OPTIONS")).toBe(false);
  });

  it("wants a whole path for the folder", () => {
    const server = {
      _tag: "local" as const,
      command: "./server",
      args: [],
      folder: "work",
      environmentNames: [],
    };
    expect(readLocalServer(server)).toMatchObject({ refusal: { reason: "folder_not_absolute" } });
    expect(readLocalServer({ ...server, folder: "/work" }).ok).toBe(true);
  });
});

describe("what a yes is for", () => {
  const facts: LocalServerFacts = {
    files: [
      { role: "program", path: "/bin/tool", realPath: "/opt/tool", sha256: "a" },
      { role: "script", path: "/work/a b.js", realPath: "/work/a b.js", sha256: "b" },
    ],
    args: ["a b.js", "it's", "\u202egnp.exe", "--flag"],
    folder: "/work",
    environmentNames: ["B", "A"],
    packages: [],
  };

  it("shows its arguments with nothing hidden", () => {
    expect(shownArguments(facts.args)).toBe(
      String.raw`'a b.js' 'it'\''s' '\u{202e}gnp.exe' --flag`,
    );
  });

  it.each([
    [" Design\n\ttokens ", "Design tokens"],
    ["Tok\u202eens\u200b\u2066", "Tokens"],
    ["\u200b \u3164", ""],
    ["Señal 東京 🎨", "Señal 東京 🎨"],
  ])("has a name on one line, with nothing hidden (case %#)", (given, name) => {
    expect(plainName(given)).toBe(name);
  });

  it("does not depend on the order or number of the names", () => {
    expect(localServerIdentity({ ...facts, environmentNames: ["A", "B", "A"] })).toBe(
      localServerIdentity(facts),
    );
  });
});
