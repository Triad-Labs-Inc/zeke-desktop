import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Logger } from "effect";
import { IpcChannel } from "../src/ipc.ts";
import {
  clampSidebarWidth,
  sidebarDefaultWidth,
  sidebarWidthArgument,
  sidebarWidthFromArguments,
} from "../src/sidebarWidth.ts";
import {
  clampToWorkArea,
  type DisplayArea,
  initialWindowBounds,
} from "../src/main/windowLayout/windowBounds.ts";
import {
  layoutFromFile,
  WindowLayout,
  WindowLayoutFile,
} from "../src/main/windowLayout/WindowLayout.ts";
import { makeWindowLayoutIpcHandlers } from "../src/main/windowLayout/windowLayoutIpc.ts";
import { SelectionFileFailed } from "../src/main/workspaces/SelectionFile.ts";

const minimum = { width: 1084, height: 600 };
// A laptop's screen with the menu bar (25) and the Dock (70) taken out.
const laptop: DisplayArea = { id: 1, workArea: { x: 0, y: 25, width: 1512, height: 887 } };
// A monitor to its right.
const monitor: DisplayArea = { id: 2, workArea: { x: 1512, y: 0, width: 2560, height: 1415 } };

describe("initialWindowBounds", () => {
  it("fills the primary display's work area the first time", () => {
    assert.deepStrictEqual(
      initialWindowBounds({
        saved: undefined,
        displays: [laptop, monitor],
        primary: laptop,
        minimum,
      }),
      laptop.workArea,
    );
  });

  it("opens where it was on the display it was on", () => {
    const saved = { x: 1700, y: 100, width: 1400, height: 900, displayId: 2 };
    assert.deepStrictEqual(
      initialWindowBounds({ saved, displays: [laptop, monitor], primary: laptop, minimum }),
      { x: 1700, y: 100, width: 1400, height: 900 },
    );
  });

  it("falls back to the primary display, held inside it, when that display is gone", () => {
    const saved = { x: 2000, y: 200, width: 2000, height: 1200, displayId: 2 };
    assert.deepStrictEqual(
      initialWindowBounds({ saved, displays: [laptop], primary: laptop, minimum }),
      laptop.workArea,
    );
    const small = { x: 3000, y: 900, width: 1200, height: 700, displayId: 9 };
    assert.deepStrictEqual(
      initialWindowBounds({ saved: small, displays: [laptop], primary: laptop, minimum }),
      { x: 312, y: 212, width: 1200, height: 700 },
    );
  });

  it("holds a window that hangs off its display back inside it", () => {
    const saved = { x: -400, y: -50, width: 1300, height: 800, displayId: 1 };
    assert.deepStrictEqual(
      initialWindowBounds({ saved, displays: [laptop, monitor], primary: laptop, minimum }),
      { x: 0, y: 25, width: 1300, height: 800 },
    );
  });
});

describe("clampToWorkArea", () => {
  it("never makes the window smaller than its minimum, unless the work area is", () => {
    const area = { x: 0, y: 0, width: 1400, height: 900 };
    assert.deepStrictEqual(
      clampToWorkArea({ x: 10, y: 10, width: 500, height: 300 }, area, minimum),
      {
        x: 10,
        y: 10,
        width: 1084,
        height: 600,
      },
    );
    const tiny = { x: 0, y: 0, width: 1000, height: 500 };
    assert.deepStrictEqual(
      clampToWorkArea({ x: 50, y: 50, width: 1200, height: 800 }, tiny, minimum),
      { x: 0, y: 0, width: 1000, height: 500 },
    );
  });
});

describe("the sidebar's width", () => {
  it("is held within 240 to 360, 300 when unreadable", () => {
    assert.strictEqual(clampSidebarWidth(100), 240);
    assert.strictEqual(clampSidebarWidth(500), 360);
    assert.strictEqual(clampSidebarWidth(287.6), 288);
    assert.strictEqual(clampSidebarWidth(Number.NaN), sidebarDefaultWidth);
  });

  it("travels to the page as an argument, read strictly", () => {
    assert.strictEqual(sidebarWidthArgument(320), "--zeke-sidebar-width=320");
    assert.strictEqual(sidebarWidthFromArguments(["electron", sidebarWidthArgument(320)]), 320);
    assert.strictEqual(sidebarWidthFromArguments(["--zeke-sidebar-width=9000"]), 360);
    assert.strictEqual(sidebarWidthFromArguments(["--zeke-sidebar-width=-5"]), 300);
    assert.strictEqual(sidebarWidthFromArguments(["--zeke-sidebar-width=abc"]), 300);
    assert.strictEqual(sidebarWidthFromArguments([]), 300);
  });
});

/** An in-memory `window.json`. */
const makeWorld = (contents?: string) => {
  const file = { contents, failRead: false, failWrite: false, writes: 0 };
  const layer = WindowLayout.layer.pipe(
    Layer.provide(
      Layer.succeed(
        WindowLayoutFile,
        WindowLayoutFile.of({
          read: Effect.suspend(() =>
            file.failRead
              ? Effect.fail(new SelectionFileFailed({ operation: "read" }))
              : Effect.succeed(file.contents),
          ),
          write: (text) =>
            Effect.suspend(() => {
              if (file.failWrite) {
                return Effect.fail(new SelectionFileFailed({ operation: "write" }));
              }
              file.contents = text;
              file.writes += 1;
              return Effect.void;
            }),
        }),
      ),
    ),
  );
  return { file, layer };
};

describe("WindowLayout", () => {
  it("reads each part alone, anything unreadable as the default", () => {
    assert.deepStrictEqual(layoutFromFile(undefined), { bounds: undefined, sidebarWidth: 300 });
    assert.deepStrictEqual(layoutFromFile("{not json"), { bounds: undefined, sidebarWidth: 300 });
    assert.deepStrictEqual(layoutFromFile(JSON.stringify({ version: 2, sidebarWidth: 320 })), {
      bounds: undefined,
      sidebarWidth: 300,
    });
    assert.deepStrictEqual(
      layoutFromFile(
        JSON.stringify({
          version: 1,
          bounds: { x: 1, y: 2, width: 0, height: 5 },
          sidebarWidth: 999,
        }),
      ),
      { bounds: undefined, sidebarWidth: 360 },
    );
    assert.deepStrictEqual(
      layoutFromFile(
        JSON.stringify({
          version: 1,
          bounds: { x: -20, y: 30, width: 1300, height: 800, displayId: 7 },
          sidebarWidth: "wide",
        }),
      ),
      { bounds: { x: -20, y: 30, width: 1300, height: 800, displayId: 7 }, sidebarWidth: 300 },
    );
  });

  it.effect("remembers the bounds and the sidebar's width, writing only a change", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const layout = yield* Effect.gen(function* () {
        const windowLayout = yield* WindowLayout;
        const bounds = { x: 10, y: 40, width: 1300, height: 820, displayId: 1 };
        yield* windowLayout.rememberBounds(bounds);
        yield* windowLayout.rememberBounds({ ...bounds });
        yield* windowLayout.setSidebarWidth(500);
        yield* windowLayout.setSidebarWidth(360);
        return yield* windowLayout.layout;
      }).pipe(Effect.provide(world.layer));
      assert.deepStrictEqual(layout, {
        bounds: { x: 10, y: 40, width: 1300, height: 820, displayId: 1 },
        sidebarWidth: 360,
      });
      assert.strictEqual(world.file.writes, 2);
      // The next run reads it back.
      assert.deepStrictEqual(layoutFromFile(world.file.contents), layout);
    }),
  );

  it.effect("keeps a change for the run when the file cannot be read or written", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      world.file.failRead = true;
      world.file.failWrite = true;
      const layout = yield* Effect.gen(function* () {
        const windowLayout = yield* WindowLayout;
        yield* windowLayout.setSidebarWidth(260);
        return yield* windowLayout.layout;
      }).pipe(Effect.provide(world.layer));
      assert.strictEqual(layout.sidebarWidth, 260);
      assert.strictEqual(world.file.contents, undefined);
    }),
  );

  it.effect("takes a sidebar width from the window only when it decodes, never logging it", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const logs: Array<string> = [];
      const collectLogs = Logger.make((options) => {
        logs.push(JSON.stringify(Logger.formatStructured.log(options)));
      });
      const width = yield* Effect.gen(function* () {
        const handlers = yield* makeWindowLayoutIpcHandlers;
        yield* handlers[IpcChannel.setSidebarWidth]({ width: 333 });
        for (const input of [undefined, { width: "secret" }, { width: Number.NaN }, 280]) {
          yield* handlers[IpcChannel.setSidebarWidth](input);
        }
        return (yield* (yield* WindowLayout).layout).sidebarWidth;
      }).pipe(Effect.provide([world.layer, Logger.layer([collectLogs])]));
      assert.strictEqual(width, 333);
      assert.strictEqual(logs.length, 4);
      assert.isFalse(logs.some((line) => line.includes("secret")));
    }),
  );
});
