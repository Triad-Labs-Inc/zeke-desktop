import type { RunTarget, StudioPermissionMode, StudioProvider } from "@zeke/shared";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { handleAcpPermissionRequest } from "../src/runner/adapters/antigravityPermissions.ts";
import {
  buildClaudeSandboxSettings,
  evaluateClaudeToolPermission,
} from "../src/runner/adapters/claudePermissionMediator.ts";
import {
  mapCodexPermissionPolicy,
  validateCodexFileSystemPermissions,
} from "../src/runner/adapters/codexProtocol.ts";
import type { AdapterApprovalRequest, AdapterRunInput } from "../src/runner/HarnessAdapter.ts";
import {
  evaluateStudioFileWritePolicy,
  verifyPathContainedInWorkDir,
} from "../src/studio/fileWritePolicy.ts";
import { makeAntigravityRunInput } from "./studioAntigravityTestHelpers.ts";
import { cleanupTempDirs, makeTempDir } from "./studioRunnerTestHelpers.ts";

afterEach(cleanupTempDirs);

const targetFor = (provider: StudioProvider, permissionMode: StudioPermissionMode): RunTarget => ({
  providerInstanceId: `${provider}:default`,
  provider,
  model: "model-1",
  options: { permissionMode },
});

/**
 * Studio storage with a thread's worktree, the repository's main checkout
 * (whose `.git` the worktree commits into), and a sibling codebase.
 */
const makeLayout = () => {
  const outer = realpathSync.native(makeTempDir("zeke-roots-"));
  const studioRoot = path.join(outer, "studio");
  const scopeDir = path.join(studioRoot, "acct", "ws");
  const workDir = path.join(scopeDir, "worktrees", "chat-1");
  const libraryDir = path.join(scopeDir, "library");
  const repo = path.join(outer, "code", "zeke-desktop");
  const gitDir = path.join(repo, ".git");
  const sibling = path.join(outer, "code", "api");
  for (const dir of [workDir, libraryDir, gitDir, sibling]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(path.join(workDir, "app.ts"), "export {};\n");
  writeFileSync(path.join(repo, "app.ts"), "export {};\n");
  writeFileSync(path.join(sibling, "server.ts"), "export {};\n");
  writeFileSync(path.join(gitDir, "index"), "");
  return {
    workDir,
    libraryDir,
    repo,
    gitDir,
    sibling,
    protectedRoots: [studioRoot, libraryDir],
    readOnlyRoots: [repo, sibling],
    extraWritableRoots: [gitDir],
  };
};

const allModes: ReadonlyArray<StudioPermissionMode> = [
  "supervised",
  "allow_edits",
  "auto",
  "full_access",
];

describe("Studio write policy: read-only and extra writable roots", () => {
  it("denies writes into a read-only root in every mode, Full access included", () => {
    const layout = makeLayout();
    for (const mode of allModes) {
      for (const target of [
        path.join(layout.sibling, "server.ts"),
        path.join(layout.repo, "app.ts"),
      ]) {
        const decision = evaluateStudioFileWritePolicy({
          workDir: layout.workDir,
          targetPath: target,
          mode,
          protectedRoots: layout.protectedRoots,
          readOnlyRoots: layout.readOnlyRoots,
          extraWritableRoots: layout.extraWritableRoots,
          allowCreateInSupervised: false,
          canEnforceNewFileOnly: false,
        });
        expect(decision).toEqual({ decision: "deny", reason: "read_only_root" });
      }
    }
    // Without the read-only root, Full access would have allowed it.
    const unguarded = evaluateStudioFileWritePolicy({
      workDir: layout.workDir,
      targetPath: path.join(layout.sibling, "server.ts"),
      mode: "full_access",
      protectedRoots: layout.protectedRoots,
      allowCreateInSupervised: false,
    });
    expect(unguarded.decision).toBe("allow");
  });

  it("lets the worktree's Git dir be written like the worktree, and protected roots still win", () => {
    const layout = makeLayout();
    const roots = {
      protectedRoots: layout.protectedRoots,
      readOnlyRoots: layout.readOnlyRoots,
      extraWritableRoots: layout.extraWritableRoots,
    };
    const gitWrite = evaluateStudioFileWritePolicy({
      workDir: layout.workDir,
      targetPath: path.join(layout.gitDir, "index"),
      mode: "allow_edits",
      ...roots,
      allowCreateInSupervised: false,
    });
    expect(gitWrite.decision).toBe("allow");
    expect(
      verifyPathContainedInWorkDir(layout.workDir, path.join(layout.gitDir, "index"), roots)
        .allowed,
    ).toBe(true);

    // Without the extra root, the same write escapes the worktree.
    const escaped = evaluateStudioFileWritePolicy({
      workDir: layout.workDir,
      targetPath: path.join(layout.gitDir, "index"),
      mode: "allow_edits",
      protectedRoots: layout.protectedRoots,
      allowCreateInSupervised: false,
    });
    expect(escaped).toEqual({ decision: "deny", reason: "path_escapes_work_dir" });

    // An "extra" root inside a protected root never opens it.
    for (const mode of allModes) {
      const library = evaluateStudioFileWritePolicy({
        workDir: layout.workDir,
        targetPath: path.join(layout.libraryDir, "pwn.md"),
        mode,
        protectedRoots: layout.protectedRoots,
        extraWritableRoots: [layout.libraryDir],
        allowCreateInSupervised: false,
      });
      expect(library.decision).toBe("deny");
    }

    // An "extra" root enclosing a read-only root is rejected too.
    const enclosingExtra = evaluateStudioFileWritePolicy({
      workDir: layout.workDir,
      targetPath: path.join(layout.sibling, "server.ts"),
      mode: "allow_edits",
      protectedRoots: layout.protectedRoots,
      readOnlyRoots: layout.readOnlyRoots,
      extraWritableRoots: [path.dirname(layout.sibling)],
      allowCreateInSupervised: false,
    });
    expect(enclosingExtra.decision).toBe("deny");

    // Writing in the worktree itself is unchanged.
    const own = evaluateStudioFileWritePolicy({
      workDir: layout.workDir,
      targetPath: "app.ts",
      mode: "allow_edits",
      ...roots,
      allowCreateInSupervised: false,
    });
    expect(own.decision).toBe("allow");
  });

  it("allows a managed repo's worktree Git dir inside studioRoot while still blocking library, imports, and store", () => {
    const outer = realpathSync.native(makeTempDir("zeke-managed-roots-"));
    const studioRoot = path.join(outer, "studio");
    const scopeDir = path.join(studioRoot, "acct", "ws");
    const workDir = path.join(scopeDir, "worktrees", "chat-1");
    const libraryDir = path.join(scopeDir, "library");
    const importsDir = path.join(scopeDir, "imports");
    const storeDir = path.join(scopeDir, "store");
    const managedRepo = path.join(scopeDir, "codebases", "freefall");
    const managedGitDir = path.join(managedRepo, ".git");
    for (const dir of [workDir, libraryDir, importsDir, storeDir, managedGitDir]) {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(path.join(managedRepo, "index.ts"), "export {};\n");
    writeFileSync(path.join(managedGitDir, "index"), "");

    const roots = {
      protectedRoots: [studioRoot, libraryDir, importsDir, storeDir],
      readOnlyRoots: [managedRepo],
      extraWritableRoots: [managedGitDir],
    };

    // Worktree can commit into the managed repo's `.git` inside `<scopeDir>/codebases/<repo>/.git`.
    const gitWrite = evaluateStudioFileWritePolicy({
      workDir,
      targetPath: path.join(managedGitDir, "index"),
      mode: "allow_edits",
      ...roots,
      allowCreateInSupervised: false,
    });
    expect(gitWrite.decision).toBe("allow");

    // Writing to the managed repo's main working tree is still blocked (inside studioRoot / readOnlyRoots).
    const repoWrite = evaluateStudioFileWritePolicy({
      workDir,
      targetPath: path.join(managedRepo, "index.ts"),
      mode: "full_access",
      ...roots,
      allowCreateInSupervised: false,
    });
    expect(repoWrite).toEqual({ decision: "deny", reason: "protected_studio_root" });

    // Protected subdirectories stay blocked even if someone passes them as extraWritableRoots.
    for (const blockedDir of [libraryDir, importsDir, storeDir]) {
      const decision = evaluateStudioFileWritePolicy({
        workDir,
        targetPath: path.join(blockedDir, "secret.txt"),
        mode: "full_access",
        protectedRoots: roots.protectedRoots,
        readOnlyRoots: roots.readOnlyRoots,
        extraWritableRoots: [blockedDir],
        allowCreateInSupervised: false,
      });
      expect(decision.decision).toBe("deny");
    }
  });

  it("keeps the working folder writable when a read-only root holds it", () => {
    const layout = makeLayout();
    const nested = path.join(layout.sibling, "packages", "web");
    mkdirSync(nested, { recursive: true });
    const inside = evaluateStudioFileWritePolicy({
      workDir: nested,
      targetPath: "page.tsx",
      mode: "allow_edits",
      readOnlyRoots: [layout.sibling],
      allowCreateInSupervised: false,
    });
    expect(inside.decision).toBe("allow");
    const outside = evaluateStudioFileWritePolicy({
      workDir: nested,
      targetPath: path.join(layout.sibling, "server.ts"),
      mode: "full_access",
      readOnlyRoots: [layout.sibling],
      allowCreateInSupervised: false,
    });
    expect(outside).toEqual({ decision: "deny", reason: "read_only_root" });
  });
});

describe("Codex sandbox with worktree roots", () => {
  it("adds only the verified Git dir to writable roots, and keeps Full access sandboxed", () => {
    const layout = makeLayout();
    const policy = mapCodexPermissionPolicy("full_access", layout.workDir, layout.protectedRoots, {
      extraWritableRoots: [
        layout.gitDir,
        layout.libraryDir, // inside a protected root
        path.dirname(layout.repo), // holds read-only roots
        layout.sibling, // a read-only root itself
        "relative/.git",
      ],
      readOnlyRoots: layout.readOnlyRoots,
    });
    expect(policy.sandbox).toBe("workspace-write");
    expect(policy.sandboxPolicy).toMatchObject({
      type: "workspaceWrite",
      writableRoots: [layout.workDir, layout.gitDir],
    });

    for (const mode of ["allow_edits", "auto"] as const) {
      const edits = mapCodexPermissionPolicy(mode, layout.workDir, layout.protectedRoots, {
        extraWritableRoots: layout.extraWritableRoots,
        readOnlyRoots: layout.readOnlyRoots,
      });
      expect(edits.sandboxPolicy).toMatchObject({
        writableRoots: [layout.workDir, layout.gitDir],
      });
    }

    // Read-only roots alone keep Full access out of `danger-full-access`.
    const readOnlyOnly = mapCodexPermissionPolicy("full_access", layout.workDir, [], {
      readOnlyRoots: [layout.sibling],
    });
    expect(readOnlyOnly.sandbox).toBe("workspace-write");
    expect(mapCodexPermissionPolicy("full_access", layout.workDir, []).sandbox).toBe(
      "danger-full-access",
    );
  });

  it("refuses a permission grant that writes into a read-only root", () => {
    const layout = makeLayout();
    const refused = validateCodexFileSystemPermissions(
      { write: [layout.sibling] },
      {
        workDir: layout.workDir,
        mode: "full_access",
        protectedRoots: layout.protectedRoots,
        readOnlyRoots: layout.readOnlyRoots,
        extraWritableRoots: layout.extraWritableRoots,
      },
    );
    expect(refused.ok).toBe(false);
  });

  it("fails closed to read-only when a read-only root is nested strictly inside workDir", () => {
    const layout = makeLayout();
    const nestedReadOnly = path.join(layout.workDir, "packages", "nested-repo");
    mkdirSync(nestedReadOnly, { recursive: true });
    for (const mode of ["allow_edits", "auto", "full_access"] as const) {
      const policy = mapCodexPermissionPolicy(mode, layout.workDir, layout.protectedRoots, {
        readOnlyRoots: [nestedReadOnly],
      });
      expect(policy.sandbox).toBe("read-only");
      expect(policy.approvalPolicy).toBe("untrusted");
      expect(policy.sandboxPolicy).toEqual({ type: "readOnly", networkAccess: false });
    }
  });
});

const runInputWithRoots = (
  provider: StudioProvider,
  mode: StudioPermissionMode,
  layout: ReturnType<typeof makeLayout>,
  prompted: Array<AdapterApprovalRequest>,
): AdapterRunInput => ({
  ...makeAntigravityRunInput({
    workDir: layout.workDir,
    protectedRoots: layout.protectedRoots,
    target: targetFor(provider, mode),
    onApproval: async (req) => {
      prompted.push(req);
      return { decision: "denied", decisionNote: null };
    },
  }),
  readOnlyRoots: layout.readOnlyRoots,
  extraWritableRoots: layout.extraWritableRoots,
});

describe("Claude Code with worktree roots", () => {
  it("reads sibling codebases, commits into the Git dir, and never writes a read-only root", async () => {
    const layout = makeLayout();
    const prompted: Array<AdapterApprovalRequest> = [];
    const input = runInputWithRoots("claude-code", "allow_edits", layout, prompted);
    const signal = new AbortController().signal;

    const read = await evaluateClaudeToolPermission(
      input,
      "Read",
      { file_path: path.join(layout.sibling, "server.ts") },
      signal,
    );
    expect(read.behavior).toBe("allow");

    const gitWrite = await evaluateClaudeToolPermission(
      input,
      "Write",
      { file_path: path.join(layout.gitDir, "COMMIT_EDITMSG"), content: "msg" },
      signal,
    );
    expect(gitWrite.behavior).toBe("allow");

    for (const mode of ["allow_edits", "full_access"] as const) {
      const sibling = await evaluateClaudeToolPermission(
        runInputWithRoots("claude-code", mode, layout, prompted),
        "Edit",
        { file_path: path.join(layout.sibling, "server.ts"), old_string: "a", new_string: "b" },
        signal,
      );
      expect(sibling.behavior).toBe("deny");
    }
    expect(prompted).toHaveLength(0);
  });

  it("lets sandboxed commands write the Git dir, denies read-only roots, and stays sandboxed even with readOnlyRoots only", () => {
    const layout = makeLayout();
    const nestedReadOnly = path.join(layout.workDir, "vendor", "api");
    mkdirSync(nestedReadOnly, { recursive: true });
    const sandbox = buildClaudeSandboxSettings(layout.workDir, layout.protectedRoots, {
      extraWritableRoots: [layout.gitDir, layout.libraryDir, path.dirname(layout.sibling)],
      readOnlyRoots: [...layout.readOnlyRoots, nestedReadOnly],
    });
    expect(sandbox?.filesystem?.allowWrite).toEqual([layout.gitDir]);
    expect(sandbox?.filesystem?.denyWrite).toContain(nestedReadOnly);
    expect(sandbox?.filesystem?.denyWrite).toContain(layout.sibling);
    // `layout.repo` holds `layout.gitDir` (`allowWrite`); default-deny-write already blocks
    // writes to `layout.repo` without letting `denyWrite` override `allowWrite`.
    expect(sandbox?.filesystem?.denyWrite).not.toContain(layout.repo);
    expect(sandbox?.filesystem?.denyWrite).toContain(layout.libraryDir);
    expect(sandbox?.allowUnsandboxedCommands).toBe(false);

    // Even with no protectedRoots, readOnlyRoots alone keep the sandbox active.
    const readOnlyOnly = buildClaudeSandboxSettings(layout.workDir, [], {
      readOnlyRoots: [layout.sibling],
    });
    expect(readOnlyOnly?.enabled).toBe(true);
    expect(readOnlyOnly?.allowUnsandboxedCommands).toBe(false);
    expect(readOnlyOnly?.filesystem?.denyWrite).toContain(layout.sibling);
  });
});

const acpRequest = (kind: string, target: string) => ({
  id: 1,
  method: "session/request_permission",
  params: {
    options: [
      { optionId: "allow-once", kind: "allow_once" },
      { optionId: "reject-once", kind: "reject_once" },
    ],
    toolCall: { kind, title: `${kind} ${target}`, locations: [{ path: target }] },
  },
});

describe("Antigravity with worktree roots", () => {
  it("reads a read-only root without asking and refuses writes there in Full access", async () => {
    const layout = makeLayout();
    const prompted: Array<AdapterApprovalRequest> = [];
    const signal = new AbortController().signal;

    const read = await handleAcpPermissionRequest(
      runInputWithRoots("antigravity", "allow_edits", layout, prompted),
      signal,
      acpRequest("read", path.join(layout.sibling, "server.ts")),
    );
    expect(read).toEqual({ outcome: { outcome: "selected", optionId: "allow-once" } });

    const write = await handleAcpPermissionRequest(
      runInputWithRoots("antigravity", "full_access", layout, prompted),
      signal,
      acpRequest("edit", path.join(layout.sibling, "server.ts")),
    );
    expect(write).toEqual({ outcome: { outcome: "selected", optionId: "reject-once" } });
    expect(prompted).toHaveLength(0);

    // Even without protectedRoots, readOnlyRoots still enforce execute checks in full_access.
    const readOnlyOnlyInput: AdapterRunInput = {
      ...makeAntigravityRunInput({
        workDir: layout.workDir,
        protectedRoots: [],
        target: targetFor("antigravity", "full_access"),
        onApproval: async (req) => {
          prompted.push(req);
          return { decision: "denied", decisionNote: null };
        },
      }),
      readOnlyRoots: [layout.sibling],
    };
    const readOnlyOnlyWrite = await handleAcpPermissionRequest(
      readOnlyOnlyInput,
      signal,
      acpRequest("edit", path.join(layout.sibling, "server.ts")),
    );
    expect(readOnlyOnlyWrite).toEqual({
      outcome: { outcome: "selected", optionId: "reject-once" },
    });
  });
});
