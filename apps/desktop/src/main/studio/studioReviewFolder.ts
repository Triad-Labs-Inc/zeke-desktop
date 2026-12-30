import type { StudioChat, StudioScope } from "@zeke/shared";
import { cleanAgentText } from "@zeke/shared/agentText";
import { Effect } from "effect";
import type { StudioStoreService } from "./store/StudioStore.ts";
import { sanitizeInlineLabel } from "./studioHandoffFormat.ts";

/**
 * Where a thread that may only read works: in the folder of the thread it reads
 * (`readsChatId`), looked up again before each run. It never gets a folder or
 * worktree of its own to fall back to, and that thread's folder is never made
 * for it. That it changes nothing there is the runner's to see to (`readOnlyRun.ts`).
 */

export type ReviewFolder =
  | { readonly ok: true; readonly folder: string; readonly note: string }
  | { readonly ok: false; readonly message: string };

const refuse = (message: string): ReviewFolder => ({ ok: false, message });

export const findReviewFolder = (args: {
  readonly store: Pick<StudioStoreService, "getChat">;
  /** The folder a thread works in now, checked to be its own; `null` when it has none. */
  readonly workingFolderOf: (scope: StudioScope, chatId: string) => Effect.Effect<string | null>;
  readonly scope: StudioScope;
  readonly reviewer: Pick<StudioChat, "readsChatId">;
}): Effect.Effect<ReviewFolder> =>
  Effect.gen(function* () {
    const { store, scope, reviewer } = args;
    const readsChatId = reviewer.readsChatId;
    const read =
      readsChatId === null
        ? undefined
        : yield* store.getChat(scope, readsChatId).pipe(Effect.orElseSucceed(() => undefined));
    if (read === undefined || read.deletedAt !== null) {
      return refuse("The thread this one reads was deleted.");
    }
    const folder = yield* args.workingFolderOf(scope, read.chatId);
    return folder === null
      ? refuse("The thread this one reads has no folder to read. It may not have started yet.")
      : {
          ok: true,
          folder,
          note: `You work in the folder of the thread "${sanitizeInlineLabel(cleanAgentText(read.title), 120)}" (${read.chatId}), and may only read. Zeke refuses every change and every command that isn't plainly a read, and asks nobody about them. Another agent may still be changing files here.`,
        };
  });
