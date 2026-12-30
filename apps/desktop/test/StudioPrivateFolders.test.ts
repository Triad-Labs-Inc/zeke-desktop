import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { afterEach, assert, describe, it } from "vitest";
import {
  folderHooks,
  privateFolderDenyRules,
  readOnlyClaudeOptions,
} from "../src/runner/adapters/claudePermissionMediator.ts";
import { handleAcpPermissionRequest } from "../src/runner/adapters/antigravityPermissions.ts";
import {
  type ActiveTurnController,
  createCodexTurnRouter,
} from "../src/runner/adapters/codexRouting.ts";
import { evaluateOpenCodePermissionRequest } from "../src/runner/adapters/opencodeProtocol.ts";
import { evaluatePiToolGate } from "../src/runner/adapters/piProtocol.ts";
import type { AdapterRunInput } from "../src/runner/HarnessAdapter.ts";
import {
  closedPrivateRoots,
  doesCommandNamePrivateFolder,
  doesSearchReachPrivateFolder,
  folderOfGlob,
  isPrivateStudioPath,
  privateFolderNote,
  startOfGlob,
} from "../src/studio/privateFolders.ts";
import { makeCodexRunInput } from "./studioCodexTestHelpers.ts";
import { cleanupTempDirs, makeBaseTarget, makeTempDir } from "./studioRunnerTestHelpers.ts";

afterEach(cleanupTempDirs);

/** App data with a saved message file, and a thread's folder beside it. */
const makeDesk = () => {
  const home = makeTempDir("zeke-private-");
  const appData = path.join(home, "Application Support", "Zeke");
  const cacheFile = path.join(appData, "cache", "cache-1.sqlite");
  const workDir = path.join(home, "work");
  mkdirSync(path.dirname(cacheFile), { recursive: true });
  mkdirSync(workDir);
  writeFileSync(cacheFile, "saved messages");
  writeFileSync(path.join(workDir, "notes.md"), "notes");
  return { home, appData, cacheFile, workDir, privateRoots: [appData] };
};

const signal = new AbortController().signal;
/** Where Antigravity says a call works. */
const at = (file: string) => ({ locations: [{ path: file }] });

const fullAccessInput = (
  provider: "opencode" | "pi" | "antigravity" | "codex",
  desk: ReturnType<typeof makeDesk>,
): AdapterRunInput => {
  const target = makeBaseTarget(undefined, provider);
  return {
    ...makeCodexRunInput({
      workDir: desk.workDir,
      target: { ...target, options: { ...target.options, permissionMode: "full_access" } },
    }),
    privateRoots: desk.privateRoots,
  };
};

describe("Zeke's own app data", () => {
  it("is closed however it is spelled, and nothing beside it is", () => {
    const desk = makeDesk();
    symlinkSync(desk.appData, path.join(desk.workDir, "link"));
    for (const closed of [
      desk.appData,
      desk.cacheFile,
      `${desk.cacheFile}-wal`,
      path.join(desk.appData, "not", "there", "yet"),
      "../Application Support/Zeke/cache/cache-1.sqlite",
      "link/cache/cache-1.sqlite",
    ]) {
      assert.isTrue(isPrivateStudioPath(desk, closed), closed);
    }
    for (const open of [
      "notes.md",
      desk.workDir,
      desk.home,
      `${desk.appData} Notes/a.md`,
      path.join(desk.home, "elsewhere.md"),
      "",
    ]) {
      assert.isFalse(isPrivateStudioPath(desk, open), open);
    }
    assert.isFalse(isPrivateStudioPath({ workDir: desk.workDir }, desk.cacheFile));
    assert.isTrue(isPrivateStudioPath({ workDir: desk.workDir, privateRoots: [homedir()] }, "~/x"));
  });

  it("leaves a run its own folders in it", () => {
    const desk = makeDesk();
    const workDir = path.join(desk.appData, "worktrees", "chat");
    const inputsDir = path.join(desk.appData, "inputs", "run");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(inputsDir, { recursive: true });
    const input = { ...desk, workDir, inputsDir };
    assert.isFalse(isPrivateStudioPath(input, "src/a.ts"));
    assert.isFalse(isPrivateStudioPath(input, path.join(inputsDir, "photo.png")));
    assert.isTrue(isPrivateStudioPath(input, "../../cache/cache-1.sqlite"));
    assert.isTrue(isPrivateStudioPath(input, path.join(desk.appData, "worktrees", "other")));
    assert.isFalse(doesCommandNamePrivateFolder(input, `ls "${workDir}/src"`));
    for (const command of [
      `cat ${workDir}/notes.md ${workDir}/a..b`,
      `cd ${workDir} && go test ./... && git log main..topic`,
      `cp "${inputsDir}/photo.png" "${workDir}"`,
    ]) {
      assert.isFalse(doesCommandNamePrivateFolder(input, command), command);
    }
    for (const command of [
      `cat "${desk.cacheFile}"`,
      `cp "${workDir}/a" "${desk.cacheFile}"`,
      // Out of the run's own folder again, or beside it.
      `cat "${workDir}/../../cache/cache-1.sqlite"`,
      `cat "${workDir}/a b/../../../cache/cache-1.sqlite"`,
      `cat ${workDir}/{a,../../../cache/cache-1.sqlite}`,
      `cd "${workDir}" && cat ../../cache/cache-1.sqlite`,
      `ls "${workDir}/.."`,
      `cat "${workDir}-other/secret"`,
      `cat "${workDir}.old/secret"`,
      `cat "${workDir}"*/secret`,
    ]) {
      assert.isTrue(doesCommandNamePrivateFolder(input, command), command);
    }
    assert.deepStrictEqual(closedPrivateRoots(input), []);
    // A folder that holds the app data is not in it, so it opens nothing.
    assert.isTrue(isPrivateStudioPath({ ...desk, workDir: desk.home }, desk.cacheFile));
  });

  it("is seen in a command that names it", () => {
    const desk = makeDesk();
    const escaped = desk.cacheFile.replaceAll(" ", "\\ ");
    for (const command of [
      `sqlite3 "${desk.cacheFile}" .dump`,
      `cat ${escaped}`,
      `cd '${desk.appData}' && ls`,
      `ls ${desk.home}/./Application" "Support//Zeke`,
    ]) {
      assert.isTrue(doesCommandNamePrivateFolder(desk, command), command);
    }
    assert.isTrue(doesCommandNamePrivateFolder(desk, "ls", path.join(desk.appData, "cache")));
    const atHome = { workDir: desk.workDir, privateRoots: [path.join(homedir(), ".zeke-app")] };
    for (const command of ["ls ~/.zeke-app", 'ls "$HOME/.zeke-app"', "ls ${HOME}/.zeke-app/x"]) {
      assert.isTrue(doesCommandNamePrivateFolder(atHome, command), command);
    }
    for (const command of [`cat "${desk.appData}-notes/a"`, "git status", `ls "${desk.home}"`]) {
      assert.isFalse(doesCommandNamePrivateFolder(desk, command), command);
    }
  });

  it("is reached by a search from a folder above it", () => {
    const desk = makeDesk();
    assert.isTrue(doesSearchReachPrivateFolder(desk, desk.home));
    assert.isTrue(doesSearchReachPrivateFolder(desk, path.dirname(desk.cacheFile)));
    assert.isFalse(doesSearchReachPrivateFolder(desk, desk.workDir));
    assert.strictEqual(folderOfGlob("/a/b c/**/*.sqlite"), "/a/b c/");
    assert.strictEqual(folderOfGlob("*.ts"), "");
    assert.strictEqual(folderOfGlob("/a/b.txt"), "/a/b.txt");
    // A glob is of the folder it is given with, and can lead out of it.
    assert.strictEqual(startOfGlob("../b/*.md", "/a"), "/a/../b/");
    assert.strictEqual(startOfGlob("/b/*.md", "/a"), "/b/");
    assert.strictEqual(startOfGlob("~/b/*.md", "/a"), "~/b/");
    assert.strictEqual(startOfGlob("*.md", "/a"), "");
  });
});

describe("What keeps each harness out of it, also in Full access", () => {
  it("Claude Code: a hook on its file tools, searches and commands", async () => {
    const desk = makeDesk();
    const matcher = folderHooks(desk)?.PreToolUse?.[0];
    const hook = matcher?.hooks[0];
    assert.isDefined(hook);
    const ask = async (tool: string, input: Record<string, unknown>, cwd = desk.workDir) => {
      assert.match(tool, new RegExp(`^(?:${matcher?.matcher})$`, "u"));
      const answer = await hook?.(
        {
          hook_event_name: "PreToolUse",
          tool_name: tool,
          tool_input: input,
          tool_use_id: "call",
          session_id: "session",
          transcript_path: "",
          cwd,
        },
        "call",
        { signal },
      );
      return answer !== undefined &&
        "hookSpecificOutput" in answer &&
        answer.hookSpecificOutput?.hookEventName === "PreToolUse"
        ? answer.hookSpecificOutput.permissionDecisionReason
        : undefined;
    };
    const cache = path.dirname(desk.cacheFile);
    const refused: ReadonlyArray<readonly [string, Record<string, unknown>, string?]> = [
      ["Read", { file_path: desk.cacheFile }],
      ["Read", { file_path: "cache-1.sqlite" }, cache],
      ["Write", { file_path: desk.cacheFile, content: "" }],
      ["Edit", { file_path: desk.cacheFile }],
      ["Glob", { pattern: `${desk.appData}/**/*.sqlite` }],
      ["Glob", { pattern: "*.sqlite", path: cache }],
      ["Grep", { pattern: "secret", path: desk.appData }],
      ["Grep", { pattern: "secret" }, cache],
      ["Grep", { pattern: "secret", path: "" }, cache],
      ["Glob", { pattern: "*.sqlite", path: " " }, cache],
      ["LS", { path: "" }, cache],
      ["Grep", { pattern: "secret", glob: `${desk.appData}/**/*.sqlite` }],
      // A glob is of the call's own folder, not of the shell's.
      ["Glob", { pattern: "Zeke/**", path: path.dirname(desk.appData) }],
      ["Glob", { pattern: "../Application Support/Zeke/**", path: desk.workDir }, desk.home],
      ["Grep", { pattern: "x", glob: "Zeke/cache/*", path: path.dirname(desk.appData) }],
      [
        "Grep",
        { pattern: "x", glob: "../../Application Support/Zeke/**", path: `${desk.home}/a/b` },
      ],
      ["Glob", { pattern: "Zeke/**", path: "../Application Support" }],
      ["Bash", { command: `sqlite3 "${desk.cacheFile}" .dump` }],
    ];
    for (const [tool, input, cwd] of refused) {
      assert.strictEqual(await ask(tool, input, cwd), privateFolderNote, JSON.stringify(input));
    }
    const allowed: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
      ["Read", { file_path: path.join(desk.workDir, "notes.md") }],
      ["Read", { file_path: "notes.md" }],
      ["Write", { file_path: "new.md", content: "" }],
      ["Glob", { pattern: "**/*.md" }],
      ["Grep", { pattern: desk.appData }],
      ["Grep", { pattern: "notes", path: "", glob: "**/*.md" }],
      // Only from the shell's folder would this lead there.
      ["Glob", { pattern: "../Application Support/Zeke/**", path: `${desk.home}/a/b` }],
      ["Bash", { command: "git status" }],
    ];
    for (const [tool, input] of allowed) {
      assert.isUndefined(await ask(tool, input), JSON.stringify(input));
    }
    assert.isUndefined(folderHooks({ workDir: desk.workDir }));
  });

  it("Claude Code: its own rules and sandbox, for searches that start above it", () => {
    const desk = makeDesk();
    const roots = closedPrivateRoots(desk);
    assert.include(roots, desk.appData);
    assert.deepStrictEqual(
      privateFolderDenyRules(desk),
      roots.map((root) => `Read(/${root}/**)`),
    );
    assert.deepStrictEqual(privateFolderDenyRules({ ...desk, privateRoots: ["/a/b (old)"] }), []);
    assert.deepStrictEqual(readOnlyClaudeOptions(desk).sandbox.filesystem?.denyRead, [...roots]);
    assert.isUndefined(
      readOnlyClaudeOptions({ workDir: desk.workDir }).sandbox.filesystem?.denyRead,
    );
  });

  it("Pi: every tool call", async () => {
    const desk = makeDesk();
    const input = fullAccessInput("pi", desk);
    const ask = (toolName: string, call: Record<string, unknown>) =>
      evaluatePiToolGate({ input, signal, gate: { toolName, input: call, cwd: desk.workDir } });
    assert.isFalse(await ask("read", { path: desk.cacheFile }));
    assert.isFalse(await ask("write", { path: desk.cacheFile, content: "" }));
    assert.isFalse(await ask("grep", { pattern: "secret", path: desk.home }));
    assert.isFalse(await ask("find", { pattern: `${desk.appData}/*` }));
    assert.isFalse(await ask("find", { pattern: `${desk.home}/**/*.sqlite` }));
    assert.isFalse(await ask("find", { pattern: "../**/*.sqlite" }));
    assert.isFalse(await ask("grep", { pattern: "secret", glob: `${desk.home}/**` }));
    const [other, inside] = [path.join(desk.home, "other"), path.join(desk.workDir, "src")];
    assert.isFalse(await ask("find", { path: other, pattern: "../Application Support/Zeke/*" }));
    assert.isFalse(await ask("grep", { path: other, pattern: "x", glob: "../**" }));
    // From the search's own folder this stays in the thread's.
    assert.isTrue(await ask("find", { path: inside, pattern: "../*.md" }));
    // What `grep` looks for names no file.
    assert.isTrue(await ask("grep", { pattern: `/.*${desk.appData}` }));
    assert.isFalse(await ask("bash", { command: `cat "${desk.cacheFile}"` }));
    assert.isTrue(await ask("read", { path: "notes.md" }));
    assert.isTrue(await ask("grep", { pattern: "notes" }));
    assert.isTrue(await ask("bash", { command: "cat notes.md" }));
    assert.isTrue(await ask("read", { path: path.join(desk.home, "elsewhere.md") }));
    // Without a path, in the folder Pi is in.
    const askIn = (cwd: string, toolName: string, call: Record<string, unknown> = {}) =>
      evaluatePiToolGate({ input, signal, gate: { toolName, input: call, cwd } });
    const cache = path.dirname(desk.cacheFile);
    assert.isFalse(await askIn(cache, "ls"));
    assert.isFalse(await askIn(cache, "read"));
    for (const cwd of [cache, desk.home]) {
      assert.isFalse(await askIn(cwd, "grep", { pattern: "secret" }));
      assert.isFalse(await askIn(cwd, "find", { pattern: "*.sqlite" }));
    }
    assert.isTrue(await askIn(desk.home, "ls"));
    assert.isTrue(await askIn(desk.workDir, "ls"));
  });

  it("OpenCode: folders outside the thread's own, edits and commands", async () => {
    const desk = makeDesk();
    const input = fullAccessInput("opencode", desk);
    const ask = (
      permission: string,
      patterns: ReadonlyArray<string>,
      metadata: Record<string, unknown> = {},
    ) =>
      evaluateOpenCodePermissionRequest({
        input,
        signal,
        request: { id: "ask", sessionID: "session", permission, patterns, metadata },
        studioMcpActive: false,
      });
    assert.strictEqual(
      await ask("external_directory", [`${path.dirname(desk.cacheFile)}/*`], {
        filepath: desk.cacheFile,
      }),
      "reject",
    );
    assert.strictEqual(await ask("edit", [desk.cacheFile]), "reject");
    assert.strictEqual(await ask("bash", [`cat "${desk.cacheFile}"`]), "reject");
    for (const [permission, pattern] of [
      ["glob", "**/*.sqlite"],
      ["grep", "secret"],
      ["list", desk.home],
    ] as const) {
      // From above it, a search walks into it.
      for (const from of [desk.home, path.dirname(desk.appData), desk.appData]) {
        assert.strictEqual(await ask(permission, [pattern], { path: from }), "reject", permission);
      }
      assert.strictEqual(
        await ask(permission, permission === "list" ? ["."] : [pattern], { path: desk.workDir }),
        "once",
      );
    }
    assert.strictEqual(await ask("glob", [`${desk.home}/**/*.sqlite`]), "reject");
    assert.strictEqual(await ask("grep", ["notes"]), "once");
    // A glob is of the search's own folder; what `grep` looks for names no file.
    const other = { path: path.join(desk.home, "other") };
    const lead = "../Application Support/Zeke/**";
    assert.strictEqual(await ask("glob", [lead], other), "reject");
    assert.strictEqual(await ask("grep", ["x"], { ...other, include: lead }), "reject");
    assert.strictEqual(await ask("grep", ["/.*x"], other), "once");
    // Searches outside the thread's folder come as this, and so does reading a file there.
    for (const above of [desk.home, path.dirname(desk.appData)]) {
      assert.strictEqual(await ask("external_directory", [`${above}/*`]), "reject", above);
      const searched = { filepath: above, parentDir: above };
      assert.strictEqual(await ask("external_directory", [`${above}/*`], searched), "reject");
      const file = { filepath: path.join(above, "notes.md"), parentDir: above };
      assert.strictEqual(await ask("external_directory", [`${above}/*`], file), "once", above);
    }
    // Without a path it starts in the thread's folder, which may be above it too.
    assert.strictEqual(
      await evaluateOpenCodePermissionRequest({
        input: { ...input, workDir: desk.home },
        signal,
        request: { id: "a", sessionID: "s", permission: "grep", patterns: ["x"], metadata: {} },
        studioMcpActive: false,
      }),
      "reject",
    );
    assert.strictEqual(await ask("external_directory", [`${desk.home}/other/*`]), "once");
    assert.strictEqual(await ask("bash", ["git status"]), "once");
    assert.strictEqual(await ask("edit", ["notes.md"]), "once");
  });

  it("Antigravity: whatever it asks about", async () => {
    const desk = makeDesk();
    const input = fullAccessInput("antigravity", desk);
    const ask = async (toolCall: Record<string, unknown>) => {
      const answer = await handleAcpPermissionRequest(input, signal, {
        id: 1,
        method: "session/request_permission",
        params: {
          toolCall,
          options: [
            { optionId: "yes", kind: "allow_once", name: "Allow" },
            { optionId: "no", kind: "reject_once", name: "Reject" },
          ],
        },
      });
      return JSON.stringify(answer).includes('"yes"');
    };
    assert.isFalse(await ask({ kind: "read", title: "Read", ...at(desk.cacheFile) }));
    assert.isFalse(await ask({ kind: "search", title: "Search", ...at(desk.home) }));
    assert.isFalse(
      await ask({
        kind: "execute",
        title: "Run",
        rawInput: { command: `cat "${desk.cacheFile}"` },
      }),
    );
    assert.isTrue(
      await ask({ kind: "read", title: "Read", ...at(path.join(desk.workDir, "notes.md")) }),
    );
    assert.isTrue(await ask({ kind: "execute", title: "Run", rawInput: { command: "ls" } }));
  });

  it("Codex: the commands, edits and wider access it asks about", async () => {
    const desk = makeDesk();
    const router = createCodexTurnRouter();
    const turn: ActiveTurnController = {
      input: fullAccessInput("codex", desk),
      threadId: "thread",
      cancelController: new AbortController(),
      isUserCancelled: () => false,
      fileChangePathsByItemId: new Map(),
      streamedAgentMessageIds: new Set(),
      hasUnkeyedAgentDelta: false,
      turnId: undefined,
      settle: () => undefined,
      settled: false,
    };
    const release = await router.beginTurnStart("thread", turn, signal);
    router.confirmTurnId("thread", turn, "turn");
    const ask = (method: string, params: Record<string, unknown>) =>
      router.handleServerRequest({
        id: 1,
        method,
        params: { threadId: "thread", turnId: "turn", itemId: "item", ...params },
      });
    const command = "item/commandExecution/requestApproval";
    const declined = { decision: "decline" };
    const accepted = { decision: "accept" };
    assert.deepStrictEqual(await ask(command, { command: `cat "${desk.cacheFile}"` }), declined);
    assert.deepStrictEqual(
      await ask(command, {
        command: "cat x",
        commandActions: [{ type: "read", path: desk.cacheFile }],
      }),
      declined,
    );
    assert.deepStrictEqual(await ask(command, { command: "git status" }), accepted);
    const edit = "item/fileChange/requestApproval";
    assert.deepStrictEqual(await ask(edit, { grantRoot: desk.home }), declined);
    assert.deepStrictEqual(await ask(edit, { grantRoot: desk.workDir }), accepted);
    assert.deepStrictEqual(
      await ask("item/permissions/requestApproval", {
        permissions: { fileSystem: { read: [desk.cacheFile] } },
      }),
      { permissions: {}, scope: "turn" },
    );
    release?.();
  });
});
