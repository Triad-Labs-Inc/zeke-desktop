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

const withSwitch = (input: unknown, set: (on: boolean) => Effect.Effect<void>) => {
  const request = decodeSetEnabled(input);
  return Option.isSome(request)
    ? set(request.value.on)
    : Effect.logWarning(
        "The window sent a diagnostics setting that is not valid; nothing was done.",
      );
};

export const makeTelemetryIpcHandlers = Effect.gen(function* () {
  const telemetry = yield* Telemetry;

  const answer = (action: Effect.Effect<void>) =>
    action.pipe(Effect.andThen(telemetry.view), Effect.map(encodeTelemetryView));

  const handlers: TelemetryIpcHandlers = {
    [IpcChannel.getTelemetry]: () => answer(Effect.void),
    [IpcChannel.setTelemetryEnabled]: (input) =>
      answer(withSwitch(input, (on) => telemetry.setEnabled(on))),
    [IpcChannel.setSessionReplayEnabled]: (input) =>
      answer(withSwitch(input, (on) => telemetry.setSessionReplayEnabled(on))),
    [IpcChannel.retryTelemetrySave]: () => answer(telemetry.retrySave),
  };
  return handlers;
});
