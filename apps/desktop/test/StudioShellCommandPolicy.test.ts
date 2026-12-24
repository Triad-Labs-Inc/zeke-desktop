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

  it("prompts in full_access on readOnlyRoots, uninspectable commands, and wildcard/shell evasions", () => {
    const ws = makeWorkspace();

    const readOnlyTouch = evaluateShellCommandPolicy({
      toolCall: { title: "bash", rawInput: { command: `touch "${ws.readOnlyRepo}/file.ts"` } },
      mode: "full_access",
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
      mode: "full_access",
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
        mode: "full_access",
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
      mode: "full_access",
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
        mode: "full_access",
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
      mode: "full_access",
      workDir: ws.workDir,
      protectedRoots: ws.protectedRoots,
      readOnlyRoots: [ws.readOnlyRepo],
      extraWritableRoots: [gitCommonDir],
    });
    expect(gitDirCmd.decision).toBe("allow");

    const siblingTouch = evaluateShellCommandPolicy({
      toolCall: {
        title: "bash",
        rawInput: { command: `touch "${path.join(ws.readOnlyRepo, "hacked.txt")}"` },
      },
      mode: "full_access",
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
      mode: "full_access",
      workDir: ws.workDir,
      protectedRoots: ws.protectedRoots,
      readOnlyRoots: [ws.readOnlyRepo],
      extraWritableRoots: [gitCommonDir],
    });
    expect(dotdotEscape.decision).toBe("prompt");
  });

  it("allows reading staged attachments in inputsDir via positively verified read-only commands or under an OS sandbox, while failing closed for unrecognized/mutating commands", () => {
    const ws = makeWorkspace();
    const externalCheckout = makeTempDir("zeke-shell-checkout-");
    const inputsDir = ws.workDir; // `<studioRoot>/.../chats/chat-1/work`
    const siblingChat = path.join(ws.scopeDir, "chats", "chat-2", "work");
    mkdirSync(siblingChat, { recursive: true });
    writeFileSync(path.join(inputsDir, "report.pdf"), "%PDF");
    writeFileSync(path.join(inputsDir, "bundle.zip"), "PK");

    // Positively verified read-only commands & safe copy-out into `workDir` prompt as `read_only_root`
    // even when unsandboxed (e.g. `full_access` or OpenCode/Pi/Antigravity/Codex).
    for (const readCmd of [
      `unzip -l "${path.join(inputsDir, "bundle.zip")}"`,
      `tar -tf "${path.join(inputsDir, "bundle.tar.gz")}"`,
      `pdftotext "${path.join(inputsDir, "report.pdf")}" -`,
      `pdftotext "${path.join(inputsDir, "report.pdf")}" - > summary.txt`,
      `cp "${path.join(inputsDir, "report.pdf")}" ./report.pdf`,
      `cat "${path.join(inputsDir, "report.pdf")}"`,
    ]) {
      const result = evaluateShellCommandPolicy({
        toolCall: { title: "bash", rawInput: { command: readCmd } },
        mode: "full_access",
        workDir: externalCheckout,
        inputsDir,
        protectedRoots: ws.protectedRoots,
        readOnlyRoots: ws.readOnlyRoots,
      });
      expect(result).toEqual({
        decision: "prompt",
        reason: "read_only_root",
        commandText: readCmd,
      });
    }

    // Sandboxed run (`sandboxEnforcesReadOnlyInputs: true`): unrecognized non-mutating commands
    // (e.g. `python3 parse.py ...`) also prompt as `read_only_root` because Seatbelt enforces read-only.
    const sandboxedPython = evaluateShellCommandPolicy({
      toolCall: {
        title: "bash",
        rawInput: { command: `python3 parse.py "${path.join(inputsDir, "report.pdf")}"` },
      },
      mode: "supervised",
      workDir: externalCheckout,
      inputsDir,
      sandboxEnforcesReadOnlyInputs: true,
      protectedRoots: ws.protectedRoots,
      readOnlyRoots: ws.readOnlyRoots,
    });
    expect(sandboxedPython).toEqual({
      decision: "prompt",
      reason: "read_only_root",
      commandText: `python3 parse.py "${path.join(inputsDir, "report.pdf")}"`,
    });

    // Unsandboxed run: unrecognized or write-capable commands touching `inputsDir` fail closed (`deny`).
    for (const unsandboxedCmd of [
      `python3 -c 'open("${path.join(inputsDir, "report.pdf")}", "w").write("x")'`,
      `pdftotext "${path.join(inputsDir, "report.pdf")}"`,
      `unzip "${path.join(inputsDir, "bundle.zip")}" -d "${inputsDir}"`,
      `cp "${path.join(inputsDir, "report.pdf")}" "${path.join(inputsDir, "copy.pdf")}"`,
    ]) {
      const result = evaluateShellCommandPolicy({
        toolCall: { title: "bash", rawInput: { command: unsandboxedCmd } },
        mode: "full_access",
        workDir: externalCheckout,
        inputsDir,
        protectedRoots: ws.protectedRoots,
        readOnlyRoots: ws.readOnlyRoots,
      });
      expect({ unsandboxedCmd, decision: result.decision }).toEqual({
        unsandboxedCmd,
        decision: "deny",
      });
    }

    // Even when sandboxed, mutating commands targeting `inputsDir`, sibling chats, or `library/` stay hard-denied.
    for (const deniedCmd of [
      `rm -rf "${path.join(inputsDir, "report.pdf")}"`,
      `echo pwn > "${path.join(inputsDir, "pwn.txt")}"`,
      `cp local.txt "${path.join(inputsDir, "pwn.txt")}"`,
      `cat "${path.join(siblingChat, "other.txt")}"`,
      `cat "${path.join(ws.libraryDir, "secret.md")}"`,
    ]) {
      const result = evaluateShellCommandPolicy({
        toolCall: { title: "bash", rawInput: { command: deniedCmd } },
        mode: "supervised",
        workDir: externalCheckout,
        inputsDir,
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
