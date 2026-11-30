import { InstallationId } from "@zeke/shared";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { writePrivateFile } from "../privateFile.ts";

/**
 * This installation's id (`InstallationId`): a random UUID made once, at
 * the first run that needs it, and kept in `installation.json` at the root
 * of the user-data folder, for every server. It carries nothing about the
 * person or the machine (never derived from hardware). Every upload starts
 * with it, and the removal of unsent uploads names it, so one computer's
 * removal never takes what the same person is uploading on another
 * (`MessageFiles.ts` in `@zeke/shared`). Never logged.
 *
 * A file that cannot be read, or holds no id, is written afresh with a new
 * one; one that cannot be written leaves the new id for this run only, so
 * the uploads it starts are left to the server's sweep after the next
 * start.
 */
export class Installation extends Context.Service<Installation, { readonly id: string }>()(
  "@zeke/desktop/Installation",
) {
  /** The id kept in the file at `filePath`, made and written there first when it holds none. */
  static readonly layerFromFile = (filePath: string) =>
    Layer.effect(
      Installation,
      Effect.promise(() => readOrMakeInstallationId(filePath)).pipe(
        Effect.map((id) => Installation.of({ id })),
      ),
    );
}

const InstallationFile = Schema.Struct({
  version: Schema.Literal(1),
  installationId: InstallationId,
});

const decodeFile = Schema.decodeUnknownOption(Schema.fromJsonString(InstallationFile));

/** The id in the file at `filePath`, or a new one, written there first. Never fails. */
export const readOrMakeInstallationId = async (filePath: string): Promise<string> => {
  const kept = await readFile(filePath, "utf8").then(decodeFile, () => Option.none());
  if (Option.isSome(kept)) {
    return kept.value.installationId;
  }
  const installationId = randomUUID();
  await writePrivateFile(filePath, JSON.stringify({ version: 1, installationId })).catch(() => {});
  return installationId;
};
