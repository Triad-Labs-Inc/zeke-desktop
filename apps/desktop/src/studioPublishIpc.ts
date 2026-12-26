import type { StudioScope } from "@zeke/shared";

/**
 * Effect-free IPC contracts for publishing a copy of a Studio document into
 * a Space. Nothing here names a kind beyond `StudioPublishKind`: the dialog,
 * its progress and retries, and the main process's publish are the same for
 * every kind (`studioPublishKinds.ts` holds what differs).
 *
 * The window makes the request id (a UUID) once per publish the person
 * starts and sends it again unchanged on Try again, so a retry answers the
 * same document instead of making a second one. When an earlier publish of
 * the same file into the same Space ended without a sure answer, the main
 * process sends that one's request id instead, until the server answers
 * for sure. The session token never leaves the main process.
 */

export const StudioPublishIpcChannel = {
  publishStudioDocument: "studio:publish-document",
  cancelStudioPublish: "studio:cancel-publish",
  listStudioPublishedCopies: "studio:list-published-copies",
} as const;

export const studioPublishChannels = [
  StudioPublishIpcChannel.publishStudioDocument,
  StudioPublishIpcChannel.cancelStudioPublish,
  StudioPublishIpcChannel.listStudioPublishedCopies,
] as const;

export type StudioPublishChannel = (typeof studioPublishChannels)[number];

/**
 * Where and when a Studio file was published, kept on this computer only
 * (Studio's own SQLite), never sent to the Space. The Space's copy is
 * independent: nothing syncs between them afterwards.
 */
export interface StudioPublishedCopy {
  readonly requestId: string;
  readonly spaceId: string;
  readonly spaceName: string;
  readonly docId: string;
  readonly title: string;
  /** ISO 8601, UTC. */
  readonly publishedAt: string;
}

export interface StudioPublishRequest {
  /** Made by the window once per publish, sent again on Try again (and to Cancel). */
  readonly requestId: string;
  readonly fileId: string;
  readonly spaceId: string;
  readonly title: string;
  readonly expectedScope?: StudioScope;
  /** Of a Markdown file or a doc as the person was shown it: any other content is refused as `changed`. */
  readonly contentSha256?: string;
}

/**
 * Why a publish did not finish. `not-publishable`, `changed` and
 * `studio-unavailable` are found before anything is sent, and `too-large`
 * either before or by the server; the rest come from the server or the
 * network. Only `unreachable` and `failed` are worth trying again as they
 * are; the others need a change first (`canTryAgain` in
 * `renderer/lib/studioPublish.ts`).
 */
export type StudioPublishFailureReason =
  | "too-large"
  | "not-publishable"
  | "changed"
  | "studio-unavailable"
  | "not-signed-in"
  | "space-gone"
  | "copy-deleted"
  | "not-allowed"
  | "refused"
  | "unreachable"
  | "failed";

export type StudioPublishAnswer =
  | { readonly status: "published"; readonly copy: StudioPublishedCopy }
  | { readonly status: "cancelled" }
  | {
      readonly status: "failed";
      readonly reason: StudioPublishFailureReason;
      readonly message: string;
    };

export interface StudioCancelPublishRequest {
  readonly requestId: string;
}

export interface StudioListPublishedCopiesRequest {
  readonly fileId: string;
  readonly expectedScope?: StudioScope;
}

export interface StudioPublishZekeApi {
  readonly publishStudioDocument: (request: StudioPublishRequest) => Promise<StudioPublishAnswer>;
  /** Stops the publish with this request id, if one is running; whether one was. */
  readonly cancelStudioPublish: (request: StudioCancelPublishRequest) => Promise<boolean>;
  /** The file's published copies, newest first; empty when it has none or Studio is not open. */
  readonly listStudioPublishedCopies: (
    request: StudioListPublishedCopiesRequest,
  ) => Promise<ReadonlyArray<StudioPublishedCopy>>;
}
