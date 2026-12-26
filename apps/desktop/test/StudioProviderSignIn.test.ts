import { it } from "@effect/vitest";
import type { ProviderSetupResult, RunnerProviderCapability } from "@zeke/shared";
import { Effect, Fiber } from "effect";
import { assert, describe } from "vitest";
import { Studio } from "../src/main/studio/Studio.ts";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import type { StudioProviderActionKind } from "../src/studioIpc.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type { HarnessAdapter } from "../src/runner/HarnessAdapter.ts";
import { waitForEffect } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";

const page = "https://auth.openai.com/oauth/authorize?state=one-time";
const done: ProviderSetupResult = { outcome: "done", message: null };

/** Codex whose sign-in hands over `url`, then waits to be finished or aborted. */
const makeCodex = (url: string, startStatus: RunnerProviderCapability["status"]) => {
  const seen = { retired: 0, aborted: false, finish: () => {}, signOut: () => {} };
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
    runSetupStep: (step, signal, browser) => {
      if (step === "sign_out") {
        return new Promise((resolve) => {
          seen.signOut = () => {
            status = "signed_out";
            resolve(done);
          };
        });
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
        browser.openPage({ url });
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

  it.effect("opens Claude's code page and passes a pasted code on, never a broken one", () =>
    Effect.gen(function* () {
      const codePage = "https://claude.ai/oauth/authorize?code=true";
      const codes: Array<string> = [];
      const claude: { handOver: (() => void) | undefined } = { handOver: undefined };
      const handOver = () => claude.handOver?.();
      let withCode = true;
      const adapter: HarnessAdapter = {
        ...makeFakeAdapter({ provider: "claude-code" }),
        runSetupStep: (_step, signal, browser) =>
          new Promise((resolve) => {
            signal.addEventListener("abort", () =>
              resolve({ outcome: "cancelled", message: null }),
            );
            browser.onCode(async (code) => {
              codes.push(code);
              return code.includes("#") ? null : "Copy all of it.";
            });
            claude.handOver = () =>
              browser.openPage({
                url: "https://claude.com/cai/oauth/authorize",
                ...(withCode ? { codeUrl: codePage } : {}),
              });
          }),
      };
      const harness = makeStudioHarness({ adapters: () => [adapter] });
      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        const act = (action: StudioProviderActionKind, code?: string) =>
          studio.triggerProviderAction({
            provider: "claude-code",
            action,
            ...(code !== undefined ? { code } : {}),
          });
        const refusalOf = (code: string) =>
          act("submit_sign_in_code", code).pipe(
            Effect.map((answer) => (answer.ok ? answer.data.codeRefusal : answer.message)),
          );
        yield* studio.getCapabilities(false);
        assert.include((yield* refusalOf("abc#def")) ?? "", "has ended");

        const signIn = yield* Effect.forkChild(act("sign_in"));
        yield* waitForEffect(() => Effect.sync(() => claude.handOver !== undefined));
        // Asked for before Claude has handed its pages over: it opens once they are here.
        assert.isTrue((yield* act("open_sign_in")).ok);
        const asked = yield* Effect.forkChild(act("open_sign_in_code"));
        yield* Effect.yieldNow;
        assert.deepStrictEqual(harness.openedUrls, []);
        handOver();
        assert.isTrue((yield* Fiber.join(asked)).ok);
        yield* waitForEffect(() => Effect.sync(() => harness.openedUrls.length === 2));
        assert.isTrue((yield* act("open_sign_in_code")).ok);
        assert.strictEqual(harness.openedUrls.at(-1), codePage);

        assert.strictEqual(yield* refusalOf("half"), "Copy all of it.");
        // One line is one code: a break in it would reach Claude as two.
        assert.include((yield* refusalOf("abc\ndef#ghi")) ?? "", "no spaces");
        assert.isNull(yield* refusalOf("  abc#def \n"));
        assert.deepStrictEqual(codes, ["half", "abc#def"]);

        yield* act("cancel_setup");
        yield* Fiber.join(signIn);

        // Without a page that shows a code, asking for it says so instead of offering a field.
        withCode = false;
        claude.handOver = undefined;
        const without = yield* Effect.forkChild(act("sign_in"));
        yield* waitForEffect(() => Effect.sync(() => claude.handOver !== undefined));
        const missing = yield* Effect.forkChild(act("open_sign_in_code"));
        handOver();
        assert.isFalse((yield* Fiber.join(missing)).ok);
        yield* act("cancel_setup");
        yield* Fiber.join(without);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "signing out ends the provider's runs, starts no other, and lets no session resume",
    () =>
      Effect.gen(function* () {
        const { adapter, seen } = makeCodex(page, "ready");
        const signOutAsked = { value: false };
        const harness = makeStudioHarness({
          adapters: () => [
            {
              ...adapter,
              runSetupStep: (step, signal, browser) => {
                signOutAsked.value ||= step === "sign_out";
                return adapter.runSetupStep!(step, signal, browser);
              },
            },
          ],
        });
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          yield* studio.getCapabilities(false);
          const chat = yield* studio.createChat({ title: "Sign out" });
          assert.isTrue(chat.ok);
          if (!chat.ok) return;
          const start = (clientRequestId: string) =>
            studio.startRun({
              chatId: chat.data.chatId,
              clientRequestId,
              prompt: "Work",
              target: {
                providerInstanceId: "codex:default",
                provider: "codex",
                model: "codex-model",
                options: { permissionMode: "supervised" },
              },
              expectedScope: scopeA,
            });
          const signOut = studio.triggerProviderAction({ provider: "codex", action: "sign_out" });

          const running = yield* start("req-before");
          assert.isTrue(running.ok);
          if (!running.ok) return;
          const signingOut = yield* Effect.forkChild(signOut);
          yield* waitForEffect(() => Effect.sync(() => signOutAsked.value));

          const run = yield* store.getRun(scopeA, running.data.run.runId);
          assert.strictEqual(run?.status, "cancelled");
          // Codex still has the old login here, so nothing may start with it, and a second
          // sign-out is turned down without opening the way again.
          assert.isFalse((yield* signOut).ok);
          const during = yield* start("req-during");
          assert.isFalse(during.ok);
          if (!during.ok) assert.include(during.message, "being signed out");

          seen.signOut();
          const answer = yield* Fiber.join(signingOut);
          assert.isTrue(answer.ok);
          if (answer.ok) {
            assert.deepStrictEqual(answer.data.setup, done);
            assert.strictEqual(answer.data.capabilities?.[0]?.status, "signed_out");
          }
          yield* waitForEffect(() => Effect.sync(() => seen.retired > 0));
          // The gate opens again: a later start is refused, if at all, for another reason.
          const later = yield* start("req-after");
          if (!later.ok) assert.notInclude(later.message, "being signed out");
        }).pipe(Effect.provide(harness.layer));
      }),
  );
});
