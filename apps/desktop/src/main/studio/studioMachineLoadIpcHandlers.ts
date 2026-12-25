import { Effect, Option, Schema } from "effect";
import {
  type StudioMachineLoadChannel,
  StudioMachineLoadIpcChannel,
} from "../../studioMachineLoadIpc.ts";
import { ExpectedScope } from "./studioCallParts.ts";
import { StudioMachineLoad } from "./StudioMachineLoad.ts";

/** The window's calls about this Mac's memory and disk, checked with Schemas. */

const decodeDismiss = Schema.decodeUnknownOption(Schema.Struct({ appearance: Schema.Int }));
const decodeUse = Schema.decodeUnknownOption(
  Schema.Struct({ resource: Schema.Literals(["memory", "disk"]), expectedScope: ExpectedScope }),
);

export type StudioMachineLoadIpcHandlers = Record<
  StudioMachineLoadChannel,
  (input: unknown) => Effect.Effect<unknown>
>;

export const makeStudioMachineLoadIpcHandlers = Effect.gen(function* () {
  const load = yield* StudioMachineLoad;
  const handlers: StudioMachineLoadIpcHandlers = {
    [StudioMachineLoadIpcChannel.getStudioMachineWarning]: () => load.warning,
    [StudioMachineLoadIpcChannel.dismissStudioMachineWarning]: (input) =>
      Option.match(decodeDismiss(input), {
        onNone: () => Effect.void,
        onSome: ({ appearance }) => load.dismiss(appearance),
      }),
    [StudioMachineLoadIpcChannel.getStudioMachineUse]: (input) =>
      Option.match(decodeUse(input), {
        onNone: () => Effect.succeed({ ok: false, error: "invalid_request", message: "" }),
        onSome: load.use,
      }),
  };
  return handlers;
});
