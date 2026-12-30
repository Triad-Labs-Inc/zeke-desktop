import type {
  DocAgentEditAnswer,
  DocAgentRun,
  EditDocWithAgentRequest,
  StudioScope,
} from "@zeke/shared";
import { Context, type Effect, Schema } from "effect";

/**
 * The one way a Studio agent's change reaches a doc in a Space, apart from what reads it
 * (`StudioWorkspace.ts`), which cannot change anything. It only carries: which doc an agent may
 * change, and whether the person is asked first, is `studioSpaceEditing.ts`'s to decide.
 */

/** Why nothing was changed; with `unknown` the server may have done it. */
export class SpaceWriteFailed extends Schema.TaggedError<
  SpaceWriteFailed,
  { readonly brand: unique symbol }
>()("SpaceWriteFailed", {
  reason: Schema.Literals([
    "not_found",
    "view_only",
    "invalid",
    "too_large",
    "signed_out",
    "unknown",
  ]),
}) {}

export class StudioSpaceWriting extends Context.Service<
  StudioSpaceWriting,
  {
    /** Done once for one `callId`, however often it is sent. */
    readonly edit: (
      scope: StudioScope,
      docId: string,
      request: EditDocWithAgentRequest,
    ) => Effect.Effect<DocAgentEditAnswer, SpaceWriteFailed>;
    /** What agents changed in the doc, the person's own with the `runKey` it was sent with. */
    readonly runs: (
      scope: StudioScope,
      docId: string,
    ) => Effect.Effect<ReadonlyArray<DocAgentRun>, SpaceWriteFailed>;
  }
>()("@zeke/desktop/StudioSpaceWriting") {}
