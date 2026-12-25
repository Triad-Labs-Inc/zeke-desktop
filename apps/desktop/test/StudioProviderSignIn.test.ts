import { it } from "@effect/vitest";
import type { ProviderSetupResult, RunnerProviderCapability } from "@zeke/shared";
import { Effect, Fiber } from "effect";
import { assert, describe } from "vitest";
import { Studio } from "../src/main/studio/Studio.ts";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type { HarnessAdapter } from "../src/runner/HarnessAdapter.ts";
import { waitForEffect } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";

const page = "https://auth.openai.com/oauth/authorize?state=one-time";
const done: ProviderSetupResult = { outcome: "done", message: null };

/** Codex whose sign-in hands over `url`, then waits to be finished or aborted. */
const makeCodex = (url: string, startStatus: RunnerProviderCapability["status"]) => {
  const seen = { retired: 0, aborted: false, finish: () => {} };
  let status = startStatus;
  const base = makeFakeAdapter({ provider: "codex" });
  const adapter: HarnessAdapter = {
    ...base,
    probeCapability: async () => ({ ...(await base.probeCapability()), status }),
    retireSessions: async (filter) => {
      seen.retired += 1;
      await base.retireSessions(filter);
    },
    startRun: async (input) => {
      input.emitter.emitStarted();
      const ended = new Promise<void>((resolve) => {
        input.abortSignal.addEventListener("abort", () => {
          input.emitter.emitTerminal({ status: "cancelled" });
          resolve();
        });
      });
      return { cancel: async () => {}, done: ended };
    },
    runSetupStep: (step, signal, onSignInUrl) => {
      if (step === "sign_out") {
        status = "signed_out";
        return Promise.resolve(done);
      }
      return new Promise((resolve) => {
        seen.finish = () => {
          status = "ready";
          resolve(done);
        };
        signal.addEventListener("abort", () => {
          seen.aborted = true;
          resolve({ outcome: "cancelled", message: null });
        });
        onSignInUrl(url);
      });
    },
  };
  return { adapter, seen };
};

describe("Signing in to a provider from Studio", () => {
  it.effect("opens the vendor's page, opens it again while it waits, and forgets it after", () =>
    Effect.gen(function* () {
      const { adapter, seen } = makeCodex(page, "signed_out");
      const harness = makeStudioHarness({ adapters: () => [adapter] });
      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        const act = (action: "sign_in" | "open_sign_in") =>
          studio.triggerProviderAction({ provider: "codex", action, expectedScope: scopeA });
        assert.strictEqual((yield* act("open_sign_in")).ok, false);

        const signIn = yield* Effect.forkChild(act("sign_in"));
        yield* waitForEffect(() => Effect.sync(() => harness.openedUrls.length === 1));
        const again = yield* act("open_sign_in");
        assert.strictEqual(again.ok, true);
        // The page's address holds one-time state, so the window never gets it.
        assert.notInclude(JSON.stringify(again), "auth.openai.com");
        assert.deepStrictEqual(harness.openedUrls, [page, page]);

        seen.finish();
        const answer = yield* Fiber.join(signIn);
        assert.isTrue(answer.ok);
        if (answer.ok) {
          assert.deepStrictEqual(answer.data.setup, done);
          assert.strictEqual(answer.data.capabilities?.[0]?.status, "ready");
        }
        assert.notInclude(JSON.stringify(answer), "auth.openai.com");
        assert.strictEqual((yield* act("open_sign_in")).ok, false);
        assert.lengthOf(harness.openedUrls, 2);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("opens nothing it doesn't know as the vendor's page, and ends that sign-in", () =>
    Effect.gen(function* () {
      const { adapter, seen } = makeCodex("https://auth.openai.com.evil.example/", "signed_out");
      const harness = makeStudioHarness({ adapters: () => [adapter] });
      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        const answer = yield* studio.triggerProviderAction({
          provider: "codex",
          action: "sign_in",
        });
        assert.isTrue(answer.ok);
        if (answer.ok) {
          assert.strictEqual(answer.data.setup?.outcome, "failed");
          assert.include(answer.data.setup?.message ?? "", "codex login");
        }
        assert.isTrue(seen.aborted);
        assert.deepStrictEqual(harness.openedUrls, []);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("signing out ends the provider's runs first and lets no session resume", () =>
    Effect.gen(function* () {
      const { adapter, seen } = makeCodex(page, "ready");
      const harness = makeStudioHarness({ adapters: () => [adapter] });
      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        const store = yield* StudioStore;
        yield* studio.getCapabilities(false);
        const chat = yield* studio.createChat({ title: "Sign out" });
        assert.isTrue(chat.ok);
        if (!chat.ok) return;
        const started = yield* studio.startRun({
          chatId: chat.data.chatId,
          clientRequestId: "req-sign-out",
          prompt: "Work",
          target: {
            providerInstanceId: "codex:default",
            provider: "codex",
            model: "codex-model",
            options: { permissionMode: "supervised" },
          },
          expectedScope: scopeA,
        });
        assert.isTrue(started.ok);
        if (!started.ok) return;
        const answer = yield* studio.triggerProviderAction({
          provider: "codex",
          action: "sign_out",
        });
        assert.isTrue(answer.ok);
        if (answer.ok) {
          assert.deepStrictEqual(answer.data.setup, done);
          assert.strictEqual(answer.data.capabilities?.[0]?.status, "signed_out");
        }
        const run = yield* store.getRun(scopeA, started.data.run.runId);
        assert.strictEqual(run?.status, "cancelled");
        yield* waitForEffect(() => Effect.sync(() => seen.retired > 0));
      }).pipe(Effect.provide(harness.layer));
    }),
  );
});
