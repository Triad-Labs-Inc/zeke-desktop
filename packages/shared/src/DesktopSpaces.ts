import { Schema } from "effect";
import { DocsStatus } from "./DesktopDocs.ts";
import { LiveSpaceDocCount } from "./Live.ts";
import { SpaceDetails, SpaceSummary } from "./Spaces.ts";

/**
 * A Space's home as the desktop window shows it (`Spaces` in the main
 * process keeps it, and keeps it live): its details and members, first
 * from this computer's cache, then from the server. Its documents are the
 * docs list's (`DocsView`) with its `spaceId`, so every place that lists
 * them agrees.
 */
export const SpaceHomeView = Schema.Struct({
  spaceId: Schema.String,
  /** `null` until the cache or the server answered. */
  details: Schema.NullOr(SpaceDetails),
  status: DocsStatus,
  fromCache: Schema.Boolean,
  reloading: Schema.Boolean,
  /** Why the last load failed, as a plain sentence, or `null`. */
  error: Schema.NullOr(Schema.String),
  /** The person is not in this Space (any more), or it is gone. */
  gone: Schema.Boolean,
});

export type SpaceHomeView = typeof SpaceHomeView.Type;

/**
 * The selected workspace's Spaces, and the homes of the Spaces opened this
 * run, as the desktop window shows them.
 */
export const SpacesWorkspaceView = Schema.Struct({
  accountId: Schema.String,
  workspaceId: Schema.String,
  /** The Spaces the person is in, by name. */
  spaces: Schema.Array(SpaceSummary),
  status: DocsStatus,
  fromCache: Schema.Boolean,
  reloading: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  homes: Schema.Array(SpaceHomeView),
  /**
   * How many people have each of these Spaces' documents open now ("here
   * now"): live, never cached, and only counts above `0`.
   */
  hereNow: Schema.Array(LiveSpaceDocCount),
});

export type SpacesWorkspaceView = typeof SpacesWorkspaceView.Type;

/** What the window gets of Spaces: the selected workspace's, or `null` with none. */
export const SpacesView = Schema.TaggedStruct("SpacesView", {
  workspace: Schema.NullOr(SpacesWorkspaceView),
});

export type SpacesView = typeof SpacesView.Type;
export type SpacesViewEncoded = typeof SpacesView.Encoded;
