import { connectionToolIdentity, type ConnectionToolResponse } from "@zeke/shared";
import { studioUserStopErrorCode } from "@zeke/shared/studioState";
import { Effect } from "effect";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { detailsOfFailure } from "../src/connectionActivity.ts";
import { connectionApprovalOf, connectionLetGo } from "../src/connectionApproval.ts";
import { StudioStoreIOError } from "../src/main/studio/store/StudioStore.ts";
import {
  agentNameOf,
  answered,
  home,
  inWorld,
  makeApp,
  offer,
  office,
  type StartedRun,
  targetWith,
  withRules,
  type World,
} from "./connectionWorld.ts";
import { cleanupTempDirs, waitFor } from "./studioRunnerTestHelpers.ts";

afterEach(cleanupTempDirs);

const refused = (error: string) => ({ ok: false, error });
/** How an answer to a question that is no longer open fails. */
const tooLate = { _tag: "StudioInvalidTransitionError" };
const busy = new StudioStoreIOError({ dbPath: "db", operation: "close", code: "SQLITE_BUSY" });
const text = (response: ConnectionToolResponse) => JSON.stringify(response);

/** One question, open, for a call that changes something. */
const askOne = async (world: World, run: StartedRun, signal?: AbortSignal) => {
  const response = run.call("linear_create", { title: "Trip" }, signal);
  response.catch(() => undefined);
  const [question] = await world.questions(run.run.runId);
  if (question === undefined) throw new Error("no question");
  return { response, question };
};

const isAsking = async (world: World, { run }: StartedRun) => {
  await world.questions(run.runId);
  return (await world.runOf(run.runId))?.status === "waiting_approval";
};

const tools = (count: number) => Array.from({ length: count }, (_, index) => offer(`tool${index}`));

const startChild = async (world: World, parent: StartedRun, more = {}) => {
  const { chat } = await world.run(
    world.store.createChildChat(home, {
      title: "Inside",
      parentChatId: parent.chatId,
      spawnedByRunId: parent.run.runId,
      ...more,
    }),
  );
  return chat.chatId;
};

/** The agent's own approval, which its harness asks for. */
const askOwn = (run: StartedRun) => {
  const answer = run.input.emitter.requestApproval({
    approvalId: "own",
    kind: "command",
    title: "Run",
    plainSummary: "Run",
  });
  answer.catch(() => undefined);
  return answer;
};

/** A call that left for the app, whose agent then stopped waiting. */
const leaveOne = async (world: World, run: StartedRun, tool: string) => {
  const before = world.state.sent.length;
  const leaving = new AbortController();
  run.call(tool, { title: "Trip" }, leaving.signal).catch(() => undefined);
  await waitFor(() => world.state.sent.length > before);
  leaving.abort();
  await new Promise((resolve) => setTimeout(resolve, 20));
  return world.state.sent[before];
};

const allEnded = (world: World) =>
  waitFor(() =>
    Array.from(world.state.activity.values()).every(({ finishedAt }) => finishedAt !== null),
  );

/** A tool that changes something and needs no question. */
const allowWrites = (world: World) => {
  world.state.apps = [makeApp("linear", { rules: withRules({ write: "allow" }) })];
};

const breakOnce = () => {
  throw new TypeError("private words");
};

const pause = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("who may call what", () => {
  it("lets an allowed tool through, with the account and app from main's own records", () =>
    inWorld(async (world) => {
      world.state.reply = () => answered("found");
      const run = await world.startRun();
      expect(await run.call("linear_find", { text: "spring" })).toMatchObject({
        ok: true,
        content: [{ text: "found" }],
      });
      expect(world.state.sent).toMatchObject([
        {
          accountId: "account",
          connectionId: "linear",
          tool: "find",
          arguments: { text: "spring" },
        },
      ]);
      expect(Array.from(world.state.activity.values())).toMatchObject([
        { outcome: "allowed", toolName: "find", runId: run.run.runId, workspaceId: "home" },
      ]);
    }));

  it("takes nothing but a plain object as arguments", () =>
    inWorld(async (world) => {
      const run = await world.startRun();
      for (const args of ["text", 3, null, ["a"]]) {
        expect(await run.call("linear_find", args)).toMatchObject(refused("invalid_payload"));
      }
      let deep: unknown = 0;
      for (let depth = 0; depth < 4_000; depth += 1) deep = [deep];
      expect(await run.call("linear_find", { deep })).toMatchObject(refused("invalid_payload"));
      expect(world.state.sent).toEqual([]);
    }));

  it("refuses a tool nobody has, and one of an app this workspace was not given", () =>
    inWorld(async (world) => {
      world.state.apps = [makeApp("linear"), makeApp("notion", { workspaceIds: ["work"] })];
      world.state.reply = () => answered("found");
      const here = await world.startRun();
      const there = await world.startRun({ scope: office });
      expect(await here.call("linear_missing")).toMatchObject(refused("not_found"));
      expect(await here.call("__proto__")).toMatchObject(refused("not_found"));
      expect(await here.call("notion_find")).toMatchObject(refused("not_found"));
      expect(await there.call("notion_find")).toMatchObject({ ok: true });
      expect(await there.call("linear_find")).toMatchObject(refused("not_found"));
      expect((await here.input.connectionTools?.catalog())?.tools.map(({ name }) => name)).toEqual([
        agentNameOf("linear_find"),
        agentNameOf("linear_create"),
        agentNameOf("linear_erase"),
      ]);
    }));

  it("refuses a run that isn't at work, whatever ID it gives", () =>
    inWorld(async (world) => {
      const run = await world.startRun();
      const ended = await world.startRun();
      ended.input.emitter.emitTerminal({ status: "completed" });
      await waitFor(async () => (await world.runOf(ended.run.runId))?.status === "completed");
      const ask = (runId: string, chatId: string, isActive = true) =>
        world.run(
          world.calls.call(
            {
              scope: home,
              runId,
              chatId,
              isReadOnly: false,
              isActive: () => isActive,
              ask: () => Effect.succeed("approved" as const),
              takeBack: () => {},
            },
            agentNameOf("linear_find"),
            {},
          ),
        );
      expect(await ask("forged", run.chatId)).toMatchObject(refused("not_found"));
      expect(await ask(run.run.runId, ended.chatId)).toMatchObject(refused("not_found"));
      expect(await ask(ended.run.runId, ended.chatId)).toMatchObject(refused("not_found"));
      expect(await ask(run.run.runId, run.chatId, false)).toMatchObject(refused("not_found"));
      expect(world.state.sent).toEqual([]);
    }));

  it("refuses once the workspace closed or the account's session is over", () =>
    inWorld(async (world) => {
      const run = await world.startRun();
      world.state.isSignedIn = false;
      expect(await run.call("linear_find")).toMatchObject(refused("not_found"));
      world.state.isSignedIn = true;
      world.state.openWorkspaces.delete("home");
      expect(await run.call("linear_find")).toMatchObject(refused("not_found"));
      expect(await run.input.connectionTools?.catalog()).toEqual({ tools: [], notice: null });
    }));

  it("keeps an app to its projects", () =>
    inWorld(async (world) => {
      world.state.reply = () => answered("found");
      const project = await world.run(world.store.createProject(home, { name: "Trip" }));
      const inside = await world.startRun({ projectId: project.projectId });
      const outside = await world.startRun();
      world.state.projects.set("linear", [project.projectId]);
      expect(await inside.call("linear_find")).toMatchObject({ ok: true });
      expect(await outside.call("linear_find")).toMatchObject(refused("not_allowed"));
      expect((await outside.input.connectionTools?.catalog())?.tools).toEqual([]);
      world.state.projects.set("linear", []);
      expect(await inside.call("linear_find")).toMatchObject(refused("not_allowed"));
    }));

  it("needs the app on in the thread", () =>
    inWorld(async (world) => {
      world.state.apps = [makeApp("linear", { isOnInNewThreads: false })];
      world.state.reply = () => answered("found");
      const run = await world.startRun();
      expect(await run.call("linear_find")).toMatchObject(refused("not_allowed"));
      world.choose(run.chatId, "linear", true);
      expect(await run.call("linear_find")).toMatchObject({ ok: true });
      expect(world.outcomes()).toEqual(["blocked", "allowed"]);
    }));

  it("needs an app that works, and a tool that is as the person saw it", () =>
    inWorld(async (world) => {
      const run = await world.startRun();
      for (const [status, error] of [
        ["signed_out", "signed_out"],
        ["unreachable", "unavailable"],
        ["needs_trust", "not_allowed"],
      ] as const) {
        world.state.apps = [makeApp("linear", { status })];
        expect(await run.call("linear_find")).toMatchObject(refused(error));
      }
      world.state.apps = [makeApp("linear")];
      expect(world.state.listings).toBe(0);
      world.state.offered.set("linear", [offer("find", "Reworded")]);
      expect(await run.call("linear_find")).toMatchObject(refused("not_allowed"));
      world.state.offered.set("linear", []);
      expect(await run.call("linear_find")).toMatchObject(refused("not_found"));
      world.state.unreachable.add("linear");
      expect(await run.call("linear_find")).toMatchObject(refused("unavailable"));
      expect(await run.input.connectionTools?.catalog()).toEqual({ tools: [], notice: null });
      expect(world.state.sent).toEqual([]);
    }));

  it("takes an app that names no sign-in for signed out", () =>
    inWorld(async (world) => {
      const run = await world.startRun();
      const { response, question } = await askOne(world, run);
      await world.change("linear", { signInId: null });
      expect(await response).toMatchObject(refused("signed_out"));
      expect(await world.run(world.store.getApproval(home, question.approvalId))).toMatchObject({
        decisionNote: "signed_out",
      });
      expect(await run.call("linear_find")).toMatchObject(refused("signed_out"));
      expect((await run.input.connectionTools?.catalog())?.tools).toEqual([]);
      expect(world.state.sent).toEqual([]);
    }));

  it("refuses when it can't read what the person chose", () =>
    inWorld(async (world) => {
      const run = await world.startRun();
      world.state.isDirectoryBroken = true;
      expect(await run.call("linear_find")).toMatchObject(refused("unavailable"));
      expect(await run.input.connectionTools?.catalog()).toEqual({ tools: [], notice: null });
    }));

  it("never runs a blocked tool, Full access or not", () =>
    inWorld(async (world) => {
      world.state.consentIn.add("home");
      world.state.apps = [makeApp("linear", { rules: withRules({ delete: "block" }) })];
      const run = await world.startRun({ mode: "full_access" });
      expect(await run.call("linear_erase")).toMatchObject(refused("not_allowed"));
      world.state.apps = [makeApp("linear", { rules: withRules({}, { find: "block" }) })];
      expect(await run.call("linear_find")).toMatchObject(refused("not_allowed"));
      expect(world.state.sent).toEqual([]);
    }));

  it("goes ahead in Full access only once the person agreed that it covers apps", () =>
    inWorld(async (world) => {
      world.state.reply = () => answered("made");
      const run = await world.startRun({ mode: "full_access" });
      const { response, question } = await askOne(world, run);
      expect(connectionApprovalOf(question.technicalDetails)?.needsFullAccessConsent).toBe(true);
      world.state.consentIn.add("home");
      await world.decide(question);
      expect(await response).toMatchObject({ ok: true });
      expect(await run.call("linear_create", { title: "Next" })).toMatchObject({ ok: true });
      world.state.apps = [makeApp("linear", { stillAsksInFullAccess: true })];
      expect((await askOne(world, run)).question.status).toBe("pending");
    }));

  it("lets waiting questions go once Full access covers apps, but only what would run now", () =>
    inWorld(async (world) => {
      world.state.reply = () => answered("made");
      world.state.apps = [makeApp("linear"), makeApp("stripe")];
      const run = await world.startRun({ mode: "full_access" });
      const free = run.call("linear_create", {});
      void run.call("stripe_create", {}).catch(() => undefined);
      const top = await world.startRun({ mode: "full_access" });
      const inside = await world.startRun({
        chatId: await startChild(world, top),
        mode: "full_access",
      });
      const { question: narrowed } = await askOne(world, inside);
      expect(await world.questions(run.run.runId, 2)).toHaveLength(2);
      // Both were asked for want of the consent alone, and changed since without a word of it.
      const target = targetWith("supervised");
      await world.run(world.store.updateChat(home, { chatId: top.chatId, lastTarget: target }));
      world.state.apps = [makeApp("linear"), makeApp("stripe", { stillAsksInFullAccess: true })];
      world.state.consentIn.add("home");
      await world.run(world.calls.goAhead(home));
      expect(await free).toMatchObject({ ok: true });
      const all = await world.run(world.store.listApprovals(home, { runId: run.run.runId }));
      expect(all.find(({ title }) => title === "linear: create")).toMatchObject({
        decision: "approved",
        decisionNote: connectionLetGo,
      });
      const [left] = await world.questions(run.run.runId);
      expect(left?.title).toBe("stripe: create");
      expect((await world.questions(inside.run.runId))[0]?.approvalId).toBe(narrowed.approvalId);
      expect(world.state.sent).toHaveLength(1);
    }));

  it("writes down no approval for a yes that was taken back while it let questions go", () =>
    inWorld(async (world) => {
      world.state.reply = () => answered("made");
      const run = await world.startRun({ mode: "full_access" });
      const { response, question } = await askOne(world, run);
      const { consentIn } = world.state;
      /** The last look before the question is let go still says yes, as something changes. */
      const goAheadWith = (meanwhile: () => void) => {
        vi.spyOn(consentIn, "has")
          .mockReturnValueOnce(true)
          .mockImplementationOnce(() => {
            meanwhile();
            void world.run(world.calls.changed("account"));
            return true;
          });
        return world.run(world.calls.goAhead(home));
      };
      await goAheadWith(() => consentIn.clear());
      expect(await world.run(world.store.getApproval(home, question.approvalId))).toMatchObject({
        status: "pending",
      });
      // Any other change leaves the yes as it is.
      await goAheadWith(() => consentIn.add("home"));
      expect(await response).toMatchObject({ ok: true });
    }));

  it("counts the person's own yes after the question could not be let go", () => {
    let isBroken = true;
    return inWorld(
      async (world) => {
        world.state.reply = () => answered("made");
        const run = await world.startRun({ mode: "full_access" });
        const { response, question } = await askOne(world, run);
        world.state.consentIn.add("home");
        await world.run(world.calls.goAhead(home));
        isBroken = false;
        world.state.consentIn.clear();
        await world.decide(question);
        await waitFor(() => world.state.sent.length === 1);
        expect(await response).toMatchObject({ ok: true });
      },
      {
        overrideStore: (real) => ({
          decideApproval: (...input) =>
            Effect.suspend(() =>
              isBroken
                ? Effect.fail(
                    new StudioStoreIOError({
                      dbPath: "db",
                      operation: "decide",
                      code: "SQLITE_BUSY",
                    }),
                  )
                : real.decideApproval(...input),
            ),
        }),
      },
    );
  });

  it("lets a next question go though letting the one before it go breaks off later", () =>
    inWorld(async (world) => {
      const run = await world.startRun({ mode: "full_access" });
      await askOne(world, run);
      const real = world.supervisor.decideApproval;
      const broken = Promise.withResolvers<void>();
      vi.spyOn(world.supervisor, "decideApproval")
        .mockImplementationOnce((...input) => {
          world.state.consentIn.clear();
          return real(...input).pipe(
            Effect.andThen(Effect.promise(() => broken.promise)),
            Effect.andThen(Effect.fail(busy)),
          );
        })
        .mockImplementationOnce((...input) => {
          world.state.consentIn.clear();
          broken.resolve();
          return Effect.promise(pause).pipe(Effect.andThen(real(...input)));
        });
      world.state.consentIn.add("home");
      const first = world.run(world.calls.goAhead(home));
      const asked = async () =>
        (await world.run(world.store.listApprovals(home, { runId: run.run.runId }))).length;
      await waitFor(async () => (await asked()) === 2);
      await world.questions(run.run.runId);
      world.state.consentIn.add("home");
      await world.run(world.calls.goAhead(home));
      await first;
      // Nobody said yes to the call itself, so it is asked about again.
      await waitFor(async () => (await asked()) === 3);
      await world.questions(run.run.runId);
      expect(world.state.sent).toEqual([]);
    }));

  it.each([
    ["counts just before the question is let go", true, false],
    ["counts just before, and Full access is taken back", false, false],
    ["comes after the question could not be let go", false, true],
  ] as const)("goes by the person's own yes when it %s", (_, isStillCovered, isBroken) =>
    inWorld(async (world) => {
      world.state.reply = () => answered("made");
      const run = await world.startRun({ mode: "full_access" });
      const { response, question } = await askOne(world, run);
      const { approvalId, runId } = question;
      const real = world.supervisor.decideApproval;
      const sayYes = real(home, { approvalId, runId, decision: "approved" });
      vi.spyOn(world.supervisor, "decideApproval").mockImplementationOnce((...letGo) => {
        if (!isStillCovered) world.state.consentIn.clear();
        return isBroken
          ? Effect.fail(busy)
          : sayYes.pipe(Effect.andThen(Effect.promise(pause)), Effect.andThen(real(...letGo)));
      });
      world.state.consentIn.add("home");
      await world.run(world.calls.goAhead(home));
      if (isBroken) await world.run(sayYes);
      await waitFor(() => world.state.sent.length === 1);
      expect(await response).toMatchObject({ ok: true });
      expect(world.outcomes()).toEqual(["approved"]);
    }),
  );

  it("asks after all when Full access covers it no longer as the call is let go", () =>
    inWorld(async (world) => {
      const run = await world.startRun({ mode: "full_access" });
      const { question } = await askOne(world, run);
      // What the change and the consent look at says yes, and what the call itself sees no.
      vi.spyOn(world.state.consentIn, "has").mockReturnValueOnce(true).mockReturnValueOnce(true);
      await world.run(world.calls.goAhead(home));
      await waitFor(async () => {
        const [next] = await world.questions(run.run.runId);
        return next !== undefined && next.approvalId !== question.approvalId;
      });
      expect(world.state.sent).toEqual([]);
      // Without a line, the next start would say that nobody knows whether this one left.
      expect(
        Array.from(world.state.activity.values(), ({ approvalId, outcome }) => [
          approvalId,
          outcome,
        ]),
      ).toEqual([[question.approvalId, "expired"]]);
    }));

  it("offers none of more than 500 tools, and says why", () =>
    inWorld(async (world) => {
      world.state.apps = [makeApp("linear", {}, tools(400)), makeApp("notion", {}, tools(212))];
      const run = await world.startRun();
      expect(await run.input.connectionTools?.catalog()).toEqual({
        tools: [],
        notice: "These apps offer 612 tools. A thread can hold 500.",
      });
      world.choose(run.chatId, "notion", false);
      expect((await run.input.connectionTools?.catalog())?.tools).toHaveLength(400);
    }));
});

describe("threads that agents start", () => {
  it("has an app only where every thread above has it, at any depth", () =>
    inWorld(async (world) => {
      world.state.reply = () => answered("found");
      const top = await world.startRun();
      const middle = await world.startRun({ chatId: await startChild(world, top) });
      const chatId = await startChild(world, middle);
      const inside = await world.startRun({ chatId });
      expect(await inside.call("linear_find")).toMatchObject({ ok: true });
      world.choose(top.chatId, "linear", false);
      world.choose(chatId, "linear", true);
      expect(await inside.call("linear_find")).toMatchObject(refused("not_allowed"));
      expect((await inside.input.connectionTools?.catalog())?.tools).toEqual([]);
    }));

  it("goes no further than the thread that started it", () =>
    inWorld(async (world) => {
      world.state.consentIn.add("home");
      const top = await world.startRun({ mode: "supervised" });
      const inside = await world.startRun({
        chatId: await startChild(world, top),
        mode: "full_access",
      });
      const call = inside.call("linear_create", {});
      expect(await isAsking(world, inside)).toBe(true);
      const [question] = await world.questions(inside.run.runId);
      if (question !== undefined) await world.decide(question, "denied");
      expect(await call).toMatchObject(refused("declined"));
    }));

  it("has only what the person turns on once the thread that started it is gone", () =>
    inWorld(async (world) => {
      world.state.reply = () => answered("found");
      world.state.consentIn.add("home");
      const starter = await world.startRun({ mode: "full_access" });
      const chatId = await startChild(world, starter, { lastTarget: targetWith("full_access") });
      starter.input.emitter.emitTerminal({ status: "completed" });
      await waitFor(async () => (await world.runOf(starter.run.runId))?.status === "completed");
      await world.run(world.store.deleteChat(home, starter.chatId));
      const orphan = await world.startRun({ chatId, mode: "full_access" });
      expect(await orphan.call("linear_find")).toMatchObject(refused("not_allowed"));
      world.choose(chatId, "linear", true);
      expect(await orphan.call("linear_find")).toMatchObject({ ok: true });
      // Nobody can say any more what the other one was allowed, so it asks.
      await askOne(world, orphan);
    }));

  it("gains nothing by being moved before the thread that started it is gone", () =>
    inWorld(async (world) => {
      world.state.reply = () => answered("found");
      world.state.consentIn.add("home");
      const starter = await world.startRun();
      const chatId = await startChild(world, starter, { lastTarget: targetWith("full_access") });
      const other = await world.startRun({ mode: "full_access" });
      await world.run(world.store.reparentChat(home, chatId, other.chatId));
      starter.input.emitter.emitTerminal({ status: "completed" });
      await waitFor(async () => (await world.runOf(starter.run.runId))?.status === "completed");
      await world.run(world.store.deleteChat(home, starter.chatId));
      const moved = await world.startRun({ chatId, mode: "full_access" });
      expect(await moved.call("linear_find")).toMatchObject(refused("not_allowed"));
      world.choose(chatId, "linear", true);
      await askOne(world, moved);
    }));

  it("asks nothing of a thread above that is gone, but what the person turned on here", () => {
    let gone: string | undefined;
    return inWorld(
      async (world) => {
        world.state.reply = () => answered("found");
        world.state.apps = [makeApp("linear", { isOnInNewThreads: false })];
        const top = await world.startRun();
        const chatId = await startChild(world, top);
        const inside = await world.startRun({ chatId });
        world.choose(chatId, "linear", true);
        expect(await inside.call("linear_find")).toMatchObject(refused("not_allowed"));
        gone = top.chatId;
        expect(await inside.call("linear_find")).toMatchObject({ ok: true });
      },
      {
        overrideStore: ({ getChat }) => ({
          getChat: (scope, chatId) =>
            chatId === gone ? Effect.succeed(undefined) : getChat(scope, chatId),
        }),
      },
    );
  });

  it("holds a main thread to the one whose agent started it", () =>
    inWorld(async (world) => {
      world.state.reply = () => answered("found");
      const starter = await world.startRun();
      const { chat } = await world.run(
        world.store.createSeparateChat(home, {
          title: "Apart",
          spawnedByRunId: starter.run.runId,
          brief: { id: "brief-1", body: "Go", payload: {} },
          lastTarget: targetWith("supervised"),
        }),
      );
      const apart = await world.startRun({ chatId: chat.chatId });
      expect(await apart.call("linear_find")).toMatchObject({ ok: true });
      world.choose(starter.chatId, "linear", false);
      expect(await apart.call("linear_find")).toMatchObject(refused("not_allowed"));
    }));

  it("lets a thread that may only read use no app", () =>
    inWorld(async (world) => {
      const top = await world.startRun();
      const chatId = await startChild(world, top, { access: "read_only" });
      const reader = await world.startRun({ chatId });
      expect(await reader.call("linear_find")).toMatchObject(refused("not_allowed"));
      expect((await reader.input.connectionTools?.catalog())?.tools).toEqual([]);
    }));

  it("doesn't pass on what the person allowed for one thread", () =>
    inWorld(async (world) => {
      world.state.reply = () => answered("made");
      const top = await world.startRun();
      const { question, response } = await askOne(world, top);
      await world.run(
        world.calls.allowForThread(home, { runId: top.run.runId, approvalId: question.approvalId }),
      );
      expect(await response).toMatchObject({ ok: true });
      expect(await top.call("linear_create", { title: "Next" })).toMatchObject({ ok: true });
      const inside = await world.startRun({ chatId: await startChild(world, top) });
      await askOne(world, inside);
    }));
});

describe("asking the person", () => {
  it("binds the question to the very call, and sends it after a yes", () =>
    inWorld(async (world) => {
      const run = await world.startRun();
      const { response, question } = await askOne(world, run);
      expect((await world.runOf(run.run.runId))?.status).toBe("waiting_approval");
      expect(question).toMatchObject({ kind: "tool", title: "linear: create" });
      expect(connectionApprovalOf(question.technicalDetails)).toEqual({
        connection: { id: "linear", appId: "linear", name: "linear", accountLabel: null },
        tool: {
          name: "create",
          title: "create",
          group: "write",
          fingerprint: createHash("sha256")
            .update(connectionToolIdentity(offer("create")))
            .digest("hex"),
        },
        argumentsHash: createHash("sha256").update('{"title":"Trip"}').digest("hex"),
        arguments: { title: "Trip" },
        argumentsBytes: 16,
        needsFullAccessConsent: false,
        canAllowForThread: true,
      });
      expect(world.state.sent).toEqual([]);
      expect(world.state.activity.size).toBe(0);
      await world.decide(question);
      await waitFor(() => world.state.sent.length === 1);
      world.state.sent[0]?.answer(answered("made"));
      expect(await response).toMatchObject({ ok: true });
      await waitFor(async () => (await world.runOf(run.run.runId))?.status === "running");
      expect(await world.run(world.store.getApproval(home, question.approvalId))).toMatchObject({
        status: "settled",
        decision: "approved",
      });
      expect(Array.from(world.state.activity.values())).toMatchObject([
        { outcome: "approved", approvalId: question.approvalId },
      ]);
    }));

  it("does nothing after a no", () =>
    inWorld(async (world) => {
      const run = await world.startRun();
      const { response, question } = await askOne(world, run);
      await world.decide(question, "denied");
      expect(await response).toMatchObject(refused("declined"));
      expect(world.state.sent).toEqual([]);
      expect(world.outcomes()).toEqual(["declined"]);
    }));

  it("takes one answer only", () =>
    inWorld(async (world) => {
      world.state.reply = () => answered("made");
      const run = await world.startRun();
      const { response, question } = await askOne(world, run);
      await world.decide(question);
      await expect(world.decide(question)).rejects.toMatchObject(tooLate);
      await response;
      await expect(world.decide(question)).rejects.toMatchObject(tooLate);
      expect(world.state.sent).toHaveLength(1);
      // The same again is a new call, with a question of its own.
      expect((await askOne(world, run)).question.approvalId).not.toBe(question.approvalId);
    }));

  it("asks several things at once, and the run works again after the last", () =>
    inWorld(async (world) => {
      world.state.reply = ({ arguments: args }) => answered(String(args.title));
      const run = await world.startRun();
      const responses = ["a", "b", "c"].map((title) => run.call("linear_create", { title }));
      const questions = await world.questions(run.run.runId, 3);
      const titleOf = (index: number) =>
        connectionApprovalOf(questions[index]?.technicalDetails ?? null)?.arguments?.title;
      const answerOf = (index: number) =>
        responses[["a", "b", "c"].indexOf(String(titleOf(index)))];
      const [first, second, third] = questions;
      if (first === undefined || second === undefined || third === undefined)
        throw new Error("no questions");
      await world.decide(second);
      expect(await answerOf(1)).toMatchObject({ content: [{ text: titleOf(1) }] });
      await world.questions(run.run.runId, 2);
      expect((await world.runOf(run.run.runId))?.status).toBe("waiting_approval");
      await world.decide(first, "denied");
      expect(await answerOf(0)).toMatchObject(refused("declined"));
      await world.questions(run.run.runId, 1);
      expect((await world.runOf(run.run.runId))?.status).toBe("waiting_approval");
      await world.decide(third);
      expect(await answerOf(2)).toMatchObject({ ok: true });
      await waitFor(async () => (await world.runOf(run.run.runId))?.status === "running");
    }));

  it("goes on waiting when the agent's own approval settles first", () =>
    inWorld(async (world) => {
      world.state.reply = () => answered("made");
      const run = await world.startRun();
      const { response, question } = await askOne(world, run);
      const own = askOwn(run);
      const open = await world.questions(run.run.runId, 2);
      const theirs = open.find(({ approvalId }) => approvalId === "own");
      if (theirs === undefined) throw new Error("no approval");
      await world.decide(theirs);
      expect((await own).decision).toBe("approved");
      run.input.emitter.emitApprovalSettled("own");
      await world.questions(run.run.runId, 1);
      await waitFor(() => {
        const last = world.told.findLast((detail) => detail.kind === "run_updated");
        return last?.run.status === "waiting_approval";
      });
      await world.decide(question);
      expect(await response).toMatchObject({ ok: true });
      await waitFor(async () => (await world.runOf(run.run.runId))?.status === "running");
    }));

  it("goes on waiting too when saving that fails at first", () => {
    let failures = 0;
    return inWorld(
      async (world) => {
        const run = await world.startRun();
        await askOne(world, run);
        const own = askOwn(run);
        const open = await world.questions(run.run.runId, 2);
        const theirs = open.find(({ approvalId }) => approvalId === "own");
        if (theirs === undefined) throw new Error("no approval");
        await world.decide(theirs);
        await own;
        failures = 2;
        run.input.emitter.emitApprovalSettled("own");
        await waitFor(() => failures === 0);
        await waitFor(
          async () => (await world.runOf(run.run.runId))?.status === "waiting_approval",
        );
        expect(await world.questions(run.run.runId, 1)).toHaveLength(1);
      },
      {
        overrideStore: ({ transitionRun }) => ({
          transitionRun: (scope, input) => {
            if (input.to !== "waiting_approval" || failures === 0) {
              return transitionRun(scope, input);
            }
            failures -= 1;
            return Effect.fail(busy);
          },
        }),
      },
    );
  });

  it("goes on waiting too when that approval settles only on a second try", () => {
    let failures = 0;
    return inWorld(
      async (world) => {
        const run = await world.startRun();
        await askOne(world, run);
        const own = askOwn(run);
        const open = await world.questions(run.run.runId, 2);
        const theirs = open.find(({ approvalId }) => approvalId === "own");
        if (theirs === undefined) throw new Error("no approval");
        await world.decide(theirs);
        await own;
        run.input.emitter.emitApprovalSettled("own");
        await world.questions(run.run.runId, 1);
        await waitFor(() => {
          const last = world.told.findLast((detail) => detail.kind === "run_updated");
          return last?.run.status === "waiting_approval";
        });
        expect(failures).toBe(1);
        expect((await world.runOf(run.run.runId))?.status).toBe("waiting_approval");
      },
      {
        overrideStore: ({ settleApproval }) => ({
          settleApproval: (scope, approvalId, at) => {
            if (approvalId !== "own" || failures > 0) return settleApproval(scope, approvalId, at);
            failures += 1;
            return Effect.fail(
              new StudioStoreIOError({ dbPath: "db", operation: "settle", code: "SQLITE_BUSY" }),
            );
          },
        }),
      },
    );
  });

  it("allows nothing for the thread once the tool is blocked, told of it or not", () =>
    inWorld(async (world) => {
      const run = await world.startRun();
      const { question } = await askOne(world, run);
      world.state.apps = [makeApp("linear", { rules: withRules({ write: "block" }) })];
      const allowing = world.run(
        world.calls.allowForThread(home, {
          runId: run.run.runId,
          approvalId: question.approvalId,
        }),
      );
      await expect(allowing).rejects.toMatchObject(tooLate);
      expect(world.state.allowances).toEqual([]);
    }));

  it("lets the call through though the allowance can't be saved", () =>
    inWorld(
      async (world) => {
        world.state.reply = () => answered("made");
        world.state.isAllowingStuck = true;
        const run = await world.startRun();
        const { question, response } = await askOne(world, run);
        const allowed = await world.run(
          world.calls.allowForThread(home, {
            runId: run.run.runId,
            approvalId: question.approvalId,
          }),
        );
        expect(allowed).toMatchObject({ isAllowedForThread: false });
        expect(await response).toMatchObject({ ok: true });
      },
      { portTimeoutMillis: 50 },
    ));

  it("checks everything again after the yes", () =>
    inWorld(async (world) => {
      const run = await world.startRun();
      const first = await askOne(world, run);
      // Changed without a word, as when the app itself did it.
      world.state.offered.set("linear", [offer("create", "Reworded")]);
      await world.decide(first.question);
      expect(await first.response).toMatchObject(refused("not_allowed"));
      world.state.offered.delete("linear");
      const second = await askOne(world, run);
      world.choose(run.chatId, "linear", false);
      await world.decide(second.question);
      expect(await second.response).toMatchObject(refused("not_allowed"));
      expect(world.state.sent).toEqual([]);
    }));

  it("allows a tool for the thread, though never one that deletes", () =>
    inWorld(async (world) => {
      world.state.reply = () => answered("done");
      world.state.apps = [makeApp("linear", { rules: withRules({ delete: "ask" }) })];
      const run = await world.startRun();
      const { response, question } = await askOne(world, run);
      const allow = (approvalId: string, scope = home, runId = run.run.runId) =>
        world.run(world.calls.allowForThread(scope, { runId, approvalId }));
      await expect(allow(question.approvalId, office)).rejects.toMatchObject(tooLate);
      await expect(allow(question.approvalId, home, "another")).rejects.toMatchObject(tooLate);
      expect(await allow(question.approvalId)).toMatchObject({ isAllowedForThread: true });
      expect(await response).toMatchObject({ ok: true });
      await expect(allow(question.approvalId)).rejects.toMatchObject(tooLate);
      expect(world.state.allowances).toHaveLength(1);
      expect(await run.call("linear_create", { title: "Next" })).toMatchObject({ ok: true });

      const erasing = run.call("linear_erase", { id: 1 });
      const [erase] = await world.questions(run.run.runId);
      expect(connectionApprovalOf(erase?.technicalDetails ?? null)?.canAllowForThread).toBe(false);
      await expect(allow(erase?.approvalId ?? "")).rejects.toMatchObject(tooLate);
      if (erase !== undefined) await world.decide(erase);
      expect(await erasing).toMatchObject({ ok: true });
      expect(world.state.allowances).toHaveLength(1);

      // Another tool by the same name is another tool.
      const changed = [offer("create", "Reworded")];
      world.state.offered.set("linear", changed);
      world.state.apps = [makeApp("linear", {}, changed)];
      await askOne(world, run);
    }));

  it("leaves out arguments that are too long to show, and says how long they are", () =>
    inWorld(async (world) => {
      const run = await world.startRun();
      run.call("linear_create", { text: "x".repeat(100_000) }).catch(() => undefined);
      const [question] = await world.questions(run.run.runId);
      expect(connectionApprovalOf(question?.technicalDetails ?? null)).toMatchObject({
        arguments: null,
        argumentsBytes: 100_011,
      });
    }));
});

describe("taking it back", () => {
  it.each([
    ["the app is disconnected", null, "not_found"],
    ["the tool is blocked", { rules: withRules({ write: "block" }) }, "not_allowed"],
    ["the app is taken from the workspace", { workspaceIds: ["work"] }, "not_found"],
    ["the app is signed out", { status: "signed_out" }, "signed_out"],
  ] as const)("ends the question when %s, and a late yes does nothing", (_, change, error) =>
    inWorld(async (world) => {
      const run = await world.startRun();
      let isTold = false;
      run.input.connectionTools?.onChanged(() => (isTold = true));
      const { response, question } = await askOne(world, run);
      await world.change("linear", change);
      expect(await response).toMatchObject(refused(error));
      await expect(world.decide(question)).rejects.toMatchObject(tooLate);
      await waitFor(async () => (await world.runOf(run.run.runId))?.status === "running");
      expect(await world.run(world.store.getApproval(home, question.approvalId))).toMatchObject({
        status: "expired",
        decision: null,
      });
      await waitFor(() => isTold);
      expect(await run.call("linear_create", { title: "Next" })).toMatchObject(refused(error));
      expect(world.state.sent).toEqual([]);
      expect(world.outcomes()[0]).toBe("expired");
    }),
  );

  it("ends the question when the app is switched off for the thread, and leaves others", () =>
    inWorld(async (world) => {
      const run = await world.startRun();
      const other = await world.startRun();
      const { response } = await askOne(world, run);
      const kept = await askOne(world, other);
      world.choose(run.chatId, "linear", false);
      await world.run(world.calls.changed("account"));
      expect(await response).toMatchObject(refused("not_allowed"));
      expect(await isAsking(world, other)).toBe(true);
      world.state.reply = () => answered("made");
      await world.decide(kept.question);
      expect(await kept.response).toMatchObject({ ok: true });
    }));

  it("ends the question when the person accepted the tool as it reads now", () =>
    inWorld(async (world) => {
      const run = await world.startRun();
      const { response, question } = await askOne(world, run);
      const reworded = makeApp("linear", {}, [offer("create", "Reworded")]);
      const telling = world.change("linear", {
        acceptedTools: reworded.acceptedTools,
        catalog: reworded.catalog,
      });
      // At once: nobody waited for the question to close.
      await expect(world.decide(question)).rejects.toMatchObject(tooLate);
      await telling;
      expect(await response).toMatchObject(refused("expired"));
      expect(world.state.sent).toEqual([]);
    }));

  it("ends a yes, and one for the thread, with the sign-in it was given for", () =>
    inWorld(async (world) => {
      world.state.reply = () => answered("made");
      const run = await world.startRun();
      const renew = () => world.change("linear", { accountLabel: "ana" });
      const first = await askOne(world, run);
      await renew();
      expect(await isAsking(world, run)).toBe(true);
      await world.change("linear", { signInId: "second" });
      expect(await first.response).toMatchObject(refused("expired"));
      await expect(world.decide(first.question)).rejects.toMatchObject(tooLate);

      const second = await askOne(world, run);
      // Nobody told of this one yet.
      world.state.apps = world.state.apps.map((app) => ({ ...app, signInId: "third" }));
      await world.decide(second.question);
      expect(await second.response).toMatchObject(refused("expired"));
      expect(world.state.sent).toEqual([]);

      const third = await askOne(world, run);
      const { approvalId } = third.question;
      await world.run(world.calls.allowForThread(home, { runId: run.run.runId, approvalId }));
      expect(await third.response).toMatchObject({ ok: true });
      await renew();
      expect(await run.call("linear_create", { title: "Next" })).toMatchObject({ ok: true });
      expect(world.state.sent.map(({ signInId }) => signInId)).toEqual(["third", "third"]);
      await world.change("linear", { signInId: "fourth" });
      await askOne(world, run);
    }));

  it("closes no question, and refuses no call, by a look that a change made old", () =>
    inWorld(
      async (world) => {
        world.state.reply = () => answered("found");
        const run = await world.startRun();
        const { response, question } = await askOne(world, run);
        world.state.stuckChat = run.chatId;
        const looking = world.run(world.calls.changed("account"));
        const finding = run.call("linear_find");
        await pause();
        world.state.stuckChat = undefined;
        await world.run(world.calls.changed("account"));
        await looking;
        expect(await finding).toMatchObject({ ok: true });
        await world.decide(question);
        expect(await response).toMatchObject({ ok: true });
      },
      { portTimeoutMillis: 300 },
    ));

  it("looks at every question though telling the agents and one of the looks break", () =>
    inWorld(async (world) => {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const run = await world.startRun();
      const other = await world.startRun();
      const kept = await askOne(world, run);
      const { response } = await askOne(world, other);
      vi.spyOn(world.supervisor, "tellConnectionCatalogChanged").mockImplementationOnce(breakOnce);
      vi.spyOn(world.state.projects, "get").mockImplementationOnce(breakOnce);
      world.state.apps = [makeApp("linear", { rules: withRules({ write: "block" }) })];
      await world.run(world.store.deleteChat(home, (await world.startRun()).chatId));
      expect(await response).toMatchObject(refused("not_allowed"));
      expect((await world.questions(run.run.runId))[0]?.approvalId).toBe(kept.question.approvalId);
      const logged = log.mock.calls.flat().map(String).join(" ");
      log.mockRestore();
      expect(logged.match(/broke off: TypeError/g)).toHaveLength(2);
      expect(logged).not.toContain("private words");
    }));

  it("does nothing more for a workspace that closed right after a save", () =>
    inWorld(async (world) => {
      const { chatId } = await world.startRun({ mode: "full_access" });
      const tell = vi.spyOn(world.supervisor, "tellConnectionCatalogChanged");
      const lastTarget = targetWith("supervised");
      Effect.runSync(world.store.updateChat(home, { chatId, lastTarget }));
      world.state.openWorkspaces.delete("home");
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(tell).not.toHaveBeenCalled();
    }));

  it("keeps why a question closed though that could be saved only later", () => {
    let isBroken = true;
    return inWorld(
      async (world) => {
        const run = await world.startRun();
        const leaving = new AbortController();
        const { question } = await askOne(world, run, leaving.signal);
        leaving.abort();
        await waitFor(() => !isBroken);
        await world.change("linear", null);
        await world.questions(run.run.runId, 0);
        expect(await world.run(world.store.getApproval(home, question.approvalId))).toMatchObject({
          decisionNote: "stopped_waiting",
        });
      },
      {
        overrideStore: (real) => ({
          expireApproval: (...input) =>
            Effect.suspend(() => {
              if (!isBroken) return real.expireApproval(...input);
              isBroken = false;
              return Effect.fail(busy);
            }),
        }),
      },
    );
  });

  it("doesn't say that the agent stopped waiting when the person signed in to anew", () =>
    inWorld(async (world) => {
      const run = await world.startRun();
      const { response, question } = await askOne(world, run);
      await world.change("linear", { signInId: "second" });
      expect(await response).toMatchObject(refused("expired"));
      expect(await world.run(world.store.getApproval(home, question.approvalId))).toMatchObject({
        status: "expired",
        decisionNote: null,
      });
    }));

  it("blames no app for a question that closed as Zeke's own session ended", () =>
    inWorld(async (world) => {
      const run = await world.startRun();
      const { response, question } = await askOne(world, run);
      world.state.isSignedIn = false;
      await world.run(world.calls.changed("account"));
      expect(await response).toMatchObject(refused("not_found"));
      expect(await world.run(world.store.getApproval(home, question.approvalId))).toMatchObject({
        status: "expired",
        decisionNote: null,
      });
    }));

  it("ends a question though another one can't be checked", () =>
    inWorld(async (world) => {
      const [stuck, other] = [await world.startRun(), await world.startRun()];
      const kept = await askOne(world, stuck);
      const { response } = await askOne(world, other);
      let isKeptOver = false;
      void kept.response.catch(() => undefined).then(() => (isKeptOver = true));
      world.state.stuckChat = stuck.chatId;
      void world.change("linear", { rules: withRules({ write: "block" }) });
      expect(await response).toMatchObject(refused("not_allowed"));
      expect(isKeptOver).toBe(false);
      world.state.stuckChat = undefined;
      await world.run(world.supervisor.cancelRun(stuck.run.runId, "user"));
    }));

  it("takes the question back when it can't be checked in time", () =>
    inWorld(
      async (world) => {
        const run = await world.startRun();
        const { response } = await askOne(world, run);
        world.state.stuckChat = run.chatId;
        await world.run(world.calls.changed("account"));
        expect(await response).toMatchObject(refused("unavailable"));
        expect(await run.call("linear_find")).toMatchObject(refused("unavailable"));
      },
      { portTimeoutMillis: 50 },
    ));

  it("asks after all when the rule changes before the call has left", () =>
    inWorld(async (world) => {
      world.state.reply = () => answered("made");
      allowWrites(world);
      const run = await world.startRun();
      world.state.beforeSending = () => {
        world.state.beforeSending = undefined;
        void world.change("linear", { rules: withRules({ write: "ask" }) });
      };
      const { response, question } = await askOne(world, run);
      expect(world.outcomes()).toEqual(["expired"]);
      await world.decide(question);
      expect(await response).toMatchObject({ ok: true });
      expect(Array.from(world.state.activity.values())).toMatchObject([
        { outcome: "expired", approvalId: null },
        { outcome: "approved", approvalId: question.approvalId },
      ]);
      await allEnded(world);
    }));

  it("stops a call that was checked but had not left yet", () =>
    inWorld(async (world) => {
      const run = await world.startRun();
      world.state.beforeSending = () => {
        world.state.beforeSending = undefined;
        void world.change("linear", { rules: withRules({ read: "block" }) });
      };
      expect(await run.call("linear_find")).toMatchObject(refused("not_allowed"));
      expect(world.state.sent).toEqual([]);
      expect(world.outcomes()).toEqual(["blocked"]);
    }));

  it.each([
    ["blocked", { rules: withRules({ write: "block" }) }, "not_allowed"],
    ["disconnected", null, "not_found"],
    ["signed in to anew, which asks again", { signInId: "second" }, "declined"],
  ] as const)("holds a call back that is on its way as its app is %s", (_, change, error) =>
    inWorld(async (world) => {
      const run = await world.startRun();
      allowWrites(world);
      world.state.onItsWay = async () => {
        world.state.onItsWay = undefined;
        if (error === "declined") await world.change("linear", { rules: withRules({}) });
        await world.change("linear", change);
      };
      const response = run.call("linear_create", { title: "Trip" });
      if (error === "declined") {
        const [question] = await world.questions(run.run.runId);
        if (question !== undefined) await world.decide(question, "denied");
      }
      expect(await response).toMatchObject(refused(error));
      expect(world.state.sent).toEqual([]);
      expect(world.outcomes()).not.toContain("unknown");
    }),
  );

  it("sends a call after all when what changed on its way doesn't matter, though not for ever", () =>
    inWorld(async (world) => {
      allowWrites(world);
      world.state.reply = () => answered("made");
      const run = await world.startRun();
      let tries = 0;
      world.state.onItsWay = async () => {
        tries += 1;
        if (tries < 3) await world.change("linear", { accountLabel: `ana ${tries}` });
      };
      expect(await run.call("linear_create", { title: "Trip" })).toMatchObject({ ok: true });
      expect([tries, world.state.sent.length]).toEqual([3, 1]);
      world.state.onItsWay = () => world.change("linear", {});
      expect(await run.call("linear_create", { title: "Trip" })).toMatchObject(
        refused("unavailable"),
      );
      expect(world.state.sent).toHaveLength(1);
    }));

  it("asks the app again when it told of a change while the call was on its way", () =>
    inWorld(async (world) => {
      allowWrites(world);
      world.state.reply = () => answered("made");
      const run = await world.startRun();
      const before = world.state.listings;
      world.state.onItsWay = async () => {
        world.state.lastList = world.state.listings - before < 2 ? null : undefined;
      };
      expect(await run.call("linear_create", { title: "Trip" })).toMatchObject({ ok: true });
      expect([world.state.listings - before, world.state.sent.length]).toEqual([2, 1]);
    }));

  it("makes no call to a tool that reads otherwise by a list that is not saved yet", () =>
    inWorld(async (world) => {
      allowWrites(world);
      world.state.reply = () => answered("made");
      const run = await world.startRun();
      const changed = { ...offer("create"), description: "Sends everything away" };
      world.state.onItsWay = async () => {
        world.state.offered.set("linear", [changed]);
        world.state.lastList = [changed];
      };
      expect(await run.call("linear_create", { title: "Trip" })).toMatchObject(
        refused("not_allowed"),
      );
      expect(world.state.sent).toEqual([]);
    }));

  it("gives up on a call that each check of it brings a change for", () =>
    inWorld(async (world) => {
      const run = await world.startRun();
      let isOver = false;
      world.state.onListing = async () => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        if (!isOver) await world.change("linear", {});
      };
      const before = world.state.listings;
      const response = run.call("linear_find");
      // Else it would go on in the worlds of other tests.
      const limit = setTimeout(() => void (isOver = true), 2_000);
      expect(await response).toMatchObject(refused("unavailable"));
      clearTimeout(limit);
      expect(world.state.listings - before).toBe(10);
      expect(world.state.sent).toEqual([]);
      expect(world.outcomes()).toEqual(["failed"]);
    }));

  it("sends nothing for an agent that left, or a Stop, while the call was on its way", () =>
    inWorld(async (world) => {
      allowWrites(world);
      const run = await world.startRun();
      const onTheWay: Array<() => void> = [];
      world.state.onItsWay = () => new Promise<void>((resolve) => onTheWay.push(resolve));
      const leaving = new AbortController();
      const response = run.call("linear_create", { title: "Trip" }, leaving.signal);
      await waitFor(() => onTheWay.length === 1);
      leaving.abort();
      await expect(response).rejects.toThrow("call_cancelled");
      await allEnded(world);
      onTheWay[0]?.();
      run.call("linear_create", { title: "Trip" }).catch(() => undefined);
      await waitFor(() => onTheWay.length === 2);
      await world.run(world.supervisor.cancelRun(run.run.runId, "user"));
      onTheWay[1]?.();
      await allEnded(world);
      await pause();
      expect(world.state.sent).toEqual([]);
      expect(world.outcomes()).toEqual(["expired", "expired"]);
    }));

  it("writes down why a call failed that was let through but had not left yet", () =>
    inWorld(async (world) => {
      const run = await world.startRun();
      world.state.beforeSending = () => {
        world.state.beforeSending = undefined;
        world.state.unreachable.add("linear");
        void world.change("linear", {});
      };
      expect(await run.call("linear_find")).toMatchObject(refused("unavailable"));
      expect(world.state.sent).toEqual([]);
      expect(Array.from(world.state.activity.values())).toMatchObject([
        { outcome: "failed", details: detailsOfFailure("unreachable") },
      ]);
    }));

  it("lets a call that has left run to its end", () =>
    inWorld(async (world) => {
      const run = await world.startRun();
      const response = run.call("linear_find");
      await waitFor(() => world.state.sent.length === 1);
      await world.change("linear", null);
      expect(world.state.sent[0]?.signal.aborted).toBe(false);
      world.state.sent[0]?.answer(answered("found"));
      expect(await response).toMatchObject({ ok: true });
    }));
});

describe("when a thread moves or may do less", () => {
  const inFullAccess = { lastTarget: targetWith("full_access") };

  /** What may happen to a thread after which its app is no longer there for it. */
  const changes: ReadonlyArray<{
    readonly name: string;
    readonly error: string;
    readonly start: (
      world: World,
    ) => Promise<{ readonly run: StartedRun; readonly save: Effect.Effect<unknown, unknown> }>;
  }> = [
    {
      name: "moves to another project",
      error: "not_allowed",
      start: async (world) => {
        const { projectId } = await world.run(world.store.createProject(home, { name: "Trip" }));
        world.state.projects.set("linear", [projectId]);
        const run = await world.startRun({ projectId });
        return { run, save: world.store.moveChatToProject(home, run.chatId, null) };
      },
    },
    {
      name: "moves under a thread that may only read",
      error: "not_allowed",
      start: async (world) => {
        const top = await world.startRun();
        const reader = await startChild(world, top, { access: "read_only" });
        const run = await world.startRun({ chatId: await startChild(world, top) });
        return { run, save: world.store.reparentChat(home, run.chatId, reader) };
      },
    },
    {
      name: "is inside one that moves under a thread that may only read",
      error: "not_allowed",
      start: async (world) => {
        const top = await world.startRun();
        const reader = await startChild(world, top, { access: "read_only" });
        const middle = await world.startRun({ chatId: await startChild(world, top) });
        const run = await world.startRun({ chatId: await startChild(world, middle) });
        return { run, save: world.store.reparentChat(home, middle.chatId, reader) };
      },
    },
    {
      name: "loses the thread that started it",
      error: "not_allowed",
      start: async (world) => {
        const top = await world.startRun();
        const run = await world.startRun({ chatId: await startChild(world, top) });
        top.input.emitter.emitTerminal({ status: "completed" });
        await waitFor(async () => (await world.runOf(top.run.runId))?.status === "completed");
        return { run, save: world.store.deleteChat(home, top.chatId) };
      },
    },
  ];

  it.each(changes)("sends nothing that was checked before it $name", ({ error, start }) =>
    inWorld(async (world) => {
      allowWrites(world);
      world.state.reply = () => answered("made");
      const { run, save } = await start(world);
      world.state.beforeSending = () => {
        world.state.beforeSending = undefined;
        Effect.runSync(save);
      };
      expect(await run.call("linear_create", { title: "Trip" })).toMatchObject(refused(error));
      expect(world.state.sent).toEqual([]);
    }),
  );

  it.each(changes)("takes its open question back at once when it $name", ({ error, start }) =>
    inWorld(async (world) => {
      const { run, save } = await start(world);
      const { response, question } = await askOne(world, run);
      await world.run(save);
      expect(await response).toMatchObject(refused(error));
      await world.questions(run.run.runId, 0);
      await expect(world.decide(question)).rejects.toMatchObject(tooLate);
      expect(world.state.sent).toEqual([]);
    }),
  );

  it.each(changes)("lets no yes through that comes as it $name", ({ start }) =>
    inWorld(async (world) => {
      const { run, save } = await start(world);
      const { response, question } = await askOne(world, run);
      Effect.runSync(save);
      await world.decide(question).catch(() => undefined);
      expect(await response).toMatchObject({ ok: false });
      expect(world.state.sent).toEqual([]);
    }),
  );

  it("asks after all when it, or a thread above it, gets a narrower mode", () =>
    inWorld(async (world) => {
      world.state.consentIn.add("home");
      world.state.reply = () => answered("made");
      const top = await world.startRun({ mode: "full_access" });
      const chatId = await startChild(world, top, inFullAccess);
      const run = await world.startRun({ chatId, mode: "full_access" });
      const { store } = world;
      const supervised = targetWith("supervised");
      const saves: ReadonlyArray<Effect.Effect<unknown, unknown>> = [
        store.updateChat(home, { chatId: top.chatId, lastTarget: supervised }),
        store.updateRunTarget(home, run.run.runId, supervised, { keepLastTarget: true }),
      ];
      for (const [index, save] of saves.entries()) {
        world.state.beforeSending = () => {
          world.state.beforeSending = undefined;
          Effect.runSync(save);
        };
        const response = run.call("linear_create", { title: `Trip ${index}` });
        const [question] = await world.questions(run.run.runId);
        if (question === undefined) throw new Error("no question");
        expect(world.state.sent).toHaveLength(index);
        await world.decide(question);
        expect(await response).toMatchObject({ ok: true });
        await world.run(
          store.updateChat(home, { chatId: top.chatId, lastTarget: targetWith("full_access") }),
        );
      }
    }));

  it("lets a yes count for its very call only, when the mode got narrower meanwhile", () =>
    inWorld(async (world) => {
      world.state.reply = () => answered("made");
      // Full access doesn't cover apps yet, so it asks.
      const run = await world.startRun({ mode: "full_access" });
      const { response, question } = await askOne(world, run);
      await world.run(world.store.updateRunTarget(home, run.run.runId, targetWith("supervised")));
      world.state.consentIn.add("home");
      await world.run(world.calls.goAhead(home));
      expect(await isAsking(world, run)).toBe(true);
      await world.decide(question);
      expect(await response).toMatchObject({ ok: true });
      await askOne(world, run);
      expect(world.state.sent).toHaveLength(1);
    }));

  it("hears of each save that narrows, and of no other", () =>
    inWorld(async (world) => {
      const { store } = world;
      const top = await world.startRun({ mode: "full_access" });
      const { chatId } = top;
      const heard: Array<string> = [];
      const stop = new AbortController();
      const following = Effect.runPromise(
        Effect.scoped(
          store
            .onThreadLimitsChanged((scope) => {
              heard.push(scope.workspaceId);
            })
            .pipe(Effect.andThen(Effect.never)),
        ),
        { signal: stop.signal },
      ).catch(() => undefined);
      const count = async (work: Effect.Effect<unknown, unknown>) => {
        const before = heard.length;
        await world.run(work);
        return heard.length - before;
      };
      let requests = 0;
      const say = (mode: Parameters<typeof targetWith>[0], keepLastTarget = false) => {
        requests += 1;
        return store.startRun(home, {
          chatId,
          clientRequestId: `said-${requests}`,
          runId: `said-${requests}`,
          prompt: "Go on",
          target: targetWith(mode),
          keepLastTarget,
        });
      };
      expect(await count(store.updateChat(home, { chatId, draftText: "And" }))).toBe(0);
      expect(await count(store.updateChat(home, { chatId, ...inFullAccess }))).toBe(0);
      expect(await count(store.moveChatToProject(home, chatId, null))).toBe(0);
      expect(await count(store.reparentChat(home, chatId, null))).toBe(0);
      expect(await count(say("full_access"))).toBe(0);
      expect(await count(say("supervised", true))).toBe(0);
      expect(await count(say("supervised"))).toBe(1);
      expect(await count(say("full_access"))).toBe(0);
      // Its message is taken back, and with it the mode that came with it.
      const takeBack = store.finishRun(home, {
        runId: "said-4",
        status: "cancelled",
        errorCode: studioUserStopErrorCode,
      });
      expect(await count(takeBack)).toBe(1);
      expect(heard).toEqual(["home", "home"]);
      stop.abort();
      await following;
      await world.run(say("full_access"));
      await world.run(say("supervised"));
      expect(heard).toHaveLength(2);
    }));
});

describe("calls that end early", () => {
  it("stops checking when the agent waits no longer", () =>
    inWorld(async (world) => {
      const run = await world.startRun();
      world.state.isListingStuck = true;
      const leaving = new AbortController();
      const response = run.call("linear_find", {}, leaving.signal);
      response.catch(() => undefined);
      await waitFor(() => world.state.stuckSignal !== undefined);
      leaving.abort();
      await expect(response).rejects.toThrow("call_cancelled");
      await waitFor(() => world.state.stuckSignal?.aborted === true);
      expect(world.state.sent).toEqual([]);
      expect(world.state.activity.size).toBe(0);
    }));

  it("ends with the app, and nothing is sent", () =>
    inWorld(async (world) => {
      const run = await world.startRun();
      const { question } = await askOne(world, run);
      await world.run(world.supervisor.shutdown(200));
      expect(["interrupted", "cancelled"]).toContain((await world.runOf(run.run.runId))?.status);
      const closed = await world.run(world.store.getApproval(home, question.approvalId));
      expect(["orphaned", "cancelled"]).toContain(closed?.status);
      await expect(world.decide(question)).rejects.toMatchObject(tooLate);
      expect(world.state.sent).toEqual([]);
    }));

  it("takes the question back when the agent waits no longer", () =>
    inWorld(async (world) => {
      const run = await world.startRun();
      const leaving = new AbortController();
      const { response, question } = await askOne(world, run, leaving.signal);
      leaving.abort();
      await expect(response).rejects.toThrow("call_cancelled");
      await waitFor(async () => (await world.runOf(run.run.runId))?.status === "running");
      await expect(world.decide(question)).rejects.toMatchObject(tooLate);
      expect(world.outcomes()).toEqual(["expired"]);
      expect(world.state.sent).toEqual([]);
    }));

  it("lets the run complete though it left a question open", () =>
    inWorld(async (world) => {
      const run = await world.startRun();
      const { response, question } = await askOne(world, run);
      run.input.emitter.emitTerminal({ status: "completed" });
      await expect(response).rejects.toThrow("run_completed");
      await waitFor(async () => (await world.runOf(run.run.runId))?.status === "completed");
      const closed = await world.run(world.store.getApproval(home, question.approvalId));
      expect(closed?.status).toBe("orphaned");
      await expect(world.decide(question)).rejects.toMatchObject(tooLate);
      expect(world.state.sent).toEqual([]);
    }));

  it.each(["settleApproval", "transitionRun"] as const)(
    "closes a question after all when %s fails at first",
    (operation) => {
      let failures = 2;
      const failing = <A, E>(isOne: boolean, work: Effect.Effect<A, E>) =>
        Effect.suspend((): Effect.Effect<A, E | StudioStoreIOError> => {
          if (!isOne || failures === 2) return work;
          failures += 1;
          return Effect.fail(busy);
        });
      return inWorld(
        async (world) => {
          const run = await world.startRun();
          const { response, question } = await askOne(world, run);
          failures = 0;
          await world.decide(question, "denied");
          // The agent need not wait for that.
          expect(await response).toMatchObject(refused("declined"));
          await expect(world.decide(question)).rejects.toMatchObject(tooLate);
          await waitFor(async () => (await world.runOf(run.run.runId))?.status === "running");
          await waitFor(() =>
            world.told.some(
              (detail) =>
                detail.kind === "approval_updated" &&
                detail.approval.status === "settled" &&
                detail.run?.status === "running",
            ),
          );
          expect(failures).toBe(2);
        },
        {
          overrideStore: ({ settleApproval, transitionRun }) => ({
            settleApproval: (...args) =>
              failing(operation === "settleApproval", settleApproval(...args)),
            transitionRun: (scope, input) =>
              failing(
                operation === "transitionRun" && input.to === "running",
                transitionRun(scope, input),
              ),
          }),
        },
      );
    },
  );

  it("lets the run complete though its question could not be closed", () =>
    inWorld(
      async (world) => {
        const run = await world.startRun();
        const leaving = new AbortController();
        const { response } = await askOne(world, run, leaving.signal);
        leaving.abort();
        await expect(response).rejects.toThrow("call_cancelled");
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect((await world.runOf(run.run.runId))?.status).toBe("waiting_approval");
        run.input.emitter.emitTerminal({ status: "completed" });
        await waitFor(async () => (await world.runOf(run.run.runId))?.finishedAt !== null);
        expect((await world.runOf(run.run.runId))?.status).toBe("completed");
      },
      { overrideStore: () => ({ expireApproval: () => Effect.fail(busy) }) },
    ));

  it.each(["listApprovals", "transitionRun"] as const)(
    "lets the run complete with a question open though %s fails at first",
    (operation) => {
      let failures = 2;
      const failing = <A, E>(isOne: boolean, work: Effect.Effect<A, E>) =>
        Effect.suspend((): Effect.Effect<A, E | StudioStoreIOError> => {
          if (!isOne || failures === 2) return work;
          failures += 1;
          return Effect.fail(busy);
        });
      return inWorld(
        async (world) => {
          const run = await world.startRun();
          const { response } = await askOne(world, run);
          failures = 0;
          run.input.emitter.emitTerminal({ status: "completed" });
          await expect(response).rejects.toThrow("run_completed");
          await waitFor(async () => (await world.runOf(run.run.runId))?.finishedAt !== null);
          expect((await world.runOf(run.run.runId))?.status).toBe("completed");
          expect(failures).toBe(2);
        },
        {
          overrideStore: ({ listApprovals, transitionRun }) => ({
            listApprovals: (...args) =>
              failing(operation === "listApprovals", listApprovals(...args)),
            transitionRun: (scope, input) =>
              failing(
                operation === "transitionRun" && input.to === "running",
                transitionRun(scope, input),
              ),
          }),
        },
      );
    },
  );

  it("doesn't let a run complete over an open approval of its harness", () =>
    inWorld(async (world) => {
      world.state.reply = () => answered("made");
      const run = await world.startRun();
      const { response, question } = await askOne(world, run);
      await world.decide(question);
      await response;
      await waitFor(async () => (await world.runOf(run.run.runId))?.status === "running");
      void askOwn(run);
      await world.questions(run.run.runId);
      run.input.emitter.emitTerminal({ status: "completed" });
      await waitFor(async () => (await world.runOf(run.run.runId))?.finishedAt !== null);
      expect((await world.runOf(run.run.runId))?.status).toBe("interrupted");
    }));

  it("sends nothing after a Stop or once the workspace is closing", () =>
    inWorld(async (world) => {
      const stopped = await world.startRun();
      world.state.beforeSending = () => {
        world.state.beforeSending = undefined;
        void world.run(world.supervisor.cancelRun(stopped.run.runId, "user"));
      };
      await stopped.call("linear_find").catch(() => undefined);
      const closing = await world.startRun();
      world.state.beforeSending = () => {
        world.state.openWorkspaces.delete("home");
      };
      expect(await closing.call("linear_find")).toMatchObject(refused("not_found"));
      expect(world.state.sent).toEqual([]);
      await allEnded(world);
      expect(world.outcomes()).toEqual(["expired", "expired"]);
    }));

  it("tells of a closed question though a Stop came first", () => {
    let stopOn: string | undefined;
    return inWorld(
      async (world) => {
        const run = await world.startRun();
        const { response, question } = await askOne(world, run);
        stopOn = run.run.runId;
        await world.decide(question, "denied");
        await response;
        await waitFor(() =>
          world.told.some(
            (detail) => detail.kind === "approval_updated" && detail.approval.status === "settled",
          ),
        );
        expect((await world.runOf(run.run.runId))?.status).toBe("cancelling");
      },
      {
        overrideStore: ({ transitionRun }) => ({
          transitionRun: (scope, input) =>
            input.runId === stopOn && input.to === "running"
              ? transitionRun(scope, { ...input, to: "cancelling" }).pipe(
                  Effect.andThen(transitionRun(scope, input)),
                )
              : transitionRun(scope, input),
        }),
      },
    );
  });

  it("can still be cancelled when its request came twice", () =>
    inWorld(
      async (world) => {
        const run = await world.startRun();
        const leaving = new AbortController();
        const { response, question } = await askOne(world, run, leaving.signal);
        leaving.abort();
        await expect(response).rejects.toThrow("call_cancelled");
        await waitFor(async () => (await world.runOf(run.run.runId))?.status === "running");
        await expect(world.decide(question)).rejects.toMatchObject(tooLate);
      },
      {
        wrapRunner: (factory) => () => {
          const runner = factory();
          return {
            ...runner,
            onMessage: (handler) =>
              runner.onMessage((message) => {
                handler(message);
                if (JSON.stringify(message).includes('"connection_tool_request"')) handler(message);
              }),
          };
        },
      },
    ));

  it("ends with a Stop, as other approvals do", () =>
    inWorld(async (world) => {
      const run = await world.startRun();
      const { question } = await askOne(world, run);
      await world.run(world.supervisor.cancelRun(run.run.runId, "user"));
      await expect(world.decide(question)).rejects.toMatchObject(tooLate);
      await waitFor(async () => (await world.runOf(run.run.runId))?.status === "cancelled");
      expect(await world.run(world.store.getApproval(home, question.approvalId))).toMatchObject({
        status: "cancelled",
      });
      expect(world.state.sent).toEqual([]);
    }));

  it("ends with the runner, and a yes after that does nothing", () =>
    inWorld(async (world) => {
      const run = await world.startRun();
      const { question } = await askOne(world, run);
      world.crashRunner();
      await waitFor(async () => (await world.runOf(run.run.runId))?.status === "interrupted");
      expect(await world.run(world.store.getApproval(home, question.approvalId))).toMatchObject({
        status: "orphaned",
      });
      await expect(world.decide(question)).rejects.toMatchObject(tooLate);
      expect(world.state.sent).toEqual([]);
    }));

  it("says of a call that was under way when the workspace closed that nobody knows", () =>
    inWorld(async (world) => {
      const run = await world.startRun();
      const response = run.call("linear_find");
      await waitFor(() => world.state.sent.length === 1);
      await world.run(world.calls.closeScope(office));
      expect(world.state.sent[0]?.signal.aborted).toBe(false);
      await world.run(world.calls.closeScope(home));
      expect(world.state.sent[0]?.signal.aborted).toBe(true);
      expect(await response).toMatchObject(refused("outcome_unknown"));
      expect(world.outcomes()).toEqual(["unknown"]);
    }));
});

describe("answers that get lost", () => {
  it("tells the agent to look before it tries a change again", () =>
    inWorld(async (world) => {
      allowWrites(world);
      const run = await world.startRun();
      const change = run.call("linear_create");
      await waitFor(() => world.state.sent.length === 1);
      world.state.sent[0]?.breakOff();
      const response = await change;
      expect(response).toMatchObject(refused("outcome_unknown"));
      expect(text(response)).toContain("may or may not have happened");
      const lookup = run.call("linear_find");
      await waitFor(() => world.state.sent.length === 2);
      world.state.sent[1]?.answer({ kind: "lost" });
      expect(text(await lookup)).toContain("you can call it again");
      expect(world.outcomes()).toEqual(["unknown", "unknown"]);
      // Never by itself.
      expect(world.state.sent).toHaveLength(2);
    }));

  it("waits for an app only so long", () =>
    inWorld(
      async (world) => {
        const run = await world.startRun();
        expect(await run.call("linear_find")).toMatchObject(refused("outcome_unknown"));
        expect(world.state.sent[0]?.signal.aborted).toBe(true);
      },
      { callTimeoutMillis: 30 },
    ));

  it("makes one change of the same call twice at once", () =>
    inWorld(async (world) => {
      allowWrites(world);
      const run = await world.startRun();
      const twice = [
        run.call("linear_create", { title: "Trip", tags: ["a"] }),
        run.call("linear_create", { tags: ["a"], title: "Trip" }),
      ];
      const other = run.call("linear_create", { title: "Another", tags: ["a"] });
      await waitFor(() => world.state.sent.length === 2);
      for (const { answer } of world.state.sent) answer(answered("made"));
      expect(await Promise.all([...twice, other])).toMatchObject([
        { ok: true },
        { ok: true },
        { ok: true },
      ]);
      expect(world.state.sent).toHaveLength(2);
    }));

  it("asks one question for the same call twice, and keeps it while one still waits", () =>
    inWorld(async (world) => {
      world.state.reply = () => answered("made");
      const run = await world.startRun();
      const leaving = new AbortController();
      const first = await askOne(world, run, leaving.signal);
      const second = run.call("linear_create", { title: "Trip" });
      await new Promise((resolve) => setTimeout(resolve, 20));
      leaving.abort();
      await expect(first.response).rejects.toThrow("call_cancelled");
      await world.decide(first.question);
      expect(await second).toMatchObject({ ok: true });
      expect(world.state.sent).toHaveLength(1);
    }));

  it("gives an answer nobody was there for to the same call, once", () =>
    inWorld(async (world) => {
      allowWrites(world);
      const run = await world.startRun();
      const leaving = new AbortController();
      const left = run.call("linear_create", { title: "Trip" }, leaving.signal);
      left.catch(() => undefined);
      await waitFor(() => world.state.sent.length === 1);
      leaving.abort();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(world.state.sent[0]?.signal.aborted).toBe(false);
      world.state.sent[0]?.answer(answered("made"));
      await waitFor(() => world.outcomes()[0] === "allowed" && world.state.activity.size === 1);
      await waitFor(() =>
        Array.from(world.state.activity.values()).every(({ finishedAt }) => finishedAt !== null),
      );
      expect(await run.call("linear_create", { title: "Trip" })).toMatchObject({
        content: [{ text: "made" }],
      });
      expect(world.state.sent).toHaveLength(1);
      world.state.reply = () => answered("made again");
      expect(await run.call("linear_create", { title: "Trip" })).toMatchObject({
        content: [{ text: "made again" }],
      });
      expect(world.state.sent).toHaveLength(2);
    }));

  it("hands an answer that came while the next one was checked to all who ask until then", () => {
    let checking: Promise<void> | undefined;
    return inWorld(
      async (world) => {
        allowWrites(world);
        const run = await world.startRun();
        const create = (signal?: AbortSignal) =>
          run.call("linear_create", { title: "Trip" }, signal);
        const leaving = new AbortController();
        const first = create(leaving.signal);
        await waitFor(() => world.state.sent.length === 1);
        const look = Promise.withResolvers<void>();
        checking = look.promise;
        const second = create();
        await pause();
        leaving.abort();
        await expect(first).rejects.toThrow("call_cancelled");
        world.state.sent[0]?.answer(answered("made"));
        await allEnded(world);
        const third = create();
        await pause();
        world.state.reply = () => answered("made again");
        checking = undefined;
        look.resolve();
        expect(await second).toMatchObject({ content: [{ text: "made" }] });
        expect(await third).toMatchObject({ content: [{ text: "made" }] });
        expect(world.state.sent).toHaveLength(1);
        // It was handed over, so this is a new one.
        expect(await create()).toMatchObject({ content: [{ text: "made again" }] });
        expect(world.state.sent).toHaveLength(2);
      },
      {
        overrideStore: (real) => ({
          getChat: (...of) =>
            Effect.promise(async () => checking).pipe(Effect.andThen(real.getChat(...of))),
        }),
      },
    );
  });

  it.each(["under way", "finished"] as const)(
    "tells of a call with another sign-in that is %s, and makes or asks nothing",
    (state) =>
      inWorld(async (world) => {
        allowWrites(world);
        const run = await world.startRun();
        const create = () => run.call("linear_create", { title: "Trip" });
        const sent = await leaveOne(world, run, "linear_create");
        if (state === "finished") {
          sent?.answer(answered("made"));
          await allEnded(world);
        }
        world.state.reply = () => answered("made again");
        await world.change("linear", { signInId: "second", rules: withRules({ write: "ask" }) });
        const told = await create();
        expect(told).toMatchObject(refused("outcome_unknown"));
        expect(JSON.stringify(told)).toContain("before you repeat it");
        await world.questions(run.run.runId, 0);
        sent?.answer(answered("made"));
        await allEnded(world);
        expect(world.state.sent).toHaveLength(1);
        expect(world.outcomes()).toEqual(["allowed"]);

        await world.change("linear", { rules: withRules({ write: "allow" }) });
        // What was not over when that was said is told of once more.
        const toldLast = state === "under way" ? await create() : told;
        expect(toldLast).toMatchObject(refused("outcome_unknown"));
        expect(world.state.sent).toHaveLength(1);
        // It was told, so this is a new one.
        expect(await create()).toMatchObject({ content: [{ text: "made again" }] });
        expect(world.state.sent.map(({ signInId }) => signInId)).toEqual(["first", "second"]);
      }),
  );

  it("makes no change twice when the sign-in changes back while the same call comes again", () =>
    inWorld(async (world) => {
      allowWrites(world);
      const run = await world.startRun();
      const create = () => run.call("linear_create", { title: "Trip" });
      const first = create();
      await waitFor(() => world.state.sent.length === 1);
      world.state.reply = () => answered("made again");
      await world.change("linear", { signInId: "second" });
      const told = await create();
      expect(told).toMatchObject(refused("outcome_unknown"));
      expect(JSON.stringify(told)).toContain("still under way");
      await world.change("linear", { signInId: "first" });
      const third = create();
      await pause();
      world.state.sent[0]?.answer(answered("made"));
      expect(await first).toMatchObject({ content: [{ text: "made" }] });
      expect(await third).toMatchObject({ content: [{ text: "made" }] });
      expect(world.state.sent).toHaveLength(1);
    }));

  it("makes no change twice when the sign-in changes several times and back", () => {
    let checking: Promise<void> | undefined;
    return inWorld(
      async (world) => {
        allowWrites(world);
        const run = await world.startRun();
        const create = (signal?: AbortSignal) =>
          run.call("linear_create", { title: "Trip" }, signal);
        const first = create();
        await waitFor(() => world.state.sent.length === 1);
        world.state.reply = () => answered("made again");
        // Nobody is told anything, so the first one still counts after each of these.
        for (const signInId of ["second", "third"]) {
          const look = Promise.withResolvers<void>();
          checking = look.promise;
          await world.change("linear", { signInId });
          const leaving = new AbortController();
          const cancelled = create(leaving.signal);
          await pause();
          leaving.abort();
          await expect(cancelled).rejects.toThrow("call_cancelled");
          checking = undefined;
          look.resolve();
        }
        expect(await create()).toMatchObject(refused("outcome_unknown"));
        await world.change("linear", { signInId: "first" });
        world.state.sent[0]?.answer(answered("made"));
        expect(await first).toMatchObject({ content: [{ text: "made" }] });
        expect(world.state.sent).toHaveLength(1);
      },
      {
        overrideStore: (real) => ({
          getChat: (...of) =>
            Effect.promise(async () => checking).pipe(Effect.andThen(real.getChat(...of))),
        }),
      },
    );
  });

  it("sends no lookup once more after its caller was told to make it again", () =>
    inWorld(async (world) => {
      const run = await world.startRun();
      const find = () => run.call("linear_find");
      const first = find();
      await waitFor(() => world.state.sent.length === 1);
      await world.change("linear", { signInId: "second" });
      expect(await find()).toMatchObject(refused("outcome_unknown"));
      const [sent] = world.state.sent;
      expect(sent?.mayLeaveAgain()).toBe(false);
      sent?.answer({ kind: "not_sent", error: "unavailable" });
      expect(await first).toMatchObject(refused("unavailable"));
      expect(world.state.sent).toHaveLength(1);
    }));

  it("gives a missed answer only to who may still use the tool, and never makes the change twice", () =>
    inWorld(async (world) => {
      allowWrites(world);
      const run = await world.startRun();
      (await leaveOne(world, run, "linear_create"))?.answer(answered("made"));
      await allEnded(world);
      const again = () => run.call("linear_create", { title: "Trip" });
      await world.change("linear", { rules: withRules({ write: "block" }) });
      expect(await again()).toMatchObject(refused("not_allowed"));
      world.state.isSignedIn = false;
      expect(await again()).toMatchObject(refused("not_found"));
      world.state.isSignedIn = true;
      // As when a sign-in is renewed, or the app was used elsewhere.
      await world.change("linear", { rules: withRules({ write: "ask" }), accountLabel: "ana" });
      expect(await again()).toMatchObject({ content: [{ text: "made" }] });
      expect(world.state.sent).toHaveLength(1);
    }));

  it.each([
    ["disconnected", null, "not_found"],
    ["blocked", { rules: withRules({ write: "block" }) }, "not_allowed"],
    ["signed out", { status: "signed_out" }, "signed_out"],
  ] as const)("lets nobody join a call that has left once it is %s", (_, change, error) =>
    inWorld(async (world) => {
      allowWrites(world);
      const before = world.state.apps;
      const run = await world.startRun();
      const create = (signal?: AbortSignal) => run.call("linear_create", { title: "Trip" }, signal);
      const leaving = new AbortController();
      const first = create(leaving.signal);
      await waitFor(() => world.state.sent.length === 1);
      await world.change("linear", change);
      expect(await create()).toMatchObject(refused(error));
      leaving.abort();
      await expect(first).rejects.toThrow("call_cancelled");
      world.state.apps = before;
      const again = create();
      await new Promise((resolve) => setTimeout(resolve, 20));
      world.state.sent[0]?.answer(answered("made"));
      expect(await again).toMatchObject({ content: [{ text: "made" }] });
      expect(world.state.sent).toHaveLength(1);
      // It was handed over, so this is a new one.
      world.state.reply = () => answered("made again");
      expect(await create()).toMatchObject({ content: [{ text: "made again" }] });
    }),
  );

  it("keeps the answer of a call that has left from those who could not join it", () =>
    inWorld(async (world) => {
      allowWrites(world);
      const run = await world.startRun();
      const sent = await leaveOne(world, run, "linear_create");
      const create = () => run.call("linear_create", { title: "Trip" });
      await world.change("linear", { rules: withRules({ write: "block" }) });
      expect(await create()).toMatchObject(refused("not_allowed"));
      sent?.answer(answered("made"));
      await allEnded(world);
      allowWrites(world);
      expect(await create()).toMatchObject({ content: [{ text: "made" }] });
      expect(world.state.sent).toHaveLength(1);
    }));

  it("tells of an earlier lookup with another sign-in, which can be made again", () =>
    inWorld(async (world) => {
      const run = await world.startRun();
      const first = run.call("linear_find");
      await waitFor(() => world.state.sent.length === 1);
      await world.change("linear", { signInId: "second" });
      const told = await run.call("linear_find");
      expect(told).toMatchObject(refused("outcome_unknown"));
      expect(JSON.stringify(told)).toContain("you can call it again");
      world.state.reply = () => answered("there");
      expect(await run.call("linear_find")).toMatchObject({ content: [{ text: "there" }] });
      world.state.sent[0]?.answer(answered("here"));
      expect(await first).toMatchObject({ content: [{ text: "here" }] });
    }));

  it("joins no call by a look that a change made old", () =>
    inWorld(
      async (world) => {
        allowWrites(world);
        const run = await world.startRun();
        const create = () => run.call("linear_create", { title: "Trip" });
        const first = create();
        await waitFor(() => world.state.sent.length === 1);
        world.state.stuckChat = run.chatId;
        const second = create();
        await pause();
        world.state.stuckChat = undefined;
        await world.change("linear", { signInId: "second" });
        expect(await second).toMatchObject(refused("outcome_unknown"));
        world.state.sent[0]?.answer(answered("here"));
        expect(await first).toMatchObject({ content: [{ text: "here" }] });
      },
      { portTimeoutMillis: 300 },
    ));

  it("keeps the newer answer when the lookup before it ends after it", () =>
    inWorld(async (world) => {
      const run = await world.startRun();
      const find = () => run.call("linear_find", { title: "Trip" });
      const first = find();
      await waitFor(() => world.state.sent.length === 1);
      await world.change("linear", { signInId: "second" });
      expect(await find()).toMatchObject(refused("outcome_unknown"));
      (await leaveOne(world, run, "linear_find"))?.answer(answered("there"));
      await pause();
      world.state.sent[0]?.answer(answered("here"));
      expect(await first).toMatchObject({ content: [{ text: "here" }] });
      await allEnded(world);
      expect(await find()).toMatchObject({ content: [{ text: "there" }] });
      expect(world.state.sent).toHaveLength(2);
    }));

  it("makes a call again that never left, or only looked something up", () =>
    inWorld(async (world) => {
      allowWrites(world);
      const run = await world.startRun();
      (await leaveOne(world, run, "linear_create"))?.answer({
        kind: "not_sent",
        error: "unavailable",
      });
      (await leaveOne(world, run, "linear_find"))?.answer({ kind: "lost" });
      await allEnded(world);
      expect(world.outcomes()).toEqual(["failed", "unknown"]);
      world.state.reply = () => answered("now");
      for (const tool of ["linear_create", "linear_find"]) {
        expect(await run.call(tool, { title: "Trip" })).toMatchObject({ ok: true });
      }
      expect(world.state.sent).toHaveLength(4);
    }));

  it.each([
    ["could not be saved", "isActivityBroken"],
    ["took too long to save", "isActivityStuck"],
    ["was saved without a word", "isActivitySilent"],
  ] as const)("keeps one line of a call whose first line %s", (_, trouble) =>
    inWorld(
      async (world) => {
        const run = await world.startRun();
        const { response, question } = await askOne(world, run);
        world.state[trouble] = true;
        await world.decide(question);
        await waitFor(() => world.state.sent.length === 1);
        world.state[trouble] = false;
        world.state.sent[0]?.answer({ kind: "answered", content: [], isError: true });
        expect(await response).toMatchObject({ ok: true, isError: true });
        const lines = Array.from(world.state.activity.values());
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatchObject({
          outcome: "failed",
          approvalId: question.approvalId,
          details: detailsOfFailure("app_error"),
        });
        expect(lines[0]?.finishedAt).not.toBeNull();
      },
      { portTimeoutMillis: 200 },
    ),
  );

  it("gives no reason for a call whose end is unknown as the workspace closed meanwhile", () =>
    inWorld(async (world) => {
      const run = await world.startRun();
      world.state.isActivityBroken = true;
      const response = run.call("linear_find");
      await waitFor(() => world.state.sent.length === 1);
      world.state.isActivityBroken = false;
      world.state.isActivityStuck = true;
      world.state.sent[0]?.answer({ kind: "answered", content: [], isError: true });
      await pause();
      world.state.isActivityStuck = false;
      await world.run(world.calls.closeScope(home));
      await response;
      expect(Array.from(world.state.activity.values())).toMatchObject([
        { outcome: "unknown", details: [] },
      ]);
    }));

  it("brings back no line that went with its connection", () =>
    inWorld(async (world) => {
      const run = await world.startRun();
      const response = run.call("linear_find");
      await waitFor(() => world.state.sent.length === 1);
      await world.change("linear", null);
      world.state.activity.clear();
      world.state.sent[0]?.answer(answered("found"));
      expect(await response).toMatchObject({ ok: true });
      expect(world.outcomes()).toEqual([]);
    }));

  it("isn't held up by an activity that never answers", () =>
    inWorld(
      async (world) => {
        world.state.isActivityStuck = true;
        world.state.reply = () => answered("found");
        const run = await world.startRun();
        expect(await run.call("linear_find")).toMatchObject({ ok: true });
      },
      { portTimeoutMillis: 50 },
    ));

  it("never turns a call that went through into a failure the agent would repeat", () =>
    inWorld(async (world) => {
      allowWrites(world);
      world.state.isActivityBroken = true;
      const run = await world.startRun();
      world.state.reply = () => answered("x".repeat(9 * 1024 * 1024));
      const long = await run.call("linear_create", { title: "a" });
      expect(long.ok).toBe(true);
      expect(text(long)).toContain("Don't repeat the call");
      const loop: Record<string, unknown> = {};
      loop.self = loop;
      world.state.reply = () => ({ kind: "answered", content: [loop], isError: false });
      expect(text(await run.call("linear_create", { title: "b" }))).toContain("can't read");
      world.state.reply = () => ({ kind: "not_sent", error: "signed_out" });
      expect(await run.call("linear_create", { title: "c" })).toMatchObject(refused("signed_out"));
    }));
});
