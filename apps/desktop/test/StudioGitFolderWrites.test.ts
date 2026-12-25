import type { StudioPermissionMode, StudioProvider } from "@zeke/shared";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { handleAcpPermissionRequest } from "../src/runner/adapters/antigravityPermissions.ts";
import { evaluateClaudeToolPermission } from "../src/runner/adapters/claudePermissionMediator.ts";
import { mapCodexPermissionPolicy } from "../src/runner/adapters/codexProtocol.ts";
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
      expect(answers(repo, target), target).toEqual(asksAlways);
      expect(evaluate(repo, target, "full_access").decision, target).toBe("allow");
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
      "objects/HEAD",
    ]) {
      expect(answers(repo, target), target).toEqual(["allow", "allow", "allow"]);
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
      expect(answers(folder, target), target).toEqual(asksAlways);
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
      expect(answers(repo, target), target).toEqual(asksAlways);
    }
    expect(answers(repo, "nested/src/a.ts")).toEqual(["allow", "allow", "allow"]);
  });

  it("knows a repository's folder that isn't called `.git`", () => {
    const folder = makeTempDir("zeke-git-write-");
    git(folder, "init", "--quiet", "--bare", "store");
    mkdirSync(path.join(folder, "app"));
    git(folder, "init", "--quiet", "--separate-git-dir", "app-git", "app");
    for (const target of ["store/config", "store/hooks/pre-push", "app-git/hooks/pre-commit"]) {
      expect(answers(folder, target), target).toEqual(asksAlways);
    }
    expect(answers(folder, "app/main.ts")).toEqual(["allow", "allow", "allow"]);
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
        expect(answers(worktree, target, roots), target).toEqual(asksAlways);
        expect(evaluate(worktree, target, "full_access", roots).decision, target).toBe("allow");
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
      expect(evaluate(repo, "linked/config", mode)).toEqual({
        decision: "deny",
        reason: "symlink_target_forbidden",
      });
      for (const target of ["away/config", path.join(other, ".git", "config")]) {
        expect(evaluate(repo, target, mode), target).toEqual({
          decision: "deny",
          reason: "path_escapes_work_dir",
        });
      }
    }
    for (const mode of [...askingModes, "full_access"] as const) {
      const guarded = path.join(repo, ".git");
      expect(evaluate(repo, ".git/config", mode, { readOnlyRoots: [guarded] })).toEqual({
        decision: "deny",
        reason: "read_only_root",
      });
      expect(evaluate(repo, ".git/config", mode, { protectedRoots: [guarded] })).toEqual({
        decision: "deny",
        reason: "protected_studio_root",
      });
    }
  });
});

type Edit = (
  input: AdapterRunInput,
  paths: readonly [string, ...ReadonlyArray<string>],
) => Promise<boolean>;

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
    edit: async (input, paths) => {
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
        },
      });
      router.unregisterTurn(controller);
      return JSON.stringify(answer) === JSON.stringify({ decision: "accept" });
    },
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

const providers = [
  "claude-code",
  "codex",
  "antigravity",
  "opencode",
  "pi",
] as const satisfies ReadonlyArray<StudioProvider>;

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

describe.skipIf(gitBinary === null).each(providers)("An edit of Git's folder by %s", (provider) => {
  const { edit, name } = edits[provider];

  it("asks in plain words and does what the person says", async () => {
    const repo = makeGitRepo();
    const hook = path.join(repo, ".git", "hooks", "pre-commit");
    for (const mode of askingModes) {
      for (const decision of ["approved", "denied"] as const) {
        const { asked, input } = makeRun(provider, mode, repo, {}, decision);
        expect(await edit(input, [hook]), mode).toBe(decision === "approved");
        expect(asked).toHaveLength(1);
        expect(asked[0]).toMatchObject({
          kind: "file_write",
          title: "Change a repository's Git folder",
          targetPath: hook,
        });
        expect(asked[0]?.plainSummary).toContain(`${name} wants to change ${hook}`);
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
      expect(await edit(input, [path.join(repo, file)]), `${mode} ${file}`).toBe(true);
      expect(asked).toHaveLength(0);
    }
  });

  it("keeps Full access in a worktree as it was", async () => {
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
});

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

describe.skipIf(gitBinary === null)("Codex commands in Auto", () => {
  const writableRootsOf = (
    mode: StudioPermissionMode,
    workDir: string,
    extraWritableRoots: ReadonlyArray<string>,
    readOnlyRoots: ReadonlyArray<string> = [],
  ) => {
    const { sandboxPolicy } = mapCodexPermissionPolicy(mode, workDir, [], {
      extraWritableRoots,
      readOnlyRoots,
    });
    return sandboxPolicy.writableRoots;
  };

  it("may keep commits and branches in the shared Git folder, not change its settings", () => {
    const repo = makeGitRepo();
    const work = realpathSync.native(makeTempDir("zeke-git-write-"));
    const common = path.join(repo, ".git");
    const kept = ["objects", "refs", "logs"].map((name) => path.join(common, name));
    expect(kept.every((folder) => existsSync(folder))).toBe(true);
    expect(writableRootsOf("auto", work, [common])).toEqual([work, ...kept]);
    // Every command asks in one, and none do in the other.
    expect(writableRootsOf("allow_edits", work, [common])).toEqual([work, common]);
    expect(writableRootsOf("full_access", work, [common], [repo])).toEqual([work, common]);
    // A checkout is not a shared Git folder.
    expect(writableRootsOf("auto", work, [repo])).toEqual([work, repo]);
  });

  it("leaves out a folder that is a link or not there", () => {
    const repo = makeGitRepo();
    const work = realpathSync.native(makeTempDir("zeke-git-write-"));
    const common = path.join(repo, ".git");
    const logs = path.join(common, "logs");
    const kept = [work, path.join(common, "objects"), path.join(common, "refs")];
    rmSync(logs, { recursive: true });
    expect(writableRootsOf("auto", work, [common])).toEqual(kept);
    symlinkSync("hooks", logs);
    expect(writableRootsOf("auto", work, [common])).toEqual(kept);
  });
});
