import { AccountId, ChannelId, WorkspaceId } from "@zeke/shared";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { nodeTextFile, type SelectionFile } from "../workspaces/SelectionFile.ts";
import type { RememberedChannel } from "./channelLists.ts";

/**
 * The small file that remembers which channel the person chose in each
 * workspace, so the app opens on it next time. It sits next to the
 * workspace selection file and, like it, holds only ids, nothing secret,
 * as plain JSON written whole in one step (`writePrivateFile`).
 *
 * `ChannelSelectionFile` reads and writes the text; tests use an in-memory
 * one.
 */

export class ChannelSelectionFile extends Context.Service<
  ChannelSelectionFile,
  SelectionFile["Service"]
>()("@zeke/desktop/ChannelSelectionFile") {}

/** The file as written: version 1, the most recent choice first. */
const ChannelSelectionContents = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    selected: Schema.Array(
      Schema.Struct({ accountId: AccountId, workspaceId: WorkspaceId, channelId: ChannelId }),
    ),
  }),
);

const decodeContents = Schema.decodeUnknownOption(ChannelSelectionContents);

/**
 * The remembered choices. A missing, unreadable or unknown file means
 * nothing is remembered; it never fails the app.
 */
export const readRememberedChannels = (file: ChannelSelectionFile["Service"]) =>
  Effect.gen(function* () {
    const text = yield* file.read.pipe(
      Effect.catch(() =>
        Effect.logWarning("Reading the remembered channels failed.").pipe(Effect.as(undefined)),
      ),
    );
    if (text === undefined) {
      return [];
    }
    const contents = decodeContents(text);
    if (Option.isNone(contents)) {
      yield* Effect.logWarning("The remembered channels file was unreadable; it is ignored.");
      return [];
    }
    return contents.value.selected;
  });

/** Writes the choices. A failure is logged: the choices still hold for this run. */
export const writeRememberedChannels = (
  file: ChannelSelectionFile["Service"],
  selected: ReadonlyArray<RememberedChannel>,
) =>
  file
    .write(JSON.stringify({ version: 1, selected }))
    .pipe(Effect.catch(() => Effect.logWarning("Remembering the channel failed.")));

/** The channel selection file at `filePath`, in the app's user-data folder. */
export const nodeChannelSelectionFile = (filePath: string) =>
  Layer.succeed(ChannelSelectionFile, ChannelSelectionFile.of(nodeTextFile(filePath)));
