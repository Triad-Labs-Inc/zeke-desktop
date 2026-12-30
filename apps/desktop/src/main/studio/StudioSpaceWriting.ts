import type {
  BoardAgentEditAnswer,
  DocAgentCallCheck,
  DocAgentEditAnswer,
  DeckAgentEditAnswer,
  EditBoardWithAgentRequest,
  EditDeckWithAgentRequest,
  EditDocWithAgentRequest,
  EditWorkbookWithAgentRequest,
  StudioScope,
  WorkbookAgentEditAnswer,
} from "@zeke/shared";
import { Context, type Effect, Schema } from "effect";

/**
 * The one way a Studio agent's change reaches a doc of any kind in a Space, apart from what reads
 * it (`StudioWorkspace.ts`), which cannot change anything. It only carries: which doc an agent may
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
    "place_changed",
    "invalid",
    "too_large",
    "signed_out",
    "unknown",
  ]),
}) {}

export class StudioSpaceWriting extends Context.Service<
  StudioSpaceWriting,
  {
    /** Done once for one `callId`, however often it is sent, and only in the Space it names. */
    readonly edit: (
      scope: StudioScope,
      docId: string,
      request: EditDocWithAgentRequest,
    ) => Effect.Effect<DocAgentEditAnswer, SpaceWriteFailed>;
    /** The same for a whiteboard. */
    readonly editBoard: (
      scope: StudioScope,
      docId: string,
      request: EditBoardWithAgentRequest,
    ) => Effect.Effect<BoardAgentEditAnswer, SpaceWriteFailed>;
    /** The same for a deck. */
    readonly editDeck: (
      scope: StudioScope,
      docId: string,
      request: EditDeckWithAgentRequest,
    ) => Effect.Effect<DeckAgentEditAnswer, SpaceWriteFailed>;
    /** The same for a workbook. */
    readonly editWorkbook: (
      scope: StudioScope,
      docId: string,
      request: EditWorkbookWithAgentRequest,
    ) => Effect.Effect<WorkbookAgentEditAnswer, SpaceWriteFailed>;
    /** What became of a call whose answer never came. */
    readonly callState: (
      scope: StudioScope,
      docId: string,
      callId: string,
    ) => Effect.Effect<DocAgentCallCheck["state"], SpaceWriteFailed>;
  }
>()("@zeke/desktop/StudioSpaceWriting") {}
