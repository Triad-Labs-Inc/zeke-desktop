import type {
  ChannelList,
  DocDetails,
  DocList,
  MemberList,
  Message,
  SearchResults,
  SpaceList,
  StudioScope,
  WorkspaceSearchOptions,
} from "@zeke/shared";
import { Context, type Effect, Schema } from "effect";

/**
 * What Studio reads of the workspace its chats are in, for the agents there:
 * always from the server, as the account and workspace of the chat's own scope.
 *
 * Never from the window's caches. They can hold what the person has since lost
 * access to, and a tool must answer with what they can see now. It only fetches:
 * which of it an agent may see is `studioWorkspaceReading.ts`'s to decide.
 *
 * It can only read, and this file holds no way to the server (that is
 * `studioWorkspaceLayer.ts`), so no agent's code can reach a call that changes something.
 */

/**
 * Why there is no answer. `not_found` never says whether it is gone, someone else's, or never
 * was; `invalid` is a request the server will not take however often it is sent.
 */
export class WorkspaceReadFailed extends Schema.TaggedError<
  WorkspaceReadFailed,
  { readonly brand: unique symbol }
>()("WorkspaceReadFailed", {
  reason: Schema.Literals(["not_found", "invalid", "signed_out", "unreachable"]),
}) {}

type Read<A> = Effect.Effect<A, WorkspaceReadFailed>;

/** Pages go by a message's position; `hasMore` says whether there is more the way it was read. */
type MessagePageOptions =
  | { readonly beforePosition?: number; readonly limit?: number }
  | { readonly afterPosition: number; readonly limit?: number };
interface MessagesByPosition {
  readonly messages: ReadonlyArray<Message & { readonly position: number }>;
  readonly hasMore: boolean;
}
interface RepliesByPosition {
  readonly parent: Message;
  readonly replies: ReadonlyArray<Message & { readonly position: number }>;
  readonly hasMore: boolean;
}

export interface StudioWorkspaceService {
  /** Where the server is, which the links people copy start with. */
  readonly origin: string | undefined;
  readonly channels: (scope: StudioScope) => Read<ChannelList>;
  readonly messages: (
    scope: StudioScope,
    channelId: string,
    options: MessagePageOptions,
  ) => Read<MessagesByPosition>;
  readonly replies: (
    scope: StudioScope,
    channelId: string,
    messageId: string,
    options: { readonly before?: number; readonly limit?: number },
  ) => Read<RepliesByPosition>;
  readonly search: (scope: StudioScope, options: WorkspaceSearchOptions) => Read<SearchResults>;
  readonly members: (scope: StudioScope) => Read<MemberList>;
  readonly spaces: (scope: StudioScope) => Read<SpaceList>;
  readonly docs: (scope: StudioScope) => Read<DocList>;
  readonly doc: (scope: StudioScope, docId: string) => Read<DocDetails>;
  /** The doc's whole state in its room, as one Yjs update. */
  readonly docState: (scope: StudioScope, docId: string) => Read<Uint8Array>;
}

export class StudioWorkspace extends Context.Service<StudioWorkspace, StudioWorkspaceService>()(
  "@zeke/desktop/StudioWorkspace",
) {}
