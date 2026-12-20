import type { StudioScope } from "@zeke/shared";
import { Effect } from "effect";
import type { StudioStoreService } from "../src/main/studio/store/StudioStore.ts";
import type { StudioDirectoriesService } from "../src/main/studio/StudioDirectories.ts";
import { makeStudioDocumentOps } from "../src/main/studio/studioDocumentOps.ts";
import { readCheckpointBytes } from "../src/main/studio/studioLibraryCheckpoints.ts";
import { makeStudioProjection } from "../src/main/studio/studioProjection.ts";
import { makeStudioSlidesHandler } from "../src/main/studio/studioSlidesHandler.ts";
import type { StudioPatch } from "../src/studioIpc.ts";

/** A library file's checkpoints as text, newest first: where earlier states are kept now. */
export const checkpointTexts = (store: StudioStoreService, scope: StudioScope, fileId: string) =>
  Effect.gen(function* () {
    const points = yield* store.listLibraryCheckpoints(scope, fileId, 100);
    const texts: Array<string> = [];
    for (const point of points) {
      const read = yield* readCheckpointBytes(store, scope, fileId, point.checkpointId);
      if (read.ok) {
        texts.push(read.bytes.toString("utf8"));
      }
    }
    return texts;
  });

/**
 * Studio's document operations over a harness's store and folders, with the
 * slides validator registered, for the agent's `document_history_*` calls.
 */
export const makeTestDocumentOps = (
  store: StudioStoreService,
  directories: StudioDirectoriesService,
  options?: {
    /** The scope whose patches reach `onPatches`. */
    readonly scope?: StudioScope;
    readonly onPatches?: (patches: ReadonlyArray<StudioPatch>) => void;
  },
) => {
  const ops = makeStudioDocumentOps({
    store,
    directories,
    projection: makeStudioProjection({
      store,
      listener: {
        changed: (event) =>
          Effect.sync(() => {
            options?.onPatches?.(event.patches);
          }),
        invalidated: () => Effect.void,
      },
      getCurrentScope: () => options?.scope ?? null,
      getVisibleChatId: () => null,
      isScopeOpen: () => true,
    }),
  });
  ops.registry.register(makeStudioSlidesHandler());
  return ops;
};
