import { Context, Effect, Layer, Option, Ref, Schema, Semaphore } from "effect";
import { clampSidebarWidth, sidebarDefaultWidth } from "../../sidebarWidth.ts";
import type { SelectionFile } from "../workspaces/SelectionFile.ts";
import type { SavedBounds } from "./windowBounds.ts";

/**
 * The window's layout on this computer: the window's last size, place and
 * display (`windowBounds.ts` says how they are used), and the sidebar's
 * width (`src/sidebarWidth.ts`). They belong to the computer, not to an
 * account, so they live in `window.json` at the root of the user-data
 * folder, beside `appearance.json`, and hold nothing of an account's.
 *
 * A missing, unreadable or unknown file means the defaults: the window
 * fills the screen and the sidebar is 300 wide. The next change writes the
 * file whole. Without Electron, so tests provide their own file.
 */

/** The file that remembers the layout; tests use an in-memory one. */
export class WindowLayoutFile extends Context.Service<WindowLayoutFile, SelectionFile["Service"]>()(
  "@zeke/desktop/WindowLayoutFile",
) {}

const SavedBoundsEntry = Schema.Struct({
  x: Schema.Int,
  y: Schema.Int,
  width: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  height: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  displayId: Schema.Finite,
});

/**
 * The file as written: version 1. Each part is read alone, so a bad one
 * costs only itself: bounds that do not decode mean "fill the screen",
 * and a sidebar width that does not, the default.
 */
const WindowLayoutFileContents = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    bounds: Schema.optionalKey(Schema.Unknown),
    sidebarWidth: Schema.optionalKey(Schema.Unknown),
  }),
);

const decodeContents = Schema.decodeUnknownOption(WindowLayoutFileContents);
const decodeBounds = Schema.decodeUnknownOption(SavedBoundsEntry);
const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

/** What is remembered. */
export interface Layout {
  readonly bounds: SavedBounds | undefined;
  readonly sidebarWidth: number;
}

const defaultLayout: Layout = { bounds: undefined, sidebarWidth: sidebarDefaultWidth };

/** The layout in `text`, the file's contents; anything unreadable is the default. */
export const layoutFromFile = (text: string | undefined): Layout => {
  if (text === undefined) {
    return defaultLayout;
  }
  const contents = decodeContents(text);
  if (Option.isNone(contents)) {
    return defaultLayout;
  }
  const bounds = decodeBounds(contents.value.bounds);
  const width = contents.value.sidebarWidth;
  return {
    bounds: Option.getOrUndefined(bounds),
    sidebarWidth: isFiniteNumber(width) ? clampSidebarWidth(width) : sidebarDefaultWidth,
  };
};

export class WindowLayout extends Context.Service<
  WindowLayout,
  {
    /** What is remembered now. */
    readonly layout: Effect.Effect<Layout>;
    /** Remembers the window's normal bounds and their display. */
    rememberBounds(bounds: SavedBounds): Effect.Effect<void>;
    /** Remembers the sidebar's width, held within its limits. */
    setSidebarWidth(width: number): Effect.Effect<void>;
  }
>()("@zeke/desktop/WindowLayout") {
  static readonly layer = Layer.effect(
    WindowLayout,
    Effect.gen(function* () {
      const file = yield* WindowLayoutFile;
      const text = yield* file.read.pipe(
        Effect.catch(() =>
          Effect.logWarning("Reading the window's layout failed.").pipe(Effect.as(undefined)),
        ),
      );
      const current = yield* Ref.make(layoutFromFile(text));
      // One change at a time, so the file always ends with the last one.
      const changeLock = yield* Semaphore.make(1);

      const change = (update: (layout: Layout) => Layout) =>
        Effect.gen(function* () {
          const before = yield* Ref.get(current);
          const next = update(before);
          if (sameLayout(before, next)) {
            return;
          }
          yield* Ref.set(current, next);
          yield* file
            .write(JSON.stringify({ version: 1, ...next }))
            .pipe(Effect.catch(() => Effect.logWarning("Remembering the window's layout failed.")));
        }).pipe(Semaphore.withPermit(changeLock));

      return WindowLayout.of({
        layout: Ref.get(current),
        rememberBounds: (bounds) => change((layout) => ({ ...layout, bounds: { ...bounds } })),
        setSidebarWidth: (width) =>
          change((layout) => ({ ...layout, sidebarWidth: clampSidebarWidth(width) })),
      });
    }),
  );
}

const sameBounds = (left: SavedBounds | undefined, right: SavedBounds | undefined) =>
  left === right ||
  (left !== undefined &&
    right !== undefined &&
    left.x === right.x &&
    left.y === right.y &&
    left.width === right.width &&
    left.height === right.height &&
    left.displayId === right.displayId);

const sameLayout = (left: Layout, right: Layout) =>
  left.sidebarWidth === right.sidebarWidth && sameBounds(left.bounds, right.bounds);
