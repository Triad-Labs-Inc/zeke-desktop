import {
  type StudioDocumentOpResponse,
  type StudioScope,
  studioDocumentWriteTools,
} from "@zeke/shared";
import { Effect } from "effect";
import type { StudioStoreService } from "./store/StudioStore.ts";

const isWrite = (request: unknown): boolean =>
  typeof request === "object" &&
  request !== null &&
  "operation" in request &&
  typeof request.operation === "string" &&
  Object.hasOwn(studioDocumentWriteTools, request.operation);

/**
 * A thread that may only read saves no Studio document either. Its harness isn't
 * offered those tools, but Studio lets a call to them through unasked, so main has
 * the say. A thread it can't look up counts as one that may not.
 */
export const refuseWritesOfReaders = (
  store: Pick<StudioStoreService, "getChat">,
  call: { readonly scope: StudioScope; readonly chatId: string; readonly request: unknown },
  run: Effect.Effect<StudioDocumentOpResponse>,
): Effect.Effect<StudioDocumentOpResponse> =>
  !isWrite(call.request)
    ? run
    : store.getChat(call.scope, call.chatId).pipe(
        Effect.map((chat) => chat?.access === "write"),
        Effect.orElseSucceed(() => false),
        Effect.flatMap((mayWrite): Effect.Effect<StudioDocumentOpResponse> =>
          mayWrite
            ? run
            : Effect.succeed({
                ok: false as const,
                error: "invalid_payload" as const,
                message: "This thread may only read, so it can't change or save documents.",
              }),
        ),
      );
