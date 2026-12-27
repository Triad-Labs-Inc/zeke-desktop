import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { evaluateShellCommandPolicy } from "../src/runner/adapters/shellCommandPolicy.ts";
import { cleanupTempDirs, makeTempDir } from "./studioRunnerTestHelpers.ts";

afterEach(() => {
  cleanupTempDirs();
});

const makeWorkspace = () => {
  const studioRoot = makeTempDir("zeke-shell-policy-");
  const scopeDir = path.join(studioRoot, "accounts", "acc-1", "workspaces", "ws-1");
  const workDir = path.join(scopeDir, "chats", "chat-1", "work");
  const libraryDir = path.join(scopeDir, "library");
  const importsDir = path.join(scopeDir, "imports");
  const sqliteFile = path.join(scopeDir, "studio.sqlite");
  const readOnlyRepo = path.join(makeTempDir("zeke-shell-readonly-"), "other-repo");
  for (const dir of [workDir, libraryDir, importsDir, readOnlyRepo]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(sqliteFile, "");
  return {
    studioRoot,
    scopeDir,
    workDir,
    libraryDir,
    importsDir,
    sqliteFile,
    readOnlyRepo,
    protectedRoots: [studioRoot, libraryDir, importsDir, sqliteFile],
    readOnlyRoots: [readOnlyRepo],
  };
};

describe("evaluateShellCommandPolicy (shared across Claude Code, Antigravity, OpenCode, Pi)", () => {
  it("auto-allows normal inspectable commands in full_access even with active protectedRoots", () => {
    const ws = makeWorkspace();
    for (const command of [
      "git clone https://github.com/org/repo.git",
      "swift build",
      "make app-adhoc",
      "open ./build/Demo.app",
      "mkdir -p ~/.freefall && cp config.json ~/.freefall/",
      "pnpm test",
      "npm run dev",
    ]) {
      const result = evaluateShellCommandPolicy({
        toolCall: { title: "bash", rawInput: { command } },
        mode: "full_access",
        workDir: ws.workDir,
        protectedRoots: ws.protectedRoots,
        readOnlyRoots: ws.readOnlyRoots,
      });
      expect(result).toEqual({ decision: "allow", commandText: command });
    }
  });

  it("hard-denies commands referencing or enclosing protectedRoots in ALL modes", () => {
    const ws = makeWorkspace();
    const escapeLink = path.join(ws.workDir, "escape-lib");
    symlinkSync(ws.libraryDir, escapeLink);

    for (const mode of ["supervised", "allow_edits", "auto", "full_access"] as const) {
      for (const command of [
        `cat "${path.join(ws.libraryDir, "secret.md")}"`,
        `rm -rf "${ws.importsDir}"`,
        `sqlite3 "${ws.sqliteFile}" .tables`,
        "cat escape-lib/secret.md",
        `ls "${ws.scopeDir}"`,
      ]) {
        const result = evaluateShellCommandPolicy({
          toolCall: { title: "bash", rawInput: { command } },
          mode,
          workDir: ws.workDir,
          protectedRoots: ws.protectedRoots,
          readOnlyRoots: ws.readOnlyRoots,
        });
        expect(result.decision).toBe("deny");
      }
    }
  });

  it("prompts below full_access on readOnlyRoots, uninspectable commands, and wildcard/shell evasions", () => {
    const ws = makeWorkspace();

    const readOnlyTouch = evaluateShellCommandPolicy({
      toolCall: { title: "bash", rawInput: { command: `touch "${ws.readOnlyRepo}/file.ts"` } },
      mode: "allow_edits",
      workDir: ws.workDir,
      protectedRoots: ws.protectedRoots,
      readOnlyRoots: ws.readOnlyRoots,
    });
    expect(readOnlyTouch).toEqual({
      decision: "prompt",
      reason: "read_only_root",
      commandText: `touch "${ws.readOnlyRepo}/file.ts"`,
    });

    const emptyCommand = evaluateShellCommandPolicy({
      toolCall: { title: "bash", rawInput: {} },
      mode: "allow_edits",
      workDir: ws.workDir,
      protectedRoots: ws.protectedRoots,
      readOnlyRoots: ws.readOnlyRoots,
    });
    expect(emptyCommand).toEqual({
      decision: "prompt",
      reason: "uninspectable_command",
      commandText: "",
    });

    for (const hardDenied of [`tar xf a.tar -C${ws.libraryDir}`, "rm -rf /*"]) {
      const result = evaluateShellCommandPolicy({
        toolCall: { title: "bash", rawInput: { command: hardDenied } },
        mode: "allow_edits",
        workDir: ws.workDir,
        protectedRoots: ws.protectedRoots,
        readOnlyRoots: ws.readOnlyRoots,
      });
      expect({ hardDenied, decision: result.decision }).toEqual({
        hardDenied,
        decision: "deny",
      });
    }

    const readOnlyParentCd = evaluateShellCommandPolicy({
      toolCall: {
        title: "bash",
        rawInput: { command: `cd "${path.dirname(ws.readOnlyRepo)}" && ls` },
      },
      mode: "allow_edits",
      workDir: ws.workDir,
      protectedRoots: ws.protectedRoots,
      readOnlyRoots: ws.readOnlyRoots,
    });
    expect(readOnlyParentCd).toEqual({
      decision: "prompt",
      reason: "read_only_root",
      commandText: `cd "${path.dirname(ws.readOnlyRepo)}" && ls`,
    });

    for (const evasion of [
      `rm -rf ${path.dirname(ws.studioRoot)}/*/accounts`,
      `rm -rf ${path.dirname(ws.readOnlyRepo)}/{other-repo,tmp}`,
    ]) {
      const result = evaluateShellCommandPolicy({
        toolCall: { title: "bash", rawInput: { command: evasion } },
        mode: "allow_edits",
        workDir: ws.workDir,
        protectedRoots: ws.protectedRoots,
        readOnlyRoots: ws.readOnlyRoots,
      });
      expect(result).toEqual({
        decision: "prompt",
        reason: "may_reach_guarded_root",
        commandText: evasion,
      });
    }
  });

  it("preserves worktree extraWritableRoots (.git inside read-only main repo) while guarding the rest of readOnlyRoots", () => {
    const ws = makeWorkspace();
    const gitCommonDir = path.join(ws.readOnlyRepo, ".git");
    mkdirSync(gitCommonDir, { recursive: true });

    const gitDirCmd = evaluateShellCommandPolicy({
      toolCall: { title: "bash", rawInput: { command: `git --git-dir "${gitCommonDir}" status` } },
      mode: "allow_edits",
      workDir: ws.workDir,
      protectedRoots: ws.protectedRoots,
      readOnlyRoots: [ws.readOnlyRepo],
      extraWritableRoots: [gitCommonDir],
    });
    expect(gitDirCmd).toMatchObject({ reason: "mode_requires_approval" });

    const siblingTouch = evaluateShellCommandPolicy({
      toolCall: {
        title: "bash",
        rawInput: { command: `touch "${path.join(ws.readOnlyRepo, "hacked.txt")}"` },
      },
      mode: "allow_edits",
      workDir: ws.workDir,
      protectedRoots: ws.protectedRoots,
      readOnlyRoots: [ws.readOnlyRepo],
      extraWritableRoots: [gitCommonDir],
    });
    expect(siblingTouch.decision).toBe("prompt");

    const dotdotEscape = evaluateShellCommandPolicy({
      toolCall: {
        title: "bash",
        rawInput: { command: `touch "${gitCommonDir}/../hacked.txt"` },
      },
      mode: "allow_edits",
      workDir: ws.workDir,
      protectedRoots: ws.protectedRoots,
      readOnlyRoots: [ws.readOnlyRepo],
      extraWritableRoots: [gitCommonDir],
    });
    expect(dotdotEscape.decision).toBe("prompt");
  });

  it("never prompts in full_access, and denies only what may reach protected files", () => {
    const ws = makeWorkspace();
    const parent = path.dirname(ws.studioRoot);
    const tangled = "echo a; ".repeat(2_100);
    const decide = (command: string) =>
      evaluateShellCommandPolicy({
        toolCall: { title: "bash", rawInput: { command } },
        mode: "full_access",
        workDir: ws.workDir,
        protectedRoots: ws.protectedRoots,
        readOnlyRoots: ws.readOnlyRoots,
      });
    for (const command of [
      `ls -la "${ws.readOnlyRepo}" && ls -la "${path.dirname(ws.readOnlyRepo)}" | head -n 50`,
      `rm -rf "${ws.readOnlyRepo}/dist"`,
      `ls ${path.dirname(parent)}/*`,
      "rm -rf dist/* node_modules",
      "",
    ]) {
      expect(decide(command)).toEqual({ decision: "allow", commandText: command.trim() });
    }
    for (const command of [
      `rm -rf ${parent}/*`,
      `ls ${parent}/*`,
      `ls ${parent}/*/other`,
      // Too long to follow.
      tangled.trim(),
      // The files are named in one part of the command and removed in another.
      `ls -d ${parent}/* | xargs rm -rf`,
      `for d in ${parent}/*; do rm -rf "$d"; done`,
      // Another codebase named beside it hides nothing.
      `ls "${ws.readOnlyRepo}"; rm -rf ${parent}/*`,
    ]) {
      expect(decide(command)).toEqual({
        decision: "deny",
        reason: "may_reach_protected_root",
        commandText: command,
      });
    }
  });

  it("allows disposable inputsDir outside protectedRoots while hard-denying unsandboxed access to protectedRoots", () => {
    const ws = makeWorkspace();
    const externalCheckout = makeTempDir("zeke-shell-checkout-");
    const disposableInputsDir = makeTempDir("zeke-studio-inputs-");
    const protectedInputsDir = ws.workDir; // `<studioRoot>/.../chats/chat-1/work`
    const siblingChat = path.join(ws.scopeDir, "chats", "chat-2", "work");
    mkdirSync(siblingChat, { recursive: true });
    writeFileSync(path.join(disposableInputsDir, "report.pdf"), "%PDF");
    writeFileSync(path.join(disposableInputsDir, "bundle.zip"), "PK");
    writeFileSync(path.join(protectedInputsDir, "report.pdf"), "%PDF");
    writeFileSync(path.join(protectedInputsDir, "bundle.zip"), "PK");

    // Disposable per-run inputs outside `protectedRoots`: any normal command auto-allows in
    // `full_access` and prompts via `mode_requires_approval` in narrower modes.
    for (const cmd of [
      `unzip -l "${path.join(disposableInputsDir, "bundle.zip")}"`,
      `tar -tf "${path.join(disposableInputsDir, "bundle.tar.gz")}"`,
      `pdftotext "${path.join(disposableInputsDir, "report.pdf")}" -`,
      `python3 parse.py "${path.join(disposableInputsDir, "report.pdf")}"`,
      `cat "${path.join(disposableInputsDir, "report.pdf")}"`,
    ]) {
      expect(
        evaluateShellCommandPolicy({
          toolCall: { title: "bash", rawInput: { command: cmd } },
          mode: "full_access",
          workDir: externalCheckout,
          inputsDir: disposableInputsDir,
          protectedRoots: ws.protectedRoots,
          readOnlyRoots: ws.readOnlyRoots,
        }),
      ).toEqual({
        decision: "allow",
        commandText: cmd,
      });

      expect(
        evaluateShellCommandPolicy({
          toolCall: { title: "bash", rawInput: { command: cmd } },
          mode: "supervised",
          workDir: externalCheckout,
          inputsDir: disposableInputsDir,
          protectedRoots: ws.protectedRoots,
          readOnlyRoots: ws.readOnlyRoots,
        }),
      ).toEqual({
        decision: "prompt",
        reason: "mode_requires_approval",
        commandText: cmd,
      });
    }

    // Unsandboxed runs NEVER exempt any path inside `protectedRoots` (including a protected `inputsDir`).
    for (const unsandboxedCmd of [
      `cat "${path.join(protectedInputsDir, "report.pdf")}"`,
      `./cat "${path.join(protectedInputsDir, "report.pdf")}"`,
      `unzip -l "${path.join(protectedInputsDir, "bundle.zip")}"`,
      `cp "${path.join(protectedInputsDir, "report.pdf")}" ./report.pdf`,
      `cp -l "${path.join(protectedInputsDir, "report.pdf")}" ./report.pdf`,
      `python3 parse.py "${path.join(protectedInputsDir, "report.pdf")}"`,
    ]) {
      const result = evaluateShellCommandPolicy({
        toolCall: { title: "bash", rawInput: { command: unsandboxedCmd } },
        mode: "full_access",
        workDir: externalCheckout,
        inputsDir: protectedInputsDir,
        protectedRoots: ws.protectedRoots,
        readOnlyRoots: ws.readOnlyRoots,
      });
      expect({ unsandboxedCmd, decision: result.decision }).toEqual({
        unsandboxedCmd,
        decision: "deny",
      });
    }

    // OS-sandboxed run (`sandboxEnforcesReadOnlyInputs: true`): non-mutating reads inside
    // `protectedInputsDir` prompt as `read_only_root` while Seatbelt enforces OS-level read-only.
    const sandboxedPython = evaluateShellCommandPolicy({
      toolCall: {
        title: "bash",
        rawInput: { command: `python3 parse.py "${path.join(protectedInputsDir, "report.pdf")}"` },
      },
      mode: "supervised",
      workDir: externalCheckout,
      inputsDir: protectedInputsDir,
      sandboxEnforcesReadOnlyInputs: true,
      protectedRoots: ws.protectedRoots,
      readOnlyRoots: ws.readOnlyRoots,
    });
    expect(sandboxedPython).toEqual({
      decision: "prompt",
      reason: "read_only_root",
      commandText: `python3 parse.py "${path.join(protectedInputsDir, "report.pdf")}"`,
    });

    // Even when sandboxed, mutating commands targeting `protectedInputsDir`, sibling chats, or `library/` stay hard-denied.
    for (const deniedCmd of [
      `rm -rf "${path.join(protectedInputsDir, "report.pdf")}"`,
      `echo pwn > "${path.join(protectedInputsDir, "pwn.txt")}"`,
      `cp local.txt "${path.join(protectedInputsDir, "pwn.txt")}"`,
      `cat "${path.join(siblingChat, "other.txt")}"`,
      `cat "${path.join(ws.libraryDir, "secret.md")}"`,
    ]) {
      const result = evaluateShellCommandPolicy({
        toolCall: { title: "bash", rawInput: { command: deniedCmd } },
        mode: "supervised",
        workDir: externalCheckout,
        inputsDir: protectedInputsDir,
        sandboxEnforcesReadOnlyInputs: true,
        protectedRoots: ws.protectedRoots,
        readOnlyRoots: ws.readOnlyRoots,
      });
      expect({ deniedCmd, decision: result.decision }).toEqual({
        deniedCmd,
        decision: "deny",
      });
    }
  });

  it("prompts for normal commands in supervised, allow_edits, and auto", () => {
    const ws = makeWorkspace();
    for (const mode of ["supervised", "allow_edits", "auto"] as const) {
      const result = evaluateShellCommandPolicy({
        toolCall: { title: "bash", rawInput: { command: "pnpm test" } },
        mode,
        workDir: ws.workDir,
        protectedRoots: ws.protectedRoots,
        readOnlyRoots: ws.readOnlyRoots,
      });
      expect(result).toEqual({
        decision: "prompt",
        reason: "mode_requires_approval",
        commandText: "pnpm test",
      });
    }
  });
});

const makeHome = () => {
  const home = makeTempDir("zeke-listing-");
  const studioRoot = path.join(home, ".zeke", "studio");
  const workDir = path.join(home, "code", "app");
  mkdirSync(path.join(studioRoot, "library"), { recursive: true });
  mkdirSync(workDir, { recursive: true });
  symlinkSync(studioRoot, path.join(home, "shortcut"));
  const decide = (rawInput: Record<string, unknown>, title = "bash") =>
    evaluateShellCommandPolicy({
      toolCall: { title, rawInput },
      mode: "full_access",
      workDir,
      protectedRoots: [studioRoot],
    }).decision;
  return { home, studioRoot, workDir, decide };
};

describe("plain listings of a folder that holds a protected one", () => {
  it("lets them name what is there", () => {
    const { home, decide } = makeHome();
    for (const command of [
      `ls ${home}`,
      `ls -la "${home}" 2>/dev/null | head -n 50`,
      `cd ${home} && ls`,
      `cd ${home}; pwd; ls -d .zeke;`,
      `ls ${home}/.zeke | grep -i stud`,
      "ls ../..",
    ]) {
      expect([command, decide({ command })]).toEqual([command, "allow"]);
      expect([command, decide({ command }, `Run ${command}`)]).toEqual([command, "allow"]);
    }
    expect(decide({ command: "ls", args: [home] })).toBe("allow");
    expect(decide({ command: "ls -la", cwd: home })).toBe("allow");
  });

  it("still refuses what goes further than names, or into the protected folder", () => {
    const { home, studioRoot, decide } = makeHome();
    for (const command of [
      `ls -R ${home}`,
      `ls -laR ${home}`,
      `ls "-R" ${home}`,
      `ls ${studioRoot}`,
      `ls ${home}/shortcut`,
      `cd ${home}/.zeke && ls studio`,
      `cd ${home} && cd .zeke && ls studio`,
      `find ${home}`,
      `grep -rn token ${home}`,
      `ls ${home} | xargs cat`,
      `ls ${home} & cat x`,
      `ls ${home}; du -h ${home}`,
      `ls ${home} | grep -r token`,
      `cd ${home} && ls | grep -retoken`,
      `cd ${home} && ls | grep "-Rtoken"`,
      `ls ${home} $(rm -rf x)`,
      `ls ${home} > ${home}/names.txt`,
    ]) {
      expect([command, decide({ command })]).toEqual([command, "deny"]);
    }
    expect(decide({ command: `ls ${home}`, script: `find ${home}` })).toBe("deny");
    expect(decide({ command: "ls studio", cwd: path.join(home, ".zeke") })).toBe("deny");
  });

  it("refuses reads that could reach it through a wildcard or the whole disk", () => {
    const { home, decide } = makeHome();
    for (const command of [
      `grep -rn token ${home}/.z*`,
      `grep -rn token "${home}"/.z*`,
      `rg token ${home}/.ze?e`,
      `bash -c 'grep -r token ${home}/.z*'`,
      `cat ${home}/.z*/studio/library/notes.md`,
      `cat ${home}/.{zeke,x}/studio/library/notes.md`,
      `cd ${home}/.z* && cat studio/library/notes.md`,
      `ls -d ${home}/.z*/studio/* | xargs cat`,
      `cat $(ls -d ${home}/.z*/studio/*)`,
      `ls -R ${home}/.z*`,
      `ls -la "${home}"/.z*/studio`,
      `ls ${home}/.zeke/*`,
      `cd ${home}/.z* && ls studio`,
      `du -sh ${home}/.z*`,
      `du -sh ${home}`,
      `${"true;".repeat(2_001)} cat ${home}/.z*/studio/library/notes.md`,
      `eval 'cat ${home}/.z*/studio/library/notes.md'`,
      "grep -rn token /",
      "grep -rn token //",
      "du -sh /",
      "ls -R /",
      "cd / && grep -rn token .",
    ]) {
      expect([command, decide({ command })]).toEqual([command, "deny"]);
    }
  });

  it("runs reads whose pattern is not for the shell, or can't match it", () => {
    const { home, decide } = makeHome();
    for (const command of [
      `ls -la ${home}/.z*`,
      `cat ${home}/code/*/package.json`,
      `grep -rn "/.*/studio" src`,
      `grep -rnE '^/[a-z]+/.*' .`,
      "find . -name '*.ts'",
      "echo a/b | cut -d / -f 1",
      "cd / && ls",
    ]) {
      expect([command, decide({ command })]).toEqual([command, "allow"]);
    }
  });

  it("judges a title and separate arguments as the command they belong to", () => {
    const { home, decide } = makeHome();
    const listing = `ls -la ${home}/.z*`;
    expect(decide({ command: listing }, `Run ${listing}`)).toBe("allow");
    expect(decide({ command: "ls", args: ["-la", `${home}/.z*`] })).toBe("allow");
    expect(decide({ command: "rg '^/.*/x' src" }, "Run rg '^/.*/")).toBe("allow");
    // Anything else that could run is still judged on its own.
    expect(decide({ command: "cat", args: [`${home}/.z*/studio/x`] })).toBe("deny");
    expect(decide({ command: listing, script: `cat ${home}/.z*/studio/x` })).toBe("deny");
    const hidden = `cat ${home}/.z*/studio/x`;
    expect(decide({ command: "ls", script: hidden }, hidden)).toBe("deny");
    expect(decide({}, `cat ${home}/.z*/studio/x`)).toBe("deny");
    // A title that is the only place the command shows.
    expect(decide({}, `rm -rf ${home}/.z*`)).toBe("deny");
  });

  it("only asks about them below Full access", () => {
    const { home, studioRoot, workDir } = makeHome();
    const { decision } = evaluateShellCommandPolicy({
      toolCall: { title: "bash", rawInput: { command: `ls ${home}` } },
      mode: "supervised",
      workDir,
      protectedRoots: [studioRoot],
    });
    expect(decision).toBe("prompt");
  });
});
