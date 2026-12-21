import { TelemetryView, type TelemetryViewEncoded } from "@zeke/shared";
import { Effect, Option, Schema } from "effect";
import { IpcChannel, type TelemetryChannel } from "../../ipc.ts";
import { Telemetry } from "./Telemetry.ts";

/**
 * The main process's answers to the window's diagnostics calls, without
 * Electron, like `macOptionsIpc.ts`. Every answer is the encoded
 * `TelemetryView`. What the window sends is decoded first; anything but
 * one boolean changes nothing, and is never logged.
 */

/** The view as it crosses IPC, for answers and for pushes. */
export const encodeTelemetryView = Schema.encodeSync(TelemetryView);

const decodeSetEnabled = Schema.decodeUnknownOption(Schema.Struct({ on: Schema.Boolean }));

export type TelemetryIpcHandlers = Record<
  TelemetryChannel,
  (input: unknown) => Effect.Effect<TelemetryViewEncoded>
>;

export const makeTelemetryIpcHandlers = Effect.gen(function* () {
  const telemetry = yield* Telemetry;

  const answer = (action: Effect.Effect<void>) =>
    action.pipe(Effect.andThen(telemetry.view), Effect.map(encodeTelemetryView));

  const setEnabled = (input: unknown) => {
    const request = decodeSetEnabled(input);
    return Option.isSome(request)
      ? telemetry.setEnabled(request.value.on)
      : Effect.logWarning(
          "The window sent a diagnostics setting that is not valid; nothing was done.",
        );
  };

  const handlers: TelemetryIpcHandlers = {
    [IpcChannel.getTelemetry]: () => answer(Effect.void),
    [IpcChannel.setTelemetryEnabled]: (input) => answer(setEnabled(input)),
  };
  return handlers;
});
