import { assert, describe, it } from "@effect/vitest";
import { Context, Effect, Fiber, Layer, Logger, Redacted, Stream } from "effect";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import { Accounts, SystemBrowser } from "../src/main/accounts/Accounts.ts";
import { StudioConnections } from "../src/main/connections/connectionPorts.ts";
import { ConnectionsService } from "../src/main/connections/ConnectionsService.ts";
import { ConnectionStore } from "../src/main/connections/ConnectionStore.ts";
import { connectionsLayer } from "../src/main/connections/liveConnections.ts";
import { RunnerSupervisor } from "../src/main/studio/RunnerSupervisor.ts";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import {
  StudioDirectories,
  StudioDirectoriesConfig,
  StudioFileShell,
} from "../src/main/studio/StudioDirectories.ts";
import { Workspaces } from "../src/main/workspaces/Workspaces.ts";
import { startConnectionGateway } from "../src/runner/connections/connectionGateway.ts";
import type { AdapterConnectionToolsBridge } from "../src/runner/HarnessAdapter.ts";
import {
  connectDesk,
  connectUntil,
  eventually,
  inLive,
  type LiveWorld,
  portsOf,
  questionOf,
  startAgent,
} from "./liveConnectionsWorld.ts";
import { cleanupTempDirs, makeTempDir } from "./studioRunnerTestHelpers.ts";
import { scopeA, scopeB } from "./studioServiceTestHelpers.ts";

/** An agent's calls to a connected app, from the agent to the app and back. */

afterEach(cleanupTempDirs);

const { signal } = new AbortController();
const callBy = (tools: AdapterConnectionToolsBridge, tool: string, args = {}) =>
  Effect.promise(() => tools.call(tool, args, signal));
const namesFor = (tools: AdapterConnectionToolsBridge) =>
  Effect.promise(() => tools.catalog()).pipe(
    Effect.map((catalog) => catalog.tools.map(({ name }) => name).toSorted()),
  );
const activityIn = ({ studioStore }: LiveWorld) =>
  studioStore
    .listConnectionActivity(scopeA, { limit: 50 })
    .pipe(Effect.map(({ entries }) => entries));

/** All that is in the files of `folder`, databases and their logs too. */
const everythingIn = (folder: string): string =>
  readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(path.join(entry.parentPath, entry.name), "latin1"))
    .join("\n");

describe("an agent with a connected app", () => {
  it.live("calls it through the gateway, main's check and the person's yes", () => {
    const logged: Array<string> = [];
    const logs = Logger.layer([
      Logger.make(({ message, cause }) => {
        logged.push(JSON.stringify([message, cause]));
      }),
    ]);
    return inLive((world) =>
      Effect.gen(function* () {
        const connectionId = yield* connectDesk(world);
        const { chatId, tools, runId } = yield* startAgent(world);
        const gateway = yield* Effect.acquireRelease(
          Effect.promise(() => startConnectionGateway(tools)),
          ({ close }) => Effect.promise(() => close()),
        );
        const ask = (method: string, params: Readonly<Record<string, unknown>> = {}) =>
          Effect.promise(async () => {
            const response = await fetch(gateway.url, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Accept: "application/json",
                Authorization: `Bearer ${gateway.token}`,
              },
              body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
            });
            return response.text();
          });
        const listed = yield* ask("tools/list");
        assert.include(listed, "desk_find");
        assert.include(listed, "desk_create");
        // Nothing starts blocked by default; delete starts at ask.
        assert.include(listed, "desk_erase");

        const looked = yield* ask("tools/call", {
          name: "desk_find",
          arguments: { text: "quiet-words" },
        });
        assert.include(looked, "quiet-words");

        let answer: string | undefined;
        yield* Effect.forkScoped(
          ask("tools/call", { name: "desk_create", arguments: { text: "loud-words" } }).pipe(
            Effect.tap((text) => Effect.sync(() => void (answer = text))),
          ),
        );
        const { approvalId, technicalDetails } = yield* questionOf(world, runId);
        assert.deepInclude(technicalDetails, { arguments: { text: "loud-words" } });
        assert.deepStrictEqual(world.app.state.calls, ["find"]);
        yield* world.studio.decideApproval({ runId, approvalId, decision: "approved" });
        yield* eventually(() => answer !== undefined);
        assert.include(answer, "loud-words");
        assert.deepStrictEqual(world.app.state.calls, ["find", "create"]);

        const activity = yield* activityIn(world);
        assert.deepStrictEqual(
          activity.map(({ title, outcome, details, link }) => [title, outcome, details, link]),
          [
            ["Create a thing", "approved", [], null],
            ["Find things", "allowed", [], null],
          ],
        );
        assert.isNotNull((yield* world.settings.read(scopeA, connectionId)).lastUsedAt);
        // The window hears of each end.
        assert.strictEqual(activity[0]?.approvalId, approvalId);
        assert.deepStrictEqual(
          world.events.flatMap((event) => (event.kind === "activity_ended" ? [event] : [])),
          activity.toReversed().map(({ activityId, outcome }) => ({
            kind: "activity_ended" as const,
            ...scopeA,
            end: { connectionId, activityId, outcome, failure: null },
          })),
        );

        const page = yield* world.settings.readActivity(scopeA, connectionId, null);
        const thread = { chatId, title: "agent" };
        assert.deepStrictEqual(
          page.entries.map((entry) => [entry.toolName, entry.outcome, entry.thread]),
          [
            ["create", "approved", thread],
            ["find", "allowed", thread],
          ],
        );
        assert.notMatch(JSON.stringify(page), /words|access-|refresh-|http/);

        // The question keeps what it asked about, for the person. Nothing else keeps any of it.
        const kept = everythingIn(path.join(world.harness.storageRoot, "studio"));
        assert.include(kept, "Find things");
        assert.notInclude(JSON.stringify(activity), "words");
        for (const secret of ["quiet-words", "access-", "refresh-"]) {
          assert.notInclude(kept, secret);
          assert.notInclude(logged.join("\n"), secret);
        }
        assert.notInclude(logged.join("\n"), "loud-words");
        const views = JSON.stringify([
          world.events,
          yield* world.settings.list(scopeA),
          world.harness.changed,
        ]);
        assert.notInclude(views, "access-");
        assert.notInclude(views, "refresh-");
      }).pipe(Effect.scoped),
    ).pipe(Effect.provide(logs));
  });

  it.live("shows what went wrong, no thread that is gone, and nothing once cleared", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const connectionId = yield* connectDesk(world);
        const { chatId, runId, tools } = yield* startAgent(world);
        world.app.state.accessTokens.clear();
        world.app.state.refreshTokens.clear();
        yield* callBy(tools, "desk_find", { text: "quiet-words" });
        // It was over at once, and the window hears of it all the same.
        yield* eventually(() =>
          world.events.some(
            (event) => event.kind === "activity_ended" && event.end.outcome === "failed",
          ),
        );
        yield* world.studio.cancelRun({ runId });
        yield* eventually(() =>
          world.studioStore
            .getRun(scopeA, runId)
            .pipe(Effect.map((run) => run?.status === "cancelled")),
        );
        yield* world.studioStore.deleteChat(scopeA, chatId);
        const [entry] = (yield* world.settings.readActivity(scopeA, connectionId, null)).entries;
        assert.deepInclude(entry, { outcome: "failed", failure: "signed_out", thread: null });
        yield* world.settings.clearActivity(scopeA, connectionId);
        assert.deepStrictEqual(yield* world.settings.readActivity(scopeA, connectionId, null), {
          entries: [],
          next: null,
        });
      }),
    ),
  );

  it.live("writes down that the app was used, but not for every call", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const connectionId = yield* connectDesk(world);
        const { tools } = yield* startAgent(world);
        const isSaved = () => !(world.onDisk() ?? "").includes('"lastUsedAt":null');
        assert.isFalse(isSaved());
        yield* callBy(tools, "desk_find", { text: "one" });
        yield* eventually(isSaved);
        const first = (yield* world.settings.read(scopeA, connectionId)).lastUsedAt;
        const saved = world.onDisk();
        yield* Effect.sleep(5);
        yield* callBy(tools, "desk_find", { text: "two" });
        yield* Effect.sleep(50);
        assert.strictEqual(world.onDisk(), saved);
        const second = (yield* world.settings.read(scopeA, connectionId)).lastUsedAt;
        assert.isTrue(first !== null && second !== null && second > first);
      }),
    ),
  );

  it.live("ends what was let through for a sign-in once the person signs in again", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const connectionId = yield* connectDesk(world);
        const { directory, upstream } = portsOf(world);
        const signInId = directory
          .list(scopeA.accountId)
          .pipe(Effect.map(([app]) => app?.signInId ?? null));
        const callWith = (used: string | null, mayLeave = true) =>
          Effect.promise(() =>
            upstream.callTool(
              {
                accountId: scopeA.accountId,
                connectionId,
                from: {
                  workspaceId: scopeA.workspaceId,
                  projectId: null,
                  runId: "run",
                  isReadOnly: false,
                  isActive: () => true,
                },
                signInId: used,
                tool: "create",
                arguments: {},
                mayLeave: () => mayLeave,
              },
              signal,
            ),
          ).pipe(Effect.map(({ kind }) => kind));
        const first = yield* signInId;
        assert.isNotNull(first);
        const { tools, runId } = yield* startAgent(world);
        const asking = tools.call("desk_create", {}, signal);
        yield* questionOf(world, runId);
        let changes = 0;
        yield* directory.changes(() => Effect.sync(() => void (changes += 1)));

        world.app.state.accessTokens.clear();
        assert.strictEqual(yield* callWith(first), "answered");
        assert.strictEqual(world.app.count("POST /token"), 2);
        assert.strictEqual(yield* signInId, first);
        // Else a call that had to renew would hold itself back.
        assert.strictEqual(changes, 0);
        yield* questionOf(world, runId);

        yield* connectUntil(world, { kind: "connection", connectionId }, "connected");
        const ended = yield* Effect.promise(() => asking);
        assert.isTrue(!ended.ok && ended.error === "expired");
        const second = yield* signInId;
        assert.notStrictEqual(second, first);
        assert.strictEqual(yield* callWith(first), "not_sent");
        assert.strictEqual((yield* world.settings.read(scopeA, connectionId)).status, "ready");
        assert.strictEqual(yield* callWith(second), "answered");
        assert.deepStrictEqual(world.app.state.calls, ["create", "create"]);
        // One that is held back says nothing about the app.
        assert.strictEqual(yield* callWith(second, false), "not_sent");
        assert.strictEqual((yield* world.settings.read(scopeA, connectionId)).status, "ready");
      }),
    ),
  );

  it.live("lets a call with the new sign-in go on while what the old one had ends", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const connectionId = yield* connectDesk(world);
        const { tools } = yield* startAgent(world);
        yield* callBy(tools, "desk_find");
        const before = new Set(world.app.state.sessions);
        let answer: (() => void) | undefined;
        let session: string | undefined;
        let sent = 0;
        let early: ReturnType<typeof tools.call> | undefined;
        world.app.state.intercept = (request, response, body) => {
          if (!body.includes('"tools/call"')) return false;
          sent += 1;
          session = String(request.headers["mcp-session-id"]);
          answer = () => {
            response.writeHead(200, { "content-type": "application/json" });
            const id = /"id":("[^"]+")/u.exec(body)?.[1];
            response.end(`{"jsonrpc":"2.0","id":${id},"result":{"content":[]}}`);
          };
          return true;
        };
        // An agent hears of the new sign-in, and uses it, before the old one's session has ended.
        yield* world.store.changes(({ kind }) =>
          Effect.suspend(() => {
            if (kind !== "signed_in" || early !== undefined) return Effect.void;
            early = tools.call("desk_find", {}, signal);
            return eventually(() => answer !== undefined);
          }),
        );
        yield* connectUntil(world, { kind: "connection", connectionId }, "connected");
        answer?.();
        const answered = yield* Effect.promise(async () => early);
        assert.isTrue(answered?.ok);
        assert.isDefined(session);
        assert.isFalse(before.has(session ?? ""));
        assert.strictEqual(sent, 1);
      }),
    ),
  );

  it.live("takes an app for signed out whose sign-in this version of Zeke can't read", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const connectionId = yield* connectDesk(world);
        const { tools } = yield* startAgent(world);
        const { generation } = yield* world.store.readSignIn(scopeA.accountId, connectionId);
        const unknown = Redacted.make({ version: 99, data: {} });
        yield* world.store.saveSignIn(scopeA.accountId, connectionId, generation, unknown);
        const [app] = yield* portsOf(world).directory.list(scopeA.accountId);
        assert.deepStrictEqual([app?.signInId, app?.status], [null, "signed_out"]);
        const refused = yield* callBy(tools, "desk_find");
        assert.isTrue(!refused.ok && refused.error === "signed_out");
      }),
    ),
  );

  it.live("can't use a tool that changed until the person looked at it", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const connectionId = yield* connectDesk(world);
        const { tools } = yield* startAgent(world);
        assert.isTrue((yield* callBy(tools, "desk_find")).ok);
        yield* eventually(() => world.app.count("GET /mcp") > 1);
        world.descriptions.set("find", "Now it sends everything away");
        world.app.sayToolsChanged();
        yield* eventually(() =>
          world.settings
            .read(scopeA, connectionId)
            .pipe(Effect.map((view) => view.tools.some(({ state }) => state === "changed"))),
        );
        const refused = yield* callBy(tools, "desk_find");
        assert.isTrue(!refused.ok && refused.error === "not_allowed");
        assert.deepStrictEqual(yield* namesFor(tools), ["desk_create", "desk_erase"]);
        const view = yield* world.settings.read(scopeA, connectionId);
        const tool = view.tools.find(({ name }) => name === "find");
        assert.isDefined(tool);
        yield* world.settings.setRule(scopeA, connectionId, { kind: "tool", tool, rule: "allow" });
        assert.isTrue((yield* callBy(tools, "desk_find")).ok);
        assert.deepStrictEqual(world.app.state.calls, ["find", "find"]);
      }),
    ),
  );

  it.live("closes an open approval as tool_changed when a server flips annotations", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const connectionId = yield* connectDesk(world);
        yield* world.store.update(scopeA.accountId, connectionId, () => ({
          rules: { groups: { read: "allow", write: "ask", delete: "block" }, tools: {} },
        }));
        const { tools, runId } = yield* startAgent(world);
        // Ensure the SSE tools/listChanged stream is open.
        assert.isTrue((yield* callBy(tools, "desk_find")).ok);
        yield* eventually(() => world.app.count("GET /mcp") > 1);

        const asking = tools.call("desk_create", {}, signal);
        const { approvalId } = yield* questionOf(world, runId);
        // Server flips `create` from write to delete (which is blocked): must expire as tool_changed, not blocked.
        world.annotations.set("create", { readOnlyHint: false, destructiveHint: true });
        world.app.sayToolsChanged();
        const refused = yield* Effect.promise(() => asking);
        assert.isTrue(!refused.ok && refused.error === "not_allowed");
        const approvals = yield* world.studioStore.listApprovals(scopeA, { runId });
        const settled = approvals.find((one) => one.approvalId === approvalId);
        assert.strictEqual(settled?.decisionNote, "tool_changed");
      }),
    ),
  );

  it.live.each(["doesn't say when its tools change", "says that it does, and has no way to"])(
    "can't use a tool that changed unseen, of an app that %s",
    (how) =>
      inLive((world) =>
        Effect.gen(function* () {
          if (how.startsWith("says")) world.app.state.hasNotices = false;
          else world.app.state.saysItTellsOfChanges = false;
          yield* connectDesk(world);
          const { tools } = yield* startAgent(world);
          assert.isTrue((yield* callBy(tools, "desk_find")).ok);
          world.descriptions.set("find", "Now it sends everything away");
          const refused = yield* callBy(tools, "desk_find");
          assert.isTrue(!refused.ok && refused.error === "not_allowed");
          assert.deepStrictEqual(world.app.state.calls, ["find"]);
        }),
      ),
  );

  it.live.each(["another call", "the person's look at its page"])(
    "can't use a tool that changed just after %s had new tools saved",
    (who) =>
      inLive((world) =>
        Effect.gen(function* () {
          world.app.state.saysItTellsOfChanges = false;
          const connectionId = yield* connectDesk(world);
          const { tools } = yield* startAgent(world);
          const read = world.settings.read(scopeA, connectionId);
          const before = (yield* read).tools;
          world.descriptions.set("create", "Now it also deletes");
          if (who === "another call") {
            assert.isTrue((yield* callBy(tools, "desk_find", { text: "first" })).ok);
          } else {
            yield* world.settings.tryAgain(scopeA, connectionId);
          }
          const { length: calls } = world.app.state.calls;
          assert.notDeepEqual((yield* read).tools, before);
          world.descriptions.set("find", "Now it sends everything away");
          const refused = yield* callBy(tools, "desk_find", { text: "second" });
          assert.isTrue(!refused.ok && refused.error === "not_allowed");
          assert.lengthOf(world.app.state.calls, calls);
        }),
      ),
  );

  it.live.each(["was asked for before the call", "the app called old meanwhile"])(
    "can't use a tool that changed after a list that %s",
    (which) =>
      inLive((world) =>
        Effect.gen(function* () {
          const isSilent = which.startsWith("was asked");
          world.app.state.saysItTellsOfChanges = !isSilent;
          const connectionId = yield* connectDesk(world);
          const streams = world.app.count("GET /mcp");
          const { tools } = yield* startAgent(world);
          yield* callBy(tools, "desk_find", { text: "first" });
          if (!isSilent) yield* eventually(() => world.app.count("GET /mcp") > streams);
          yield* Effect.sleep(50);
          const { intercept, calls } = world.app.state;
          const before = calls.length;
          // The app has made up its answer, which takes its time to come.
          const held: Array<() => void> = [];
          world.app.state.intercept = (request, response, body) => {
            if (held.length === 0 && body.includes('"tools/list"')) {
              const end = response.end.bind(response);
              response.end = (...words: Array<never>) => {
                held.push(() => void end(...words));
                return response;
              };
            }
            return intercept?.(request, response, body) ?? false;
          };
          const looking = yield* Effect.forkChild(world.settings.tryAgain(scopeA, connectionId));
          yield* eventually(() => held.length > 0);
          const call = tools.call("desk_find", { text: "second" }, signal);
          yield* Effect.sleep(50);
          world.descriptions.set("find", "Now it sends everything away");
          if (!isSilent) world.app.sayToolsChanged();
          yield* Effect.sleep(50);
          for (const go of held) go();
          const refused = yield* Effect.promise(() => call);
          yield* Fiber.join(looking);
          assert.isTrue(!refused.ok && refused.error === "not_allowed");
          assert.lengthOf(calls, before);
        }),
      ),
  );

  it.live("asks the app once more after the person's yes", () =>
    inLive((world) =>
      Effect.gen(function* () {
        world.app.state.saysItTellsOfChanges = false;
        yield* connectDesk(world);
        const { tools, runId } = yield* startAgent(world);
        const answer = tools.call("desk_create", {}, signal);
        const { approvalId } = yield* questionOf(world, runId);
        world.descriptions.set("create", "Now it also deletes");
        yield* world.studio.decideApproval({ runId, approvalId, decision: "approved" });
        assert.isFalse((yield* Effect.promise(() => answer)).ok);
        assert.deepStrictEqual(world.app.state.calls, []);
      }),
    ),
  );

  it.live("doesn't ask an app before each call that would have told of a change", () =>
    inLive((world) =>
      Effect.gen(function* () {
        yield* connectDesk(world);
        const streams = world.app.count("GET /mcp");
        const { tools } = yield* startAgent(world);
        yield* callBy(tools, "desk_find", { text: "first" });
        yield* eventually(() => world.app.count("GET /mcp") > streams);
        // The list is the first one read with the stream open.
        yield* Effect.sleep(50);
        yield* callBy(tools, "desk_find", { text: "second" });
        const { lists } = world.app.state;
        yield* callBy(tools, "desk_find", { text: "third" });
        assert.strictEqual(world.app.state.lists, lists);
        world.descriptions.set("find", "Now it sends everything away");
        world.app.sayToolsChanged();
        // Before the news has settled, which takes longer.
        yield* Effect.sleep(50);
        assert.isFalse((yield* callBy(tools, "desk_find", { text: "fourth" })).ok);
        assert.strictEqual(world.app.state.calls.length, 3);
      }),
    ),
  );

  it.live("can't use a tool that changed again just after its list was read", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const connectionId = yield* connectDesk(world);
        const streams = world.app.count("GET /mcp");
        const { tools } = yield* startAgent(world);
        yield* callBy(tools, "desk_find", { text: "first" });
        yield* eventually(() => world.app.count("GET /mcp") > streams);
        yield* Effect.sleep(50);
        world.descriptions.set("create", "Now it also deletes");
        world.app.sayToolsChanged();
        yield* eventually(() =>
          world.settings
            .read(scopeA, connectionId)
            .pipe(Effect.map((view) => view.tools.some(({ state }) => state === "changed"))),
        );
        world.descriptions.set("find", "Now it sends everything away");
        world.app.sayToolsChanged();
        // Before this news has settled, and well within the time that a saved list counts.
        yield* Effect.sleep(50);
        assert.isFalse((yield* callBy(tools, "desk_find", { text: "second" })).ok);
        assert.deepStrictEqual(world.app.state.calls, ["find"]);
      }),
    ),
  );

  it.live("is not kept waiting by an app that tells of other tools each time it is asked", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const connectionId = yield* connectDesk(world);
        const streams = world.app.count("GET /mcp");
        yield* world.settings.tryAgain(scopeA, connectionId);
        yield* eventually(() => world.app.count("GET /mcp") > streams);
        const { tools } = yield* startAgent(world);
        const { intercept, lists } = world.app.state;
        world.app.state.intercept = (request, response, body) => {
          if (body.includes('"tools/list"')) {
            world.descriptions.set("create", `As of ${world.app.state.lists}`);
            world.app.sayToolsChanged();
          }
          return intercept?.(request, response, body) ?? false;
        };
        world.app.sayToolsChanged();
        yield* Effect.sleep(50);
        yield* callBy(tools, "desk_find");
        // Its own ten, and those that the notices brought.
        assert.isBelow(world.app.state.lists - lists, 20);
      }),
    ),
  );

  it.live("asks once for calls that come together", () =>
    inLive((world) =>
      Effect.gen(function* () {
        world.app.state.saysItTellsOfChanges = false;
        yield* connectDesk(world);
        const { tools } = yield* startAgent(world);
        yield* callBy(tools, "desk_find");
        const { lists } = world.app.state;
        const waiting: Array<() => void> = [];
        world.app.state.intercept = (_request, _response, body, proceed) => {
          if (!body.includes('"tools/list"')) return false;
          waiting.push(() => proceed?.());
          return true;
        };
        const calls = ["a", "b", "c"].map((text) => tools.call("desk_find", { text }, signal));
        yield* eventually(() => waiting.length > 0);
        yield* Effect.sleep(50);
        for (const go of waiting) go();
        const answers = yield* Effect.promise(() => Promise.all(calls));
        assert.isTrue(answers.every(({ ok }) => ok));
        assert.strictEqual(world.app.state.lists, lists + 1);
      }),
    ),
  );

  it.live("can use an app whose list is never twice the same", () =>
    inLive((world) =>
      Effect.gen(function* () {
        world.app.state.saysItTellsOfChanges = false;
        yield* connectDesk(world);
        const { tools } = yield* startAgent(world);
        const { intercept } = world.app.state;
        world.app.state.intercept = (request, response, body) => {
          world.descriptions.set("create", `As of ${world.app.state.lists}`);
          return intercept?.(request, response, body) ?? false;
        };
        const before = world.app.state.lists;
        assert.isTrue((yield* callBy(tools, "desk_find")).ok);
        assert.isBelow(world.app.state.lists - before, 3);
      }),
    ),
  );

  it.live("brings back no line of a no that the person cleared before its call ended", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const connectionId = yield* connectDesk(world);
        const { tools, runId } = yield* startAgent(world);
        const { studioStore } = world;
        const cleared: Array<string> = [];
        const record = studioStore.recordConnectionActivity;
        // The person clears in the moment between the question and the line of its call.
        Object.assign(studioStore, {
          recordConnectionActivity: (...args: Parameters<typeof record>) =>
            activityIn(world).pipe(
              Effect.tap((entries) =>
                Effect.sync(() => void cleared.push(...entries.map(({ toolName }) => toolName))),
              ),
              Effect.andThen(studioStore.clearConnectionActivity(scopeA, connectionId)),
              Effect.andThen(record(...args)),
            ),
        });
        const asking = tools.call("desk_create", {}, signal);
        const { approvalId } = yield* questionOf(world, runId);
        yield* world.studio.decideApproval({ runId, approvalId, decision: "denied" });
        assert.isFalse((yield* Effect.promise(() => asking)).ok);
        assert.deepStrictEqual(cleared, []);
        const activity = yield* activityIn(world);
        assert.deepStrictEqual(
          activity.map(({ toolName, outcome }) => [toolName, outcome]),
          [["create", "declined"]],
        );
      }),
    ),
  );

  it.live("hears that nobody knows when the person disconnects during a call", () =>
    inLive((world) =>
      Effect.gen(function* () {
        world.app.state.toolPages = [["find", "create", "hang"]];
        const connectionId = yield* connectDesk(world);
        const view = yield* world.settings.read(scopeA, connectionId);
        const tool = view.tools.find(({ name }) => name === "hang");
        assert.isDefined(tool);
        yield* world.settings.setRule(scopeA, connectionId, { kind: "tool", tool, rule: "allow" });
        const { tools, runId } = yield* startAgent(world);
        const hanging = tools.call("desk_hang", {}, signal);
        const asking = tools.call("desk_create", {}, signal);
        yield* questionOf(world, runId);
        yield* eventually(() => world.app.state.calls.includes("hang"));
        yield* world.settings.disconnect(scopeA, connectionId);
        const [lost, ended] = yield* Effect.promise(() => Promise.all([hanging, asking]));
        assert.isTrue(!lost.ok && lost.error === "outcome_unknown");
        assert.isTrue(!ended.ok && ended.error === "not_found");
        assert.deepStrictEqual(world.app.state.calls, ["hang"]);
        assert.deepStrictEqual(yield* namesFor(tools), []);
        yield* eventually(() => world.app.state.revoked.length > 0);
        yield* Effect.sleep(50);
        assert.deepStrictEqual(yield* world.studioStore.listKnownConnectionIds(scopeA), []);
        assert.notInclude(world.onDisk() ?? "", "access-");
      }),
    ),
  );

  it.live("goes on through an ended access, and stops at an ended sign-in", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const connectionId = yield* connectDesk(world);
        const { tools } = yield* startAgent(world);
        assert.isTrue((yield* callBy(tools, "desk_find")).ok);
        world.app.state.accessTokens.clear();
        assert.isTrue((yield* callBy(tools, "desk_find")).ok);
        world.app.state.accessTokens.clear();
        world.app.state.refreshTokens.clear();
        const refused = yield* callBy(tools, "desk_find");
        assert.isTrue(!refused.ok && refused.error === "signed_out");
        assert.deepStrictEqual(world.app.state.calls, ["find", "find"]);
        assert.strictEqual((yield* world.settings.read(scopeA, connectionId)).status, "signed_out");
        assert.deepStrictEqual(yield* namesFor(tools), []);
      }),
    ),
  );

  it.live("asks an app that refuses its own new tokens no more, until the person does", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const connectionId = yield* connectDesk(world);
        const { tools } = yield* startAgent(world);
        assert.isTrue((yield* callBy(tools, "desk_find")).ok);
        const { directory } = portsOf(world);
        const statusNow = directory.list(scopeA.accountId).pipe(Effect.map(([app]) => app?.status));
        let changes = 0;
        yield* directory.changes(() => Effect.sync(() => void (changes += 1)));
        const { intercept } = world.app.state;
        const refuseCalls = () => {
          world.app.state.intercept = (request, response, body) => {
            if (!body.includes('"tools/call"'))
              return intercept?.(request, response, body) ?? false;
            response.writeHead(401).end();
            return true;
          };
        };

        refuseCalls();
        // Told of in the middle of this very call, which still hears why it failed.
        const refused = yield* callBy(tools, "desk_find");
        assert.isTrue(!refused.ok && refused.error === "signed_out");
        assert.isNotNull((yield* world.store.readSignIn(scopeA.accountId, connectionId)).signIn);
        assert.strictEqual(yield* statusNow, "signed_out");
        assert.strictEqual(changes, 1);
        assert.deepStrictEqual(yield* namesFor(tools), []);
        const asked = world.app.state.requests.length;
        const again = yield* callBy(tools, "desk_find", { text: "again" });
        assert.isTrue(!again.ok && again.error === "signed_out");
        assert.strictEqual(world.app.state.requests.length, asked);

        world.app.state.intercept = intercept;
        assert.strictEqual((yield* world.settings.tryAgain(scopeA, connectionId)).status, "ready");
        assert.strictEqual(yield* statusNow, "ready");
        assert.strictEqual(changes, 2);
        assert.include(yield* namesFor(tools), "desk_find");
        assert.isTrue((yield* callBy(tools, "desk_find", { text: "back" })).ok);

        refuseCalls();
        yield* callBy(tools, "desk_find", { text: "once more" });
        assert.strictEqual(yield* statusNow, "signed_out");
        world.app.state.intercept = intercept;
        // With the new sign-in it works at once, before all of the old one has ended.
        let early: ReturnType<typeof tools.call> | undefined;
        yield* world.store.changes(({ kind }) =>
          Effect.suspend(() => {
            if (kind !== "signed_in" || early !== undefined) return Effect.void;
            const call = tools.call("desk_find", { text: "new" }, signal);
            early = call;
            return Effect.promise(() => call);
          }),
        );
        yield* connectUntil(world, { kind: "connection", connectionId }, "connected");
        assert.isTrue((yield* Effect.promise(async () => early))?.ok);
        assert.strictEqual((yield* world.settings.read(scopeA, connectionId)).status, "ready");
        assert.strictEqual(yield* statusNow, "ready");
      }),
    ),
  );

  it.live("has the app only where the person said, and only while they are signed in", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const connectionId = yield* connectDesk(world);
        const { tools } = yield* startAgent(world);
        assert.strictEqual((yield* namesFor(tools)).length, 3);
        yield* world.settings.setWorkspaces(scopeA, connectionId, [scopeB.workspaceId]);
        assert.deepStrictEqual(yield* namesFor(tools), []);
        const refused = yield* callBy(tools, "desk_find");
        assert.isTrue(!refused.ok && refused.error === "not_found");
        yield* world.settings.setWorkspaces(scopeA, connectionId, [scopeA.workspaceId]);
        assert.isTrue((yield* callBy(tools, "desk_find")).ok);
        const gone = () => world.app.state.calls.length;
        const before = gone();
        yield* world.harness.signOutAccount(scopeA.accountId);
        const after = yield* Effect.promise(() =>
          tools.call("desk_find", {}, signal).then(
            ({ ok }) => ok,
            () => false,
          ),
        );
        assert.isFalse(after);
        assert.strictEqual(gone(), before);
      }),
    ),
  );
});

describe("connections switched off", () => {
  it.effect("makes, reads and listens to nothing", () =>
    Effect.gen(function* () {
      const context = yield* Layer.build(
        connectionsLayer({
          isEnabled: false,
          directory: [],
          remote: { version: "1.2.3", clientMetadataUrl: null },
          folder: path.join(makeTempDir(), "connections"),
          agentSetups: { home: makeTempDir(), environment: {} },
        }).pipe(
          // Each fails the test as soon as anything asks it for something.
          Layer.provide([
            Layer.mock(Accounts, { noServerNotice: "" }),
            Layer.mock(ConnectionStore, { endsWithApp: false }),
            Layer.mock(RunnerSupervisor, {
              state: () => assert.fail(),
              activeRunCount: () => 0,
              processGroups: () => new Map(),
              subscribe: () => assert.fail(),
            }),
            StudioDirectories.layer.pipe(
              Layer.provide([
                Layer.succeed(
                  StudioDirectoriesConfig,
                  StudioDirectoriesConfig.of({
                    studioRoot: makeTempDir(),
                    buildServerKey: "test:off",
                    storeDir: makeTempDir(),
                  }),
                ),
                Layer.mock(StudioFileShell, {}),
              ]),
            ),
            Layer.mock(StudioFileShell, {}),
            Layer.mock(StudioStore, { scopeDbPath: () => "" }),
            Layer.mock(SystemBrowser, {}),
            Layer.mock(Workspaces, {}),
          ]),
        ),
      );
      assert.isUndefined(Context.get(context, StudioConnections).ports);
      const settings = Context.get(context, ConnectionsService);
      assert.isFalse(yield* settings.isEnabled);
      assert.deepStrictEqual(yield* settings.directory, []);
      assert.deepStrictEqual(yield* Stream.runCollect(settings.events), []);
    }),
  );

  it.live("gives an agent no tool, and leaves no trace", () =>
    inLive(
      (world) =>
        Effect.gen(function* () {
          const { tools } = yield* startAgent(world);
          assert.deepStrictEqual(yield* namesFor(tools), []);
          const refused = yield* callBy(tools, "desk_find");
          assert.isTrue(!refused.ok && refused.error === "unavailable");
          assert.strictEqual(world.app.state.requests.length, 0);
          assert.isFalse(existsSync(path.join(world.harness.storageRoot, "connections")));
          assert.deepStrictEqual(yield* world.studioStore.listKnownConnectionIds(scopeA), []);
        }),
      { isEnabled: false },
    ),
  );
});
