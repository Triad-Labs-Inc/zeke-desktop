import { ReleaseNotesView, type ReleaseNotesViewEncoded } from "@zeke/shared";
import { Effect, Schema } from "effect";
import { IpcChannel, type ReleaseNotesChannel } from "../../ipc.ts";
import { ReleaseNotes } from "./ReleaseNotes.ts";

/**
 * The main process's answers to the window's requests about the release
 * notes, without Electron, like `updatesIpc.ts`. The window can read the
 * view, ask for the published notes again and dismiss "Updated to". No
 * call takes an argument: whatever the window passes is ignored. Every
 * answer is the encoded `ReleaseNotesView`.
 */

/** The view as it crosses IPC, for answers and for pushes. */
export const encodeReleaseNotesView = Schema.encodeSync(ReleaseNotesView);

export type ReleaseNotesIpcHandlers = Record<
  ReleaseNotesChannel,
  (input: unknown) => Effect.Effect<ReleaseNotesViewEncoded>
>;

export const makeReleaseNotesIpcHandlers = Effect.gen(function* () {
  const releaseNotes = yield* ReleaseNotes;

  const answer = (action: Effect.Effect<void>) =>
    action.pipe(Effect.andThen(releaseNotes.view), Effect.map(encodeReleaseNotesView));

  const handlers: ReleaseNotesIpcHandlers = {
    [IpcChannel.getReleaseNotes]: () => answer(Effect.void),
    [IpcChannel.refreshReleaseNotes]: () => answer(releaseNotes.refresh),
    [IpcChannel.dismissUpdatedNotice]: () => answer(releaseNotes.dismissUpdatedNotice),
  };
  return handlers;
});
