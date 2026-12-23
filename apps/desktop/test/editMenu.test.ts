import type { IpcMain, IpcMainEvent } from "electron";
import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import type { EditCommand } from "../src/editMenuIpc.ts";
import { IpcChannel } from "../src/ipc.ts";
import { followTakenEditCommands } from "../src/main/editMenu.ts";

/** Which Edit commands the window answers itself, as main hears it (`editMenu.ts`). */

const follow = () => {
  const ipc = new EventEmitter();
  const changes: Array<ReadonlyArray<EditCommand>> = [];
  const app = new EventEmitter();
  followTakenEditCommands(
    // eslint-disable-next-line typescript/no-unsafe-type-assertion -- only `on` is used
    ipc as unknown as Pick<IpcMain, "on">,
    (event: IpcMainEvent) => (event.sender as EventEmitter) === app,
    (taken) => changes.push(taken),
  );
  return {
    app,
    changes,
    take: (input: unknown, sender = app) =>
      ipc.emit(IpcChannel.takeEditCommands, { sender }, input),
  };
};

describe("The Edit commands the window takes", () => {
  it("are told as they change, and only then", () => {
    const { changes, take } = follow();
    take([]);
    expect(changes).toEqual([]);
    take(["undo", "redo", "delete", "selectAll"]);
    take(["undo", "redo", "delete", "selectAll"]);
    take(["undo", "redo"]);
    take([]);
    expect(changes).toEqual([["undo", "redo", "delete", "selectAll"], ["undo", "redo"], []]);
  });

  it("are heard from the app's own page alone", () => {
    const { changes, take } = follow();
    const other = new EventEmitter();
    take(["undo"], other);
    expect(changes).toEqual([]);
    expect(other.listenerCount("destroyed")).toBe(0);
  });

  it.each([
    ["nothing", undefined],
    ["a name alone", "undo"],
    ["an unknown command", ["undo", "paste"]],
    ["too many", ["undo", "undo", "undo", "undo", "undo"]],
  ])("stay as they are for %s", (_, input) => {
    const { changes, take } = follow();
    take(["undo"]);
    take(input);
    expect(changes).toEqual([["undo"]]);
  });

  it.each(["destroyed", "render-process-gone"])("are none once the page is %s", (event) => {
    const { app, changes, take } = follow();
    take(["undo"]);
    take(["undo", "redo"]);
    app.emit(event);
    expect(changes).toEqual([["undo"], ["undo", "redo"], []]);
    expect(app.listenerCount("render-process-gone")).toBe(1);
  });
});
