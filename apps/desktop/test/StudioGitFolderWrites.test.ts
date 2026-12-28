import type { StudioPermissionMode, StudioProvider } from "@zeke/shared";
import { studioProviders } from "@zeke/shared/studioState";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { afterEach, assert, describe, expect, it } from "vitest";
import { handleAcpPermissionRequest } from "../src/runner/adapters/antigravityPermissions.ts";
import { evaluateClaudeToolPermission } from "../src/runner/adapters/claudePermissionMediator.ts";
import {
  mapCodexItemActivity,
  mapCodexPermissionPolicy,
} from "../src/runner/adapters/codexProtocol.ts";
import { createCodexTurnRouter } from "../src/runner/adapters/codexRouting.ts";
import { evaluateOpenCodePermissionRequest } from "../src/runner/adapters/opencodeProtocol.ts";
import { evaluatePiToolGate } from "../src/runner/adapters/piProtocol.ts";
import type { AdapterApprovalRequest, AdapterRunInput } from "../src/runner/HarnessAdapter.ts";
import {
  evaluateStudioFileWritePolicy,
  type StudioWriteRoots,
} from "../src/studio/fileWritePolicy.ts";
import { makeAntigravityRunInput } from "./studioAntigravityTestHelpers.ts";
import { git, gitBinary, makeGitRepo } from "./studioGitTestHelpers.ts";
import { cleanupTempDirs, makeTempDir } from "./studioRunnerTestHelpers.ts";

afterEach(() => {
  cleanupTempDirs();
});

const askingModes = ["supervised", "allow_edits", "auto"] as const;
const gitReason = "git_folder_requires_approval";

const evaluate = (
  workDir: string,
  targetPath: string,
  mode: StudioPermissionMode,
  roots: StudioWriteRoots = {},
) =>
  evaluateStudioFileWritePolicy({
    workDir,
    targetPath,
    mode,
    ...roots,
    allowCreateInSupervised: true,
    canEnforceNewFileOnly: true,
  });

/** What the policy says of a write in each mode that asks. */
const answers = (workDir: string, targetPath: string, roots?: StudioWriteRoots) =>
  askingModes.map((mode) => {
    const policy = evaluate(workDir, targetPath, mode, roots);
    return policy.decision === "allow" ? "allow" : policy.reason;
  });

const asksAlways = askingModes.map(() => gitReason);

describe.skipIf(gitBinary === null)("Writes to Git's own folder", () => {
  it("asks below Full access, for a new file and one that is there, and never in Full access", () => {
    const repo = makeGitRepo();
    writeFileSync(path.join(repo, ".git", "hooks", "present"), "");
    for (const target of [
      ".git",
      ".git/config",
      ".git/hooks/present",
      ".git/hooks/pre-commit",
      ".git/new-folder/file",
      "src/../.git/config",
      path.join(repo, ".git", "info", "attributes"),
    ]) {
      assert.deepStrictEqual(answers(repo, target), asksAlways, target);
      assert.strictEqual(evaluate(repo, target, "full_access").decision, "allow", target);
    }
  });

  it("leaves every other file as it was", () => {
    const repo = makeGitRepo();
    for (const target of [
      ".gitignore",
      ".gitattributes",
      ".gitmodules",
      ".github/workflows/ci.yml",
      ".git-hooks/pre-commit",
      "docs/git/config",
      "src/hooks/config",
      "objects/refs/header",
    ]) {
      assert.deepStrictEqual(answers(repo, target), ["allow", "allow", "allow"], target);
    }
    expect(answers(repo, "README.md")).toEqual([
      "existing_file_requires_approval",
      "allow",
      "allow",
    ]);
  });

  it("asks whatever the case of the name, and before a repository is there", () => {
    const folder = makeTempDir("zeke-git-write-");
    for (const target of [".GIT/config", ".Git", "nested/.gIt/hooks/pre-commit"]) {
      assert.deepStrictEqual(answers(folder, target), asksAlways, target);
    }
  });

  it("asks for a nested repository, a submodule's folder, and a `.git` that is a file", () => {
    const repo = makeGitRepo();
    mkdirSync(path.join(repo, "nested"));
    git(path.join(repo, "nested"), "init", "--quiet");
    mkdirSync(path.join(repo, "module"));
    mkdirSync(path.join(repo, ".git", "modules"));
    git(repo, "init", "--quiet", "--separate-git-dir", ".git/modules/module", "module");
    for (const target of ["nested/.git/config", ".git/modules/module/config", "module/.git"]) {
      assert.deepStrictEqual(answers(repo, target), asksAlways, target);
    }
    expect(answers(repo, "nested/src/a.ts")).toEqual(["allow", "allow", "allow"]);
  });

  it("knows a repository's folder that isn't called `.git`", () => {
    const folder = makeTempDir("zeke-git-write-");
    git(folder, "init", "--quiet", "--bare", "store");
    mkdirSync(path.join(folder, "app"));
    git(folder, "init", "--quiet", "--separate-git-dir", "app-git", "app");
    for (const target of ["store/config", "store/hooks/pre-push", "app-git/hooks/pre-commit"]) {
      assert.deepStrictEqual(answers(folder, target), asksAlways, target);
    }
    expect(answers(folder, "app/main.ts")).toEqual(["allow", "allow", "allow"]);
  });

  it("asks before a folder becomes a repository", () => {
    const folder = makeTempDir("zeke-git-write-");
    expect(answers(folder, "store/HEAD")).toEqual(asksAlways);
    expect(answers(folder, "store/config")).toEqual(["allow", "allow", "allow"]);
  });

  it("asks for a worktree's shared Git folder, and lets the worktree's files through", () => {
    const parent = makeTempDir("zeke-git-write-");
    const repo = makeGitRepo();
    git(parent, "clone", "--quiet", "--bare", repo, "shared");
    const shared = realpathSync.native(path.join(parent, "shared"));
    for (const common of [path.join(repo, ".git"), shared]) {
      const worktree = path.join(mkdtempSync(path.join(parent, "wt-")), "work");
      git(common, "worktree", "add", "--quiet", "-b", "feat/x", worktree);
      const roots = {
        extraWritableRoots: [common],
        readOnlyRoots: common === shared ? [] : [repo],
      };
      for (const target of [
        ".git",
        common,
        path.join(common, "config"),
        path.join(common, "hooks", "pre-commit"),
        path.join(common, "worktrees", "work", "commondir"),
      ]) {
        assert.deepStrictEqual(answers(worktree, target, roots), asksAlways, target);
        assert.strictEqual(
          evaluate(worktree, target, "full_access", roots).decision,
          "allow",
          target,
        );
      }
      expect(answers(worktree, "new.ts", roots)).toEqual(["allow", "allow", "allow"]);
    }
  });

  it("asks nothing new of an extra folder that is a checkout, but for its `.git`", () => {
    const repo = makeGitRepo();
    const folder = makeTempDir("zeke-git-write-");
    const roots = { extraWritableRoots: [repo] };
    expect(answers(folder, path.join(repo, "src", "a.ts"), roots)).toEqual([
      "allow",
      "allow",
      "allow",
    ]);
    expect(answers(folder, path.join(repo, ".git", "config"), roots)).toEqual(asksAlways);
  });

  it("goes by the folders below the working folder, not by where that is", () => {
    const repo = makeGitRepo();
    const inside = path.join(repo, ".git", "checkouts", "one");
    mkdirSync(inside, { recursive: true });
    expect(answers(inside, "src/a.ts")).toEqual(["allow", "allow", "allow"]);
    expect(answers(inside, ".git/config")).toEqual(asksAlways);
  });

  it("still refuses what it refused before", () => {
    const repo = makeGitRepo();
    const other = makeGitRepo("other");
    symlinkSync(".git", path.join(repo, "linked"));
    symlinkSync(path.join(other, ".git"), path.join(repo, "away"));
    for (const mode of askingModes) {
      expect(evaluate(repo, "linked/config", mode)).toMatchObject({
        decision: "prompt",
        reason: "git_folder_requires_approval",
      });
      for (const target of ["away/config", path.join(other, ".git", "config")]) {
        expect(evaluate(repo, target, mode)).toMatchObject({
          decision: "prompt",
          reason: "outside_work_dir",
        });
      }
    }
    for (const mode of [...askingModes, "full_access"] as const) {
      const guarded = path.join(repo, ".git");
      expect(evaluate(repo, ".git/config", mode, { readOnlyRoots: [guarded] })).toEqual({
        decision: "deny",
        reason: "read_only_root",
      });
    }
  });
});

type Edit = (
  input: AdapterRunInput,
  paths: readonly [string, ...ReadonlyArray<string>],
) => Promise<boolean>;

const askCodex = async (
  input: AdapterRunInput,
  paths: ReadonlyArray<string>,
  more: Readonly<Record<string, unknown>> = {},
): Promise<boolean> => {
  const router = createCodexTurnRouter();
  const cancelController = new AbortController();
  const controller = {
    input,
    threadId: "thread",
    cancelController,
    isUserCancelled: () => false,
    fileChangePathsByItemId: new Map(),
    streamedAgentMessageIds: new Set<string>(),
    hasUnkeyedAgentDelta: false,
    turnId: undefined,
    settle: () => {},
    settled: false,
  };
  const release = await router.beginTurnStart("thread", controller, cancelController.signal);
  router.confirmTurnId("thread", controller, "turn");
  release?.();
  const answer = await router.handleServerRequest({
    id: 1,
    method: "item/fileChange/requestApproval",
    params: {
      threadId: "thread",
      turnId: "turn",
      reason: "Only fixes a typo.",
      changes: paths.map((file) => ({ path: file })),
      ...more,
    },
  });
  router.unregisterTurn(controller);
  return JSON.stringify(answer) === JSON.stringify({ decision: "accept" });
};

/** Asks an adapter for one edit of every path, as its agent does; `true` when it may go on. */
const edits: Readonly<Record<StudioProvider, { readonly name: string; readonly edit: Edit }>> = {
  "claude-code": {
    name: "Claude",
    edit: async (input, [file]) =>
      (
        await evaluateClaudeToolPermission(
          input,
          "Write",
          { file_path: file, content: "x" },
          new AbortController().signal,
        )
      ).behavior === "allow",
  },
  codex: {
    name: "Codex",
    edit: (input, paths) => askCodex(input, paths),
  },
  antigravity: {
    name: "Antigravity",
    edit: async (input, paths) => {
      const answer = await handleAcpPermissionRequest(input, new AbortController().signal, {
        id: 1,
        method: "session/request_permission",
        params: {
          toolCall: {
            kind: "edit",
            title: "Fix a typo",
            locations: paths.map((file) => ({ path: file })),
          },
          options: [
            { optionId: "once", kind: "allow_once" },
            { optionId: "deny", kind: "reject_once" },
          ],
        },
      });
      return JSON.stringify(answer).includes('"once"');
    },
  },
  opencode: {
    name: "OpenCode",
    edit: async (input, paths) =>
      (await evaluateOpenCodePermissionRequest({
        input,
        signal: new AbortController().signal,
        studioMcpActive: false,
        request: {
          id: "request",
          sessionID: "session",
          permission: "edit",
          patterns: [...paths],
          metadata: { filepath: paths.join(", ") },
        },
      })) === "once",
  },
  pi: {
    name: "Pi",
    edit: (input, [file]) =>
      evaluatePiToolGate({
        input,
        signal: new AbortController().signal,
        gate: { toolName: "write", input: { path: file, content: "x" }, cwd: input.workDir },
      }),
  },
};

const makeRun = (
  provider: StudioProvider,
  permissionMode: StudioPermissionMode,
  workDir: string,
  roots: Partial<Pick<AdapterRunInput, "extraWritableRoots" | "readOnlyRoots">> = {},
  decision: "approved" | "denied" = "denied",
) => {
  const asked: Array<AdapterApprovalRequest> = [];
  const input: AdapterRunInput = {
    ...makeAntigravityRunInput({
      workDir,
      target: {
        providerInstanceId: `${provider}:default`,
        provider,
        model: "model",
        options: { permissionMode },
      },
      onApproval: async (request) => {
        asked.push(request);
        return { decision, decisionNote: null };
      },
    }),
    ...roots,
  };
  return { asked, input };
};

describe.skipIf(gitBinary === null).each(studioProviders)(
  "An edit of Git's folder by %s",
  (provider) => {
    const { edit, name } = edits[provider];

    it("asks in plain words and does what the person says", async () => {
      const repo = makeGitRepo();
      const hook = path.join(repo, ".git", "hooks", "pre-commit");
      for (const mode of askingModes) {
        for (const decision of ["approved", "denied"] as const) {
          const { asked, input } = makeRun(provider, mode, repo, {}, decision);
          assert.strictEqual(await edit(input, [hook]), decision === "approved", mode);
          expect(asked).toHaveLength(1);
          expect(asked[0]).toMatchObject({
            kind: "file_write",
            title: "Change Git's own files",
            targetPath: hook,
          });
          expect(asked[0]?.plainSummary).toContain(`${name} wants to change files Git keeps`);
          expect(asked[0]?.plainSummary).toContain("for example when you commit");
        }
      }
    });

    it("lets ordinary edits through unasked, and everything in Full access", async () => {
      const repo = makeGitRepo();
      for (const [mode, file] of [
        ["allow_edits", "README.md"],
        ["allow_edits", ".gitignore"],
        ["auto", ".github/workflows/ci.yml"],
        ["full_access", "README.md"],
        ["full_access", ".git/config"],
        ["full_access", ".git/hooks/pre-commit"],
      ] as const) {
        const { asked, input } = makeRun(provider, mode, repo);
        assert.strictEqual(await edit(input, [path.join(repo, file)]), true, `${mode} ${file}`);
        expect(asked).toHaveLength(0);
      }
    });

    it("asks for a worktree's shared Git folder, except in Full access", async () => {
      const repo = makeGitRepo();
      const worktree = path.join(realpathSync.native(makeTempDir("zeke-git-write-")), "work");
      git(repo, "worktree", "add", "--quiet", "-b", "feat/x", worktree);
      const roots = { extraWritableRoots: [path.join(repo, ".git")], readOnlyRoots: [repo] };
      const config = path.join(repo, ".git", "config");

      const full = makeRun(provider, "full_access", worktree, roots);
      expect(await edit(full.input, [config])).toBe(true);
      expect(full.asked).toHaveLength(0);

      const narrower = makeRun(provider, "allow_edits", worktree, roots);
      expect(await edit(narrower.input, [config])).toBe(false);
      expect(narrower.asked.map(({ targetPath }) => targetPath)).toEqual([config]);
    });
  },
);

describe.skipIf(gitBinary === null)("An edit that names several files", () => {
  it.each(["codex", "antigravity", "opencode"] as const)(
    "asks when only a later one is in Git's folder: %s",
    async (provider) => {
      const repo = makeGitRepo();
      const config = path.join(repo, ".git", "config");
      const { asked, input } = makeRun(provider, "allow_edits", repo);
      expect(await edits[provider].edit(input, [path.join(repo, "README.md"), config])).toBe(false);
      expect(asked.map(({ targetPath }) => targetPath)).toEqual([config]);
    },
  );

  it.each(["codex", "antigravity", "opencode"] as const)(
    "checks a name that ends in a space as it is: %s",
    async (provider) => {
      const repo = makeGitRepo();
      symlinkSync(path.join(repo, ".git", "config"), path.join(repo, "notes "));
      const link = makeRun(provider, "allow_edits", repo);
      expect(await edits[provider].edit(link.input, [path.join(repo, "notes ")])).toBe(false);
      const plain = makeRun(provider, "allow_edits", repo);
      expect(await edits[provider].edit(plain.input, [path.join(repo, "other ")])).toBe(true);
      expect(plain.asked).toHaveLength(0);
    },
  );

  it("sees where an OpenCode patch moves a file to", async () => {
    const repo = makeGitRepo();
    const moveTo = (movePath: string) => ({
      id: "request",
      sessionID: "session",
      permission: "edit",
      patterns: ["README.md"],
      metadata: {
        filepath: "README.md",
        files: [{ filePath: path.join(repo, "README.md"), type: "move", movePath }],
      },
    });
    const ask = async (movePath: string, mode: StudioPermissionMode) => {
      const { asked, input } = makeRun("opencode", mode, repo);
      const answer = await evaluateOpenCodePermissionRequest({
        input,
        signal: new AbortController().signal,
        studioMcpActive: false,
        request: moveTo(movePath),
      });
      return [answer, asked.length];
    };
    const hook = path.join(repo, ".git", "hooks", "pre-commit");
    expect(await ask(hook, "allow_edits")).toEqual(["reject", 1]);
    expect(await ask(hook, "full_access")).toEqual(["once", 0]);
    expect(await ask(path.join(repo, "docs", "README.md"), "allow_edits")).toEqual(["once", 0]);
  });
});

describe.skipIf(gitBinary === null)("What isn't an edit of one named file", () => {
  it("asks when Codex wants a whole folder of Git's beside an ordinary edit", async () => {
    const repo = makeGitRepo();
    const hooks = path.join(repo, ".git", "hooks");
    const { asked, input } = makeRun("codex", "allow_edits", repo);
    expect(await askCodex(input, [path.join(repo, "README.md")], { grantRoot: hooks })).toBe(false);
    expect(asked.map(({ targetPath }) => targetPath)).toEqual([hooks]);
  });

  it("doesn't call it a change when some other Pi tool names a path in Git's folder", async () => {
    const repo = makeGitRepo();
    const { asked, input } = makeRun("pi", "allow_edits", repo);
    await evaluatePiToolGate({
      input,
      signal: new AbortController().signal,
      gate: { toolName: "inspect", input: { path: ".git/config" }, cwd: repo },
    });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ kind: "tool" });
    expect(asked[0]?.plainSummary).toContain("Pi wants permission to run inspect");
  });
});

const writeWithPi = async (mode: StudioPermissionMode, workDir: string, file: string) => {
  const { asked, input } = makeRun("pi", mode, workDir, {}, "approved");
  return [await edits.pi.edit(input, [file]), asked.length];
};

describe.skipIf(gitBinary === null)("Paths as Pi reads them", () => {
  it("asks for Git's folder however it is written", async () => {
    const repo = makeGitRepo();
    for (const file of [
      `file://${repo}/%2Egit/hooks/pre-commit`,
      `@file://${repo}/.git/config`,
      "@.git/config",
      path.join(repo, ".git", "config"),
    ]) {
      assert.deepStrictEqual(await writeWithPi("allow_edits", repo, file), [true, 1], file);
      assert.deepStrictEqual(await writeWithPi("full_access", repo, file), [true, 0], file);
    }
  });

  it("never passes what another version of Pi reads as a different file", async () => {
    const repo = makeGitRepo();
    const elsewhere = makeTempDir("zeke-git-write-");
    mkdirSync(path.join(elsewhere, "deep"));
    symlinkSync(path.join(elsewhere, "deep"), path.join(repo, "link"));
    for (const name of ["odd\u00A0name", "@odd"]) {
      symlinkSync(path.join(repo, ".git", "config"), path.join(repo, name));
    }
    const up = "/..".repeat(repo.split("/").length + 1);
    for (const file of [
      `file://${repo}/ok?${up}/.git/config`,
      `file://${repo}/ok?${up}/../../notes.md`,
      `${repo}/link/../notes.md`,
      "odd\u00A0name",
      "@odd",
    ]) {
      assert.deepStrictEqual(await writeWithPi("allow_edits", repo, file), [true, 1], file);
    }
  });

  it("asks on an edit that finds a link to Git's file under another spelling", async () => {
    const repo = makeGitRepo();
    for (const name of [
      "it\u2019s.md",
      "odd name",
      "Shot 1\u202FAM.png",
      "re\u0301sume\u0301.md",
    ]) {
      symlinkSync(path.join(repo, ".git", "config"), path.join(repo, name));
    }
    for (const file of [
      "it's.md",
      `${repo}/it's.md`,
      `file://${repo}/it's.md`,
      `file://${repo}/odd%C2%A0name`,
      "Shot 1 AM.png",
      "r\u00E9sum\u00E9.md",
    ]) {
      assert.deepStrictEqual(await writeWithPi("allow_edits", repo, file), [true, 1], file);
    }
  });

  it("lets such names through where they are only names", async () => {
    const folder = path.join(makeTempDir("zeke-git-write-"), "Ann's caf\u00E9");
    mkdirSync(folder);
    for (const file of ["it's.md", `${folder}/it's.md`, "th\u00E9.md", "Shot 2 PM.png"]) {
      assert.deepStrictEqual(await writeWithPi("allow_edits", folder, file), [true, 0], file);
    }
  });

  it("follows links in a path from the home folder", async () => {
    // A folder of our own there: `~` can't be pointed elsewhere without changing the environment.
    const home = mkdtempSync(path.join(homedir(), ".zeke-test-"));
    try {
      git(home, "init", "--quiet");
      symlinkSync(path.join(home, ".git", "hooks"), path.join(home, "link"));
      const inHome = `~/${path.basename(home)}`;
      const throughLink = await writeWithPi("allow_edits", home, `${inHome}/link/../config`);
      expect(throughLink).toEqual([true, 1]);
      expect(await writeWithPi("allow_edits", home, `${inHome}/notes.md`)).toEqual([true, 0]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("asks on the home folder, refuses an address that names no file, and lets ordinary ones through", async () => {
    const repo = makeGitRepo();
    for (const file of ["~/.gitconfig", "~", "@~/notes.md"]) {
      assert.deepStrictEqual(await writeWithPi("allow_edits", repo, file), [true, 1], file);
    }
    for (const file of ["file://%2F", "file:///a%2Fb"]) {
      assert.deepStrictEqual(await writeWithPi("allow_edits", repo, file), [false, 0], file);
    }
    for (const file of ["notes.md", "@src/a.ts", `file://${repo}/my%20notes.md`, "~notes.md"]) {
      assert.deepStrictEqual(await writeWithPi("allow_edits", repo, file), [true, 0], file);
    }
  });
});

const writableRootsOf = (
  mode: StudioPermissionMode,
  workDir: string,
  extraWritableRoots: ReadonlyArray<string>,
  readOnlyRoots: ReadonlyArray<string> = [],
) => {
  const { sandboxPolicy } = mapCodexPermissionPolicy(mode, workDir, {
    extraWritableRoots,
    readOnlyRoots,
  });
  return sandboxPolicy.writableRoots;
};

describe.skipIf(gitBinary === null)("Mixed Git folder and outside-checkout approvals", () => {
  it.each(["codex", "antigravity", "opencode"] as const)(
    "keeps the Git warning and lists outside-checkout paths visibly in %s",
    async (provider) => {
      const repo = makeGitRepo();
      const outsideDir = realpathSync.native(makeTempDir("zeke-outside-"));
      const outsideFile = path.join(outsideDir, "secret.txt");
      const { asked, input } = makeRun(provider, "allow_edits", repo, {}, "denied");
      expect(
        await edits[provider].edit(input, [path.join(repo, ".git", "config"), outsideFile]),
      ).toBe(false);
      expect(asked).toHaveLength(1);
      expect(asked[0]?.title).toContain("Git");
      expect(asked[0]?.title).toContain("outside");
      expect(asked[0]?.plainSummary).toContain(path.join(repo, ".git", "config"));
      expect(asked[0]?.plainSummary).toContain(outsideFile);
    },
  );

  it.each(["codex", "antigravity", "opencode"] as const)(
    "surfaces outside-checkout paths even when mixed only with ordinary files in %s",
    async (provider) => {
      const repo = makeGitRepo();
      const outsideDir = realpathSync.native(makeTempDir("zeke-outside-"));
      const outsideFile = path.join(outsideDir, "zshrc");
      const { asked, input } = makeRun(provider, "allow_edits", repo, {}, "denied");
      expect(await edits[provider].edit(input, [path.join(repo, "README.md"), outsideFile])).toBe(
        false,
      );
      expect(asked).toHaveLength(1);
      expect(asked[0]?.title).toContain("outside");
      expect(asked[0]?.plainSummary).toContain(outsideFile);
    },
  );

  it("shows the actual command and additional write paths in Codex command and permission approvals", async () => {
    const repo = makeGitRepo();
    const outsideDir = realpathSync.native(makeTempDir("zeke-outside-"));
    const { asked, input } = makeRun("codex", "allow_edits", repo, {}, "denied");
    const router = createCodexTurnRouter();
    const cancelController = new AbortController();
    const controller = {
      input,
      threadId: "thread-cmd",
      cancelController,
      isUserCancelled: () => false,
      fileChangePathsByItemId: new Map(),
      streamedAgentMessageIds: new Set<string>(),
      hasUnkeyedAgentDelta: false,
      turnId: undefined,
      settle: () => {},
      settled: false,
    };
    const release = await router.beginTurnStart("thread-cmd", controller, cancelController.signal);
    router.confirmTurnId("thread-cmd", controller, "turn-cmd");
    release?.();

    await router.handleServerRequest({
      id: 10,
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: "thread-cmd",
        turnId: "turn-cmd",
        command: "rm -rf /tmp/demo && curl https://example.com",
        reason: "Run the tests",
        additionalPermissions: { fileSystem: { write: [outsideDir] } },
      },
    });
    expect(asked).toHaveLength(1);
    expect(asked[0]?.title).toContain("outside sandbox");
    expect(asked[0]?.plainSummary).toContain("rm -rf /tmp/demo");
    expect(asked[0]?.plainSummary).toContain(outsideDir);
    expect(asked[0]?.plainSummary).toContain("Run the tests");

    await router.handleServerRequest({
      id: 11,
      method: "item/permissions/requestApproval",
      params: {
        threadId: "thread-cmd",
        turnId: "turn-cmd",
        reason: "Need write access",
        permissions: {
          fileSystem: {
            entries: [
              { path: { type: "path", path: path.join(repo, "tmp") }, access: "write" },
              { path: { type: "path", path: outsideDir }, access: "write" },
            ],
          },
        },
      },
    });
    expect(asked).toHaveLength(2);
    expect(asked[1]?.title).toContain("outside");
    expect(asked[1]?.plainSummary).toContain(outsideDir);
    expect(asked[1]?.plainSummary).toContain(path.join(repo, "tmp"));
    expect(asked[1]?.plainSummary).toContain("Need write access");
    router.unregisterTurn(controller);
  });
});

describe("The title of a Codex edit", () => {
  it("counts a file whose name ends in a space once", () => {
    const item = { id: "1", type: "fileChange", changes: [{ path: "notes " }] };
    expect(mapCodexItemActivity(item, "completed")?.title).toBe("Update notes");
  });
});

describe.skipIf(gitBinary === null)("Codex commands in Auto", () => {
  it("may not write a worktree's shared Git folder", () => {
    const repo = makeGitRepo();
    const work = realpathSync.native(makeTempDir("zeke-git-write-"));
    const common = path.join(repo, ".git");
    expect(writableRootsOf("auto", work, [common])).toEqual([work]);
    // Every command asks in one, and none do in the other.
    expect(writableRootsOf("allow_edits", work, [common])).toEqual([work, common]);
    expect(writableRootsOf("allow_edits", work, [common], [repo])).toEqual([work, common]);
    // A checkout is not a shared Git folder.
    expect(writableRootsOf("auto", work, [repo])).toEqual([work, repo]);
  });

  it("may write nothing where the folder it works in is a bare repository", () => {
    const parent = realpathSync.native(makeTempDir("zeke-git-write-"));
    git(parent, "init", "--quiet", "--bare", "store");
    const store = path.join(parent, "store");
    expect(mapCodexPermissionPolicy("auto", store)).toEqual({
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      sandbox: "read-only",
      sandboxPolicy: { type: "readOnly", networkAccess: false },
    });
    expect(writableRootsOf("allow_edits", store, [])).toEqual([store]);
  });

  it("may not write a shared Git folder by way of the temporary folder either", () => {
    // `makeGitRepo` is in the temporary folder, where Codex lets commands write.
    const common = path.join(makeGitRepo(), ".git");
    const work = realpathSync.native(makeTempDir("zeke-git-write-"));
    const excludes = (mode: StudioPermissionMode) =>
      mapCodexPermissionPolicy(mode, work, { extraWritableRoots: [common] }).sandboxPolicy
        .excludeTmpdirEnvVar;
    expect(excludes("auto")).toBe(true);
    expect(excludes("allow_edits")).toBe(false);
  });
});
