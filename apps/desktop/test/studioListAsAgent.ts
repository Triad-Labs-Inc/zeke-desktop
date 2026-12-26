import { Effect, Schema } from "effect";
import type { StudioStoreService } from "../src/main/studio/store/StudioStore.ts";
import { makeStudioThreadReading } from "../src/main/studio/studioThreadReading.ts";
import { scopeA } from "./studioServiceTestHelpers.ts";

const readListed = Schema.decodeUnknownSync(
  Schema.Struct({
    threads: Schema.Array(Schema.Struct({ id: Schema.String, status: Schema.String })),
  }),
);

/** What `zeke_list_threads` tells the agent in `chatId` of the threads directly under its own. */
export const listAsAgent = (store: StudioStoreService, chatId: string) =>
  makeStudioThreadReading({ store })
    .listThreads({ scope: scopeA, chatId }, { parent: chatId })
    .pipe(Effect.map((answer) => readListed(answer.ok ? answer.data : answer).threads));
