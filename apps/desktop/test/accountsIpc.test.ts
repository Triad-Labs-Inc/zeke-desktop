import { assert, describe, it } from "@effect/vitest";
import { AccountsView } from "@zeke/shared";
import { Effect, Schema } from "effect";
import { pathToFileURL } from "node:url";
import { IpcChannel } from "../src/ipc.ts";
import { notices } from "../src/main/accounts/Accounts.ts";
import { isAppSender, makeAccountsIpcHandlers } from "../src/main/accounts/accountsIpc.ts";
import { accountsLayer, ada, makeWorld, type TestWorld, waitForView } from "./accountsFakes.ts";

const withHandlers = <A, E>(
  world: TestWorld,
  use: (handlers: Effect.Success<typeof makeAccountsIpcHandlers>) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    yield* waitForView(() => true);
    return yield* use(yield* makeAccountsIpcHandlers);
  }).pipe(Effect.provide(accountsLayer(world)));

describe("Account IPC handlers", () => {
  it.effect("answer with an AccountsView the shared Schema decodes", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const encoded = yield* withHandlers(world, (handlers) =>
        handlers[IpcChannel.getAccounts](undefined),
      );
      const view = yield* Schema.decodeEffect(AccountsView)(encoded);
      assert.deepStrictEqual(view.accounts, []);
      assert.strictEqual(view.signIn, "idle");
    }),
  );

  it.effect("finish a sign-in with a pasted code, spaces and all", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const view = yield* withHandlers(world, (handlers) =>
        Effect.gen(function* () {
          yield* handlers[IpcChannel.startSignIn](undefined);
          const code = world.server.issueCode(world.browser.opened[0] ?? "", ada);
          return yield* handlers[IpcChannel.pasteSignInCode](`  ${code}\n`);
        }),
      );
      assert.deepStrictEqual(view.accounts, [{ ...ada, status: "signed-in" }]);
      assert.notInclude(JSON.stringify(view), "session-token");
    }),
  );

  it.effect("refuse pasted input that is not a code, without calling the server", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const answers = yield* withHandlers(world, (handlers) =>
        Effect.gen(function* () {
          yield* handlers[IpcChannel.startSignIn](undefined);
          const results = [];
          for (const input of [42, null, { code: "x" }, "", "not a code!", "a".repeat(5000)]) {
            results.push(yield* handlers[IpcChannel.pasteSignInCode](input));
          }
          return results;
        }),
      );
      for (const view of answers) {
        assert.strictEqual(view.notice, notices.notACode);
        // The sign-in keeps waiting for a real code.
        assert.strictEqual(view.signIn, "waiting");
      }
      assert.isFalse(world.server.requests.some((r) => r.path === "/api/auth/electron/token"));
    }),
  );

  it.effect("ignore a sign-out for an id that is not valid", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const view = yield* withHandlers(world, (handlers) =>
        Effect.gen(function* () {
          yield* handlers[IpcChannel.startSignIn](undefined);
          const code = world.server.issueCode(world.browser.opened[0] ?? "", ada);
          yield* handlers[IpcChannel.pasteSignInCode](code);
          for (const input of [undefined, 7, "", "../../etc", "x".repeat(500), { id: ada.id }]) {
            yield* handlers[IpcChannel.signOut](input);
          }
          return yield* handlers[IpcChannel.getAccounts](undefined);
        }),
      );
      assert.deepStrictEqual(view.accounts, [{ ...ada, status: "signed-in" }]);
      assert.isFalse(world.server.requests.some((r) => r.path === "/api/auth/sign-out"));
    }),
  );
});

const sender = (frameUrl: string) => ({ isAppWindowMainFrame: true, frameUrl });

describe("isAppSender", () => {
  const packaged = "file:///Applications/Zeke.app/Contents/Resources/app/out/renderer/index.html";
  const devServer = "http://localhost:5173/";

  it("accepts the main frame of the app's window showing the app's page", () => {
    assert.isTrue(isAppSender({ isAppWindowMainFrame: true, frameUrl: packaged }, packaged));
    assert.isTrue(
      isAppSender({ isAppWindowMainFrame: true, frameUrl: `${packaged}#accounts` }, packaged),
    );
    assert.isTrue(
      isAppSender({ isAppWindowMainFrame: true, frameUrl: "http://localhost:5173/x" }, devServer),
    );
  });

  it("compares a packaged page as a file path, as Windows and Chromium write it", () => {
    // Node's pathToFileURL writes the drive letter as it was given;
    // Chromium may write it in lower case.
    const windowsApp = "file:///C:/Program%20Files/Zeke/resources/app/out/renderer/index.html";
    assert.isTrue(
      isAppSender(
        sender("file:///c:/Program%20Files/Zeke/resources/app/out/renderer/index.html"),
        windowsApp,
        "win32",
      ),
    );
    assert.isFalse(isAppSender(sender("file:///C:/Other/index.html"), windowsApp, "win32"));
    // A space, written escaped by one side and from a plain path by the other.
    const macApp = pathToFileURL("/Users/a b/Zeke.app/Contents/out/renderer/index.html").href;
    assert.isTrue(
      isAppSender(
        sender("file:///Users/a%20b/Zeke.app/Contents/out/renderer/index.html"),
        macApp,
        "darwin",
      ),
    );
  });

  it("refuses a subframe, a gone frame, or any other page", () => {
    assert.isFalse(isAppSender({ isAppWindowMainFrame: false, frameUrl: packaged }, packaged));
    assert.isFalse(isAppSender({ isAppWindowMainFrame: true, frameUrl: undefined }, packaged));
    for (const frameUrl of [
      "file:///tmp/other.html",
      "https://example.com/",
      "http://localhost:5174/",
      "not a url",
    ]) {
      assert.isFalse(isAppSender({ isAppWindowMainFrame: true, frameUrl }, packaged), frameUrl);
      assert.isFalse(isAppSender({ isAppWindowMainFrame: true, frameUrl }, devServer), frameUrl);
    }
  });
});
