import type { DraftPlaceFields } from "@zeke/shared/draftKeys";

/**
 * The IPC of drafts, what a person typed in a message box and has not sent,
 * apart from `ipc.ts` as saved messages' is. The window keeps its own copy
 * (`lib/windowDrafts.ts`), so typing never waits for the main process; it
 * tells it of each box a moment after the typing pauses, and hears of every
 * change of a draft, its own too.
 */
export const DraftsIpcChannel = {
  getDrafts: "drafts:get",
  keepDraft: "drafts:keep",
  deleteDraft: "drafts:delete",
  openDraft: "drafts:open",
  /** Main to window: drafts changed. */
  draftsChanged: "drafts:changed",
} as const;

/** The channels the window invokes for drafts, like `savedItemsChannels`. */
export const draftsChannels = [
  DraftsIpcChannel.getDrafts,
  DraftsIpcChannel.keepDraft,
  DraftsIpcChannel.deleteDraft,
  DraftsIpcChannel.openDraft,
] as const;

export type DraftsChannel = (typeof draftsChannels)[number];

/**
 * How long after the last key a box counts as being typed in: nothing from
 * elsewhere changes it until then, and a draft that turns out to be over
 * goes on as a new one.
 */
export const beingWrittenMillis = 30_000;

/** The longest text kept; the window keeps a longer one only as long as it is open. */
export const longestKeptDraft = 200_000;

/** Someone picked from the mention picker in a draft; `slack` for someone only in Slack. */
export interface DraftPick {
  readonly userId: string;
  readonly name: string;
  readonly slack?: true;
}

/** A draft by its box and its id: the box may hold another by the time a call arrives. */
export interface KeptDraftName {
  readonly box: DraftPlaceFields;
  readonly draftId: string;
}

/** What a box holds. */
export interface KeptDraft extends KeptDraftName {
  readonly text: string;
  readonly picked: ReadonlyArray<DraftPick>;
  /** When its words last changed, in ISO 8601. */
  readonly changedAt: string;
}

/**
 * What a window tells of one of its boxes; an empty text for an emptied one.
 * The window gives a draft its id as words enter an empty box, and names it
 * in every call after, the send too, so that nothing looks a draft up by its
 * box, which may hold another by then.
 */
export interface KeepDraftRequest extends Omit<KeptDraft, "changedAt"> {
  /** The person left the box, so the server hears of it now, not after a pause. */
  readonly isLeft: boolean;
}

/** Whether what was kept is on this computer's disk, and so outlives the app. */
export interface KeepDraftAnswer {
  readonly onDisk: boolean;
  /** The draft's id now: a new one if its own was over; `null` when it is not kept. */
  readonly draftId: string | null;
}

export interface DraftsChange {
  /** Each box that changed, with what it holds now, `null` for nothing. */
  readonly boxes: ReadonlyArray<{
    readonly box: DraftPlaceFields;
    readonly draft: KeptDraft | null;
  }>;
}

export interface DraftsZekeApi {
  /** Every draft of every account signed in on this computer. */
  getDrafts(): Promise<ReadonlyArray<KeptDraft>>;
  keepDraft(request: KeepDraftRequest): Promise<KeepDraftAnswer>;
  /** Deletes a draft, here and on every device; one that took its place since stays. */
  deleteDraft(draft: KeptDraftName): Promise<void>;
  /** Shows a draft's channel and, for a thread's, its thread. */
  openDraft(box: DraftPlaceFields): Promise<void>;
  /** Calls `listener` with every change; returns a function that stops it. */
  onDraftsChanged(listener: (change: DraftsChange) => void): () => void;
}
