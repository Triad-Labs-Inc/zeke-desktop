import { assert, describe, it } from "@effect/vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach } from "vitest";
import {
  type CliExecResult,
  findCliBinary,
  parseCliVersion,
  probeProviderCapability,
} from "../src/runner/adapters/cliDiscovery.ts";
import {
  canonicalizeConfigDir,
  makeCredentialLock,
} from "../src/runner/adapters/credentialLock.ts";
import {
  createJsonRpcTransport,
  JsonRpcTransportError,
} from "../src/runner/adapters/jsonRpcTransport.ts";
import {
  evaluateStudioFileWritePolicy,
  isPathWithinRoot,
  isProtectedStudioWritePath,
  validateGoogleAuthUrl,
  verifyPathContainedInWorkDir,
} from "../src/runner/adapters/pathContainment.ts";

const tempDirs: Array<string> = [];

const makeTempDir = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "zeke-studio-sec-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const ok = (stdout: string, stderr = ""): CliExecResult => ({
  exitCode: 0,
  stdout,
  stderr,
  timedOut: false,
});

const fail = (stderr = "", exitCode = 1): CliExecResult => ({
  exitCode,
  stdout: "",
  stderr,
  timedOut: false,
});

describe("Studio CLI 4-state discovery", () => {
  it("reports not_installed with exact vendor install commands without auto-installing", async () => {
    for (const provider of ["claude-code", "codex", "antigravity"] as const) {
      const cap = await probeProviderCapability(provider, {
        deps: {
          resolvedPath: () => "/usr/bin",
          findBinary: () => null,
        },
      });
      assert.strictEqual(cap.status, "not_installed");
      assert.isNull(cap.binaryPath);
      assert.isNotNull(cap.installCommand);
      assert.isNotNull(cap.authCommand);
    }
  });

  it("skips directories on PATH that happen to share a CLI binary name", () => {
    const dir = makeTempDir();
    const fakeBinDir = path.join(dir, "bin");
    mkdirSync(path.join(fakeBinDir, "claude"), { recursive: true });
    const found = findCliBinary("claude-code", fakeBinDir, dir);
    assert.isNull(found);
  });

  it("reports unsupported_version when Antigravity is below 1.5.1 or Claude/Codex below minimum", async () => {
    assert.strictEqual(parseCliVersion("2.1.346 (Claude Code)"), "2.1.346");
    assert.strictEqual(parseCliVersion("codex-cli 0.177.4"), "0.177.4");
    assert.strictEqual(parseCliVersion("agy 1.5.0"), "1.5.0");

    const agyOld = await probeProviderCapability("antigravity", {
      deps: {
        resolvedPath: () => "/usr/local/bin",
        findBinary: () => "/usr/local/bin/agy",
        execProbe: async () => ok("agy 1.5.0"),
      },
    });
    assert.strictEqual(agyOld.status, "unsupported_version");
    assert.strictEqual(agyOld.version, "1.5.0");
    assert.strictEqual(agyOld.minimumVersion, "1.5.1");

    const codexOld = await probeProviderCapability("codex", {
      deps: {
        resolvedPath: () => "/opt/homebrew/bin",
        findBinary: () => "/opt/homebrew/bin/codex",
        execProbe: async () => ok("codex-cli 0.50.0"),
      },
    });
    assert.strictEqual(codexOld.status, "unsupported_version");
  });

  it("reports signed_out and ready using native CLI auth status probes", async () => {
    const claudeSignedOut = await probeProviderCapability("claude-code", {
      deps: {
        resolvedPath: () => "/Users/test/.local/bin",
        findBinary: () => "/Users/test/.local/bin/claude",
        execProbe: async (_bin, args) =>
          args[0] === "--version"
            ? ok("2.1.346 (Claude Code)")
            : ok(JSON.stringify({ loggedIn: false })),
      },
    });
    assert.strictEqual(claudeSignedOut.status, "signed_out");

    const claudeReady = await probeProviderCapability("claude-code", {
      deps: {
        resolvedPath: () => "/Users/test/.local/bin",
        findBinary: () => "/Users/test/.local/bin/claude",
        execProbe: async (_bin, args) =>
          args[0] === "--version"
            ? ok("2.1.346 (Claude Code)")
            : ok(JSON.stringify({ loggedIn: true, configDirectory: "/Users/test/.claude" })),
      },
    });
    assert.strictEqual(claudeReady.status, "ready");
    // Must stay null for default profile so CLAUDE_CONFIG_DIR is not explicitly exported.
    assert.isNull(claudeReady.configDir);

    const claudeExplicitProfile = await probeProviderCapability("claude-code", {
      configDir: "/Users/test/.claude-work",
      deps: {
        resolvedPath: () => "/Users/test/.local/bin",
        findBinary: () => "/Users/test/.local/bin/claude",
        execProbe: async (_bin, args) =>
          args[0] === "--version"
            ? ok("2.1.346 (Claude Code)")
            : ok(JSON.stringify({ loggedIn: true, configDirectory: "/Users/test/.claude-work" })),
      },
    });
    assert.strictEqual(claudeExplicitProfile.configDir, "/Users/test/.claude-work");

    const codexReady = await probeProviderCapability("codex", {
      deps: {
        resolvedPath: () => "/opt/homebrew/bin",
        findBinary: () => "/opt/homebrew/bin/codex",
        execProbe: async (_bin, args) =>
          args[0] === "--version" ? ok("codex-cli 0.177.4") : ok("Logged in using ChatGPT"),
      },
    });
    assert.strictEqual(codexReady.status, "ready");

    // Scans past leading docs URL and strips trailing punctuation on accounts.google.com URL.
    const agySignedOut = await probeProviderCapability("antigravity", {
      deps: {
        resolvedPath: () => "/usr/local/bin",
        findBinary: () => "/usr/local/bin/agy",
        execProbe: async (_bin, args) =>
          args[0] === "--version"
            ? ok("agy 1.5.1")
            : fail(
                "Docs: https://antigravity.google/docs Sign in at (https://accounts.google.com/o/oauth2/auth?client_id=test).",
              ),
      },
    });
    assert.strictEqual(agySignedOut.status, "signed_out");
    assert.include(
      agySignedOut.detail ?? "",
      "https://accounts.google.com/o/oauth2/auth?client_id=test",
    );
  });
});

describe("Symlink-safe path containment, VFS traversal & Google URL validation", () => {
  it("defeats symlink escapes, symlink/../ VFS traversal, dangling symlinks, and protected folders across all modes", () => {
    const chatDir = makeTempDir();
    const outsideDir = makeTempDir();
    const workDir = path.join(chatDir, "work");
    const inputsDir = path.join(chatDir, "inputs");
    const versionsDir = path.join(chatDir, ".zeke-versions");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(inputsDir, { recursive: true });
    mkdirSync(versionsDir, { recursive: true });
    mkdirSync(path.join(outsideDir, "deep"), { recursive: true });
    mkdirSync(path.join(versionsDir, "art-1"), { recursive: true });

    const existingWorkFile = path.join(workDir, "report.md");
    writeFileSync(existingWorkFile, "# Existing");
    writeFileSync(path.join(inputsDir, "data.csv"), "a,b\n1,2\n");

    // 1. Valid new file in work/ allowed (both relative AND absolute under macOS/symlinked parent!).
    const newFileCheck = verifyPathContainedInWorkDir(workDir, "draft.md", { createOnly: true });
    assert.isTrue(newFileCheck.allowed);
    const absFileCheck = verifyPathContainedInWorkDir(workDir, path.join(workDir, "draft.md"), {
      createOnly: true,
    });
    assert.isTrue(absFileCheck.allowed);

    // Explicit symlinked parent directory ancestor of workDir is allowed, while external alias symlink is denied!
    const parentLink = path.join(makeTempDir(), "parent-link");
    symlinkSync(chatDir, parentLink);
    const symlinkedWorkDir = path.join(parentLink, "work");
    const absViaParentLink = evaluateStudioFileWritePolicy({
      workDir: symlinkedWorkDir,
      targetPath: path.join(symlinkedWorkDir, "draft.md"),
      mode: "allow_edits",
      allowCreateInSupervised: true,
    });
    assert.strictEqual(absViaParentLink.decision, "allow");

    const externalAlias = path.join(makeTempDir(), "sneaky-alias");
    symlinkSync(workDir, externalAlias);
    const viaExternalAlias = evaluateStudioFileWritePolicy({
      workDir,
      targetPath: path.join(externalAlias, "draft.md"),
      mode: "allow_edits",
      allowCreateInSupervised: true,
    });
    assert.strictEqual(viaExternalAlias.decision, "deny");

    // `..`-prefixed filenames inside workDir are allowed, while `..`-prefixed files inside explicit inputsDir are denied.
    assert.isTrue(verifyPathContainedInWorkDir(workDir, "..notes.md").allowed);
    const customInputs = makeTempDir();
    assert.isTrue(
      isProtectedStudioWritePath(workDir, path.join(customInputs, "..secret.csv"), customInputs),
    );
    if (process.platform === "darwin" || process.platform === "win32") {
      // Case-insensitive protected-folder check even before `.zeke-versions/` exists on disk!
      const freshChat = makeTempDir();
      const freshWork = path.join(freshChat, "work");
      mkdirSync(freshWork, { recursive: true });
      assert.isTrue(isProtectedStudioWritePath(freshWork, "../.ZEKE-VERSIONS/art-1/v1.md"));
      assert.isTrue(isProtectedStudioWritePath(freshWork, "../INPUTS/poison.csv"));
    }

    // 2. Existing file in work/ requires approval in Supervised create-only mode, allowed in allow_edits.
    const existingSupervised = verifyPathContainedInWorkDir(workDir, "report.md", {
      createOnly: true,
    });
    assert.isFalse(existingSupervised.allowed);
    assert.strictEqual(existingSupervised.reason, "existing_file_requires_approval");
    assert.isTrue(
      verifyPathContainedInWorkDir(workDir, "report.md", { createOnly: false }).allowed,
    );

    // 3. Direct traversal & symlink escape outside work/ refused.
    assert.strictEqual(
      verifyPathContainedInWorkDir(workDir, "../outside.txt").reason,
      "path_escapes_work_dir",
    );
    symlinkSync(outsideDir, path.join(workDir, "escape-link"));
    assert.isFalse(verifyPathContainedInWorkDir(workDir, "escape-link/evil.txt").allowed);

    // 4. POSIX VFS traversal: `symlink-dir/../pwn.txt` MUST resolve symlink BEFORE `..`!
    symlinkSync(path.join(outsideDir, "deep"), path.join(workDir, "deep-link"));
    const vfsEscape = verifyPathContainedInWorkDir(workDir, "deep-link/../pwn.txt");
    assert.isFalse(vfsEscape.allowed);
    assert.strictEqual(vfsEscape.reason, "path_escapes_work_dir");

    symlinkSync(path.join(versionsDir, "art-1"), path.join(workDir, "ver-link"));
    assert.isTrue(isProtectedStudioWritePath(workDir, "ver-link/../art-2/v1.md", inputsDir));

    // 5. Dangling symlink pointing into `.zeke-versions/` MUST be blocked even in `full_access`!
    symlinkSync(
      path.join(versionsDir, "new-art", "v1.md"),
      path.join(workDir, "dangling-versions-link"),
    );
    assert.isTrue(isProtectedStudioWritePath(workDir, "dangling-versions-link", inputsDir));
    const fullAccessDangling = evaluateStudioFileWritePolicy({
      workDir,
      inputsDir,
      targetPath: "dangling-versions-link",
      mode: "full_access",
      allowCreateInSupervised: true,
    });
    assert.strictEqual(fullAccessDangling.decision, "deny");

    // 6. Protected `.zeke-versions/` and `inputs/` blocked for writes, while `isPathWithinRoot`
    // allows safe reads of `inputs/` (and rejects symlink escapes out of `inputs/`).
    assert.isTrue(isProtectedStudioWritePath(workDir, "../.zeke-versions/art-1/v1.md", inputsDir));
    assert.isTrue(isProtectedStudioWritePath(workDir, "../inputs/data.csv", inputsDir));
    assert.isTrue(isPathWithinRoot(inputsDir, "../inputs/data.csv", workDir));
    symlinkSync(outsideDir, path.join(inputsDir, "bad-input-link"));
    assert.isFalse(isPathWithinRoot(inputsDir, "../inputs/bad-input-link/secret.txt", workDir));

    // 7. On POSIX, backslashes are filename characters (not path separators), so
    // `a\b/../../secret` resolves outside `workDir` and MUST be rejected for both reads and writes!
    if (process.platform !== "win32") {
      mkdirSync(path.join(workDir, "a\\b"), { recursive: true });
      writeFileSync(path.join(chatDir, "secret.txt"), "top-secret");
      assert.isFalse(isPathWithinRoot(workDir, "a\\b/../../secret.txt", workDir));
      assert.isFalse(verifyPathContainedInWorkDir(workDir, "a\\b/../../secret.txt").allowed);
    }

    // 8. Fail-closed on NUL bytes.
    const nulPolicy = evaluateStudioFileWritePolicy({
      workDir,
      inputsDir,
      targetPath: "ok.md\0evil",
      mode: "supervised",
      allowCreateInSupervised: true,
    });
    assert.strictEqual(nulPolicy.decision, "deny");
    if (nulPolicy.decision === "deny") {
      assert.strictEqual(nulPolicy.reason, "invalid_target_path");
    }
  });

  it("strictly validates Google OAuth login URLs to https://accounts.google.com only", () => {
    assert.strictEqual(
      validateGoogleAuthUrl("https://accounts.google.com/o/oauth2/v2/auth?client_id=abc"),
      "https://accounts.google.com/o/oauth2/v2/auth?client_id=abc",
    );
    assert.isNull(validateGoogleAuthUrl("http://accounts.google.com/login"));
    assert.isNull(validateGoogleAuthUrl("https://accounts.google.com.evil.com/login"));
    assert.isNull(validateGoogleAuthUrl("https://accounts.google.com:8443/login"));
    assert.isNull(validateGoogleAuthUrl("https://user:pass@accounts.google.com/login"));
    assert.isNull(validateGoogleAuthUrl("javascript:alert(1)"));
  });
});

describe("CredentialLock RW coordination & canonicalization", () => {
  it("serializes writers against readers with monotonic generation and read-only generationOf", async () => {
    const dir = makeTempDir();
    const realProfile = path.join(dir, "real-profile");
    const aliasProfile = path.join(dir, "alias-profile");
    mkdirSync(realProfile, { recursive: true });
    symlinkSync(realProfile, aliasProfile);

    assert.strictEqual(canonicalizeConfigDir(realProfile), canonicalizeConfigDir(aliasProfile));

    const lock = makeCredentialLock();
    const events: Array<string> = [];
    const locReal = { provider: "codex" as const, configDir: realProfile };
    const locAlias = { provider: "codex" as const, configDir: aliasProfile };

    assert.strictEqual(lock.generationOf(locReal), 0);

    let releaseFirstReader: (() => void) | undefined;
    const firstReaderEntered = new Promise<void>((resolve) => {
      void lock.withReadLock(locReal, async (gen) => {
        events.push(`r1-start:g${gen}`);
        resolve();
        await new Promise<void>((r) => {
          releaseFirstReader = r;
        });
        events.push("r1-end");
      });
    });

    await firstReaderEntered;
    const writerPromise = lock.withWriteLock(
      locAlias,
      async (nextGen) => {
        events.push(`w1:g${nextGen}`);
      },
      5,
    );
    const secondReaderPromise = lock.withReadLock(locReal, async (gen) => {
      events.push(`r2:g${gen}`);
    });

    releaseFirstReader?.();
    await Promise.all([writerPromise, secondReaderPromise]);

    assert.deepStrictEqual(events, ["r1-start:g0", "r1-end", "w1:g5", "r2:g5"]);
    assert.strictEqual(lock.generationOf(locReal), 5);
  });
});

describe("JsonRpcTransport framing, UTF-8 chunking, limits & error handling", () => {
  it("decodes split multi-byte UTF-8 chunks, tolerates non-JSON preamble, and enforces line limits", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const notifications: Array<unknown> = [];
    const responses: Array<string> = [];

    stdin.on("data", (c: Buffer) => {
      responses.push(c.toString("utf8"));
    });

    const transport = createJsonRpcTransport({
      stdin,
      stdout,
      maxLineBytes: 512,
      onNotification: (n) => notifications.push(n),
    });

    // Non-JSON diagnostic preamble ignored cleanly.
    stdout.write("Starting server...\n");

    // Multi-byte UTF-8 emoji split across two Buffer chunks!
    const fullLine = Buffer.from(
      `${JSON.stringify({ jsonrpc: "2.0", method: "note", params: { text: "Hello 🚀 世界" } })}\n`,
      "utf8",
    );
    const emojiStart = fullLine.indexOf(0xf0);
    stdout.write(fullLine.subarray(0, emojiStart + 2));
    stdout.write(fullLine.subarray(emojiStart + 2));

    // Unhandled server request receives -32601 error response.
    stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: "srv-1", method: "unknown/op" })}\n`);

    await new Promise((r) => setImmediate(r));
    assert.deepStrictEqual(notifications, [{ method: "note", params: { text: "Hello 🚀 世界" } }]);
    assert.isTrue(responses.some((r) => r.includes("-32601")));

    // Request timeout rejects with JsonRpcTransportError(-32001).
    let timeoutErr: unknown;
    try {
      await transport.request("slow/op", {}, 25);
    } catch (err) {
      timeoutErr = err;
    }
    assert.instanceOf(timeoutErr, JsonRpcTransportError);
    assert.strictEqual(timeoutErr.code, -32001);

    // Unwritable stdin fails fast instead of waiting for timeout.
    stdin.end();
    stdin.destroy();
    let closedErr: unknown;
    try {
      await transport.request("after/close", {}, 60_000);
    } catch (err) {
      closedErr = err;
    }
    assert.instanceOf(closedErr, JsonRpcTransportError);
    assert.isTrue(transport.isClosed());

    // Line exceeding maxLineBytes closes transport with jsonrpc_line_limit_exceeded.
    const stdin2 = new PassThrough();
    const stdout2 = new PassThrough();
    let closeReason: string | undefined;
    const bounded = createJsonRpcTransport({
      stdin: stdin2,
      stdout: stdout2,
      maxLineBytes: 64,
      onClose: (reason) => {
        closeReason = reason;
      },
    });
    stdout2.write(`${"x".repeat(128)}\n`);
    assert.isTrue(bounded.isClosed());
    assert.strictEqual(closeReason, "jsonrpc_line_limit_exceeded");
  });
});
