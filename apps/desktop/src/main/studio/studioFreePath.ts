import type { StudioScope } from "@zeke/shared";
import { Effect } from "effect";
import type { StudioStoreService } from "./store/StudioStore.ts";

/** `<stem><extension>`, or `<stem>-copy-<n><extension>` when a live file in the library has it. */
export const pickFreeRelativePath = (
  store: Pick<StudioStoreService, "listActiveRelativePathsEndingWith">,
  scope: StudioScope,
  stem: string,
  extension: string,
) =>
  Effect.gen(function* () {
    // Every candidate ends with the (ASCII) extension, so this reads every
    // live file it could collide with, however large the library.
    const paths = yield* store.listActiveRelativePathsEndingWith(scope, extension);
    const taken = new Set(paths.map((path) => path.toLowerCase()));
    const first = `${stem}${extension}`;
    if (!taken.has(first.toLowerCase())) {
      return first;
    }
    for (let n = 2; n <= 1_000; n += 1) {
      const candidate = `${stem}-copy-${n}${extension}`;
      if (!taken.has(candidate.toLowerCase())) {
        return candidate;
      }
    }
    return `${stem}-${Date.now()}${extension}`;
  });
