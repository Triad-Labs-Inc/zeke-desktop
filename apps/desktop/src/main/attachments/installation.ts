import { InstallationId } from "@zeke/shared";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { writePrivateFile } from "../privateFile.ts";

/**
 * This installation's id (`InstallationId`): a random UUID made once, at
 * the first run that needs it, and kept in `installation.json` in the
 * server's own storage folder ({@link installationFilePath}), so a
 * development run that switches servers sends each server an id of its
 * own, as it keeps each its own accounts. It carries nothing about the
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

/**
 * Where the id is kept for a server: `installation.json` in its storage
 * folder (`storageFolder`, from `serverAddress.ts`) under the user-data
 * folder `userData`, beside its `accounts.json`. The build's own server's
 * folder is the user-data folder itself.
 */
export const installationFilePath = (userData: string, storageFolder: string) =>
  path.join(userData, storageFolder, "installation.json");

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
