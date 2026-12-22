import type { IpcMain, IpcMainEvent, WebContents } from "electron";
import { Option, Schema } from "effect";
import { type EditCommand, editCommands } from "../editMenuIpc.ts";
import { IpcChannel } from "../ipc.ts";

const decodeCommands = Schema.decodeUnknownOption(
  Schema.Array(Schema.Literals(editCommands)).check(Schema.isMaxLength(editCommands.length)),
);

/**
 * Follows which Edit commands the app's window answers itself
 * (`editMenuIpc.ts`): calls `onChange` with them each time they change, and
 * with none once the page that took them is gone. `ipc` is Electron's
 * `ipcMain`.
 */
export const followTakenEditCommands = (
  ipc: Pick<IpcMain, "on">,
  isFromApp: (event: IpcMainEvent) => boolean,
  onChange: (taken: ReadonlyArray<EditCommand>) => void,
) => {
  let taken = "";
  const set = (next: ReadonlyArray<EditCommand>) => {
    if (next.join() === taken) return;
    taken = next.join();
    onChange(next);
  };
  const followed = new WeakSet<WebContents>();
  ipc.on(IpcChannel.takeEditCommands, (event, input: unknown) => {
    const commands = decodeCommands(input);
    if (!isFromApp(event) || Option.isNone(commands)) return;
    if (!followed.has(event.sender)) {
      followed.add(event.sender);
      event.sender.once("destroyed", () => set([]));
      event.sender.on("render-process-gone", () => set([]));
    }
    set(commands.value);
  });
};
