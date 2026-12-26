import { type DraftPlaceFields, draftKeyOf } from "@zeke/shared/draftKeys";
import type {
  DraftsChange,
  DraftsZekeApi,
  KeepDraftAnswer,
  KeepDraftRequest,
  KeptDraft,
  SeenDraft,
} from "../src/draftsIpc.ts";

/**
 * Drafts' part of the fake `window.zeke` (`stubZeke`): it keeps what the
 * window tells it and says so to it, as the main process does. `keptCalls`
 * are the calls that told something, `pushDrafts` acts as a change from
 * another device.
 */

export interface FakeDraftsOptions {
  /** What is on this computer's disk as the window opens. */
  readonly drafts?: ReadonlyArray<KeptDraft>;
  /** What a call that keeps a draft answers; on the disk by default. */
  readonly answerKeep?: (request: KeepDraftRequest) => Promise<KeepDraftAnswer | null>;
}

export function fakeDraftsApi(options: FakeDraftsOptions) {
  const kept = new Map((options.drafts ?? []).map((draft) => [draftKeyOf(draft.box), draft]));
  const listeners = new Set<(change: DraftsChange) => void>();
  const keptCalls: Array<KeepDraftRequest> = [];
  const deletedDrafts: Array<SeenDraft> = [];
  const openedDrafts: Array<DraftPlaceFields> = [];
  const pushDrafts = (box: DraftPlaceFields, draft: Omit<KeptDraft, "box"> | null) => {
    const next = draft === null ? null : { ...draft, box };
    if (next === null) {
      kept.delete(draftKeyOf(box));
    } else {
      kept.set(draftKeyOf(box), next);
    }
    for (const listener of listeners) {
      listener({ boxes: [{ box, draft: next }] });
    }
  };
  const api: DraftsZekeApi = {
    getDrafts: () => Promise.resolve([...kept.values()]),
    keepDraft: async (request) => {
      keptCalls.push(request);
      const { box, text, picked } = request;
      const answer = await (options.answerKeep?.(request) ??
        Promise.resolve({ onDisk: true, draftId: request.draftId }));
      if (answer === null || request.goesOut === "now") {
        // Queued in the same moment, and no draft from then on.
        return answer;
      }
      const draftId = answer.draftId ?? request.draftId;
      const before = kept.get(draftKeyOf(box));
      if (text !== "" && (before?.text !== text || before.draftId !== draftId)) {
        pushDrafts(box, { draftId, text, picked, changedAt: new Date().toISOString() });
      } else if (text === "" && before?.draftId === draftId) {
        pushDrafts(box, null);
      }
      return answer;
    },
    deleteDraft: ({ box, draftId, text }) => {
      deletedDrafts.push({ box, draftId, text });
      const held = kept.get(draftKeyOf(box));
      const isDeleted = held?.draftId === draftId && held.text === text;
      if (isDeleted) {
        pushDrafts(box, null);
      } else if (held !== undefined) {
        pushDrafts(box, held);
      }
      return Promise.resolve(isDeleted);
    },
    openDraft: (box) => {
      openedDrafts.push(box);
      return Promise.resolve();
    },
    onDraftsChanged: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return { api, keptCalls, deletedDrafts, openedDrafts, pushDrafts, keptDrafts: kept };
}
