import { Effect, Option, Schema } from "effect";
import { IpcChannel, type WindowLayoutChannel } from "../../ipc.ts";
import { WindowLayout } from "./WindowLayout.ts";

/**
 * The main process's answers to the window's requests about its layout,
 * without Electron. The only one is the sidebar's new width, decoded
 * first; anything else changes nothing, and is never logged.
 */

const decodeSetSidebarWidth = Schema.decodeUnknownOption(Schema.Struct({ width: Schema.Finite }));

export type WindowLayoutIpcHandlers = Record<
  WindowLayoutChannel,
  (input: unknown) => Effect.Effect<void>
>;

export const makeWindowLayoutIpcHandlers = Effect.gen(function* () {
  const windowLayout = yield* WindowLayout;

  const setSidebarWidth = (input: unknown) => {
    const request = decodeSetSidebarWidth(input);
    return Option.isSome(request)
      ? windowLayout.setSidebarWidth(request.value.width)
      : Effect.logWarning("The window sent a sidebar width that is not valid; nothing was done.");
  };

  const handlers: WindowLayoutIpcHandlers = {
    [IpcChannel.setSidebarWidth]: setSidebarWidth,
  };
  return handlers;
});
