import {
  candidateKey,
  candidateTarget,
  entryTarget,
  type PickableCandidate,
  type ShareCandidate,
  type ShareSlackPerson,
  togglePicked,
} from "../lib/docShareModel.ts";
import type { SetTimer } from "../lib/liveRoom.ts";
import type { DocAccessEntry, DocDetails, DocRole } from "../lib/wire.ts";
import type { DocDetailsResult, DocServices } from "./docServices.ts";
import { switchedProblem } from "./workspaceController.ts";

/**
 * One open Share sheet of one doc (Paper M12, M13, M14), as the desktop's
 * share menu does it (`doc-share-menu.tsx`): its details read when it
 * opens, one change at a time, each answered with the doc's details as
 * they are now. Plain TypeScript, so Vitest runs it against fakes.
 *
 * Reads and changes are counted: only the newest one's answer is kept, so
 * a read answered after a change never paints the older list over it. A
 * search for people only on Slack waits for typing to settle and is
 * dropped when the words changed meanwhile. Once the doc is gone for the
 * person, or they move workspace or account or sign out, the sheet ends
 * and offers nothing more.
 */

/** How long typing settles before people only on Slack are asked for (as the desktop). */
export const slackSearchDelayMs = 200;

/** How long "Copied" stays before the button says "Copy link" again. */
export const copiedForMs = 2000;

export interface DocShareServices {
  readonly docs: Pick<
    DocServices,
    | "docDetails"
    | "shareDoc"
    | "unshareDoc"
    | "setDocPublicLink"
    | "searchDocShareSlackPeople"
    | "onPlaceChanged"
  >;
  /** Puts `text` on the clipboard. */
  readonly copy: (text: string) => Promise<void>;
  readonly setTimer: SetTimer;
}

/** The picker (M13): what is typed, the role new entries get, who is picked so far. */
export interface DocSharePicker {
  readonly query: string;
  readonly role: DocRole;
  readonly picked: ReadonlyArray<PickableCandidate>;
  /** People only on Slack the last settled search found; the model keeps only those still matching. */
  readonly slackPeople: ReadonlyArray<ShareSlackPerson>;
}

export interface DocShareSnapshot {
  /**
   * `loading` until the details first come; `failed` when they could not
   * be read; `ended` once the doc is gone for the person or they moved.
   */
  readonly status: "loading" | "ready" | "failed" | "ended";
  readonly details: DocDetails | null;
  /** The last failure, said calmly, or `null`. */
  readonly problem: string | null;
  /** A change is with the server: nothing else is sent until it answers. */
  readonly busy: boolean;
  /** The picker while it is open, else `null` (the access list shows). */
  readonly picker: DocSharePicker | null;
  /** The public link's switch as the person turned it, while that change is with the server; else `null`. */
  readonly pendingPublicLink: boolean | null;
  readonly copy: "idle" | "copied" | "failed";
}

const initialSnapshot: DocShareSnapshot = {
  status: "loading",
  details: null,
  problem: null,
  busy: false,
  picker: null,
  pendingPublicLink: null,
  copy: "idle",
};

const freshPicker: DocSharePicker = { query: "", role: "edit", picked: [], slackPeople: [] };

export const createDocShareController = (docId: string, services: DocShareServices) => {
  let snapshot = initialSnapshot;
  const listeners = new Set<() => void>();
  /** Whether the sheet is open (`start` until its stop). */
  let running = false;
  /** Counts each start and stop: an answer to an earlier opening is dropped. */
  let generation = 0;
  /** Counts every read and every change: only the newest one's answer is kept. */
  let turns = 0;
  /** Counts every search asked and every change of words: only the newest one's answer is kept. */
  let searches = 0;
  /** Counts every opening and closing of the picker: an add for an earlier one stops. */
  let pickers = 0;
  let cancelSearch: (() => void) | null = null;
  let cancelCopied: (() => void) | null = null;

  const update = (next: Partial<DocShareSnapshot>) => {
    snapshot = { ...snapshot, ...next };
    for (const listener of listeners) {
      listener();
    }
  };

  const updatePicker = (next: Partial<DocSharePicker>) => {
    if (snapshot.picker !== null) {
      update({ picker: { ...snapshot.picker, ...next } });
    }
  };

  const dropSearch = () => {
    searches += 1;
    cancelSearch?.();
    cancelSearch = null;
  };

  /** Nothing more is offered: the doc is gone for the person, or they moved. */
  const end = (problem: string) => {
    dropSearch();
    pickers += 1;
    update({ status: "ended", problem, busy: false, picker: null, pendingPublicLink: null });
  };

  const isOpen = () => running && snapshot.status !== "ended";

  /** Keeps a change's answer; `false` when it failed. */
  const settle = (result: DocDetailsResult): boolean => {
    if (result.ok) {
      update({ status: "ready", details: result.value, problem: null });
      return true;
    }
    if (result.accessLost === true) {
      end(result.problem);
    } else {
      update({ problem: result.problem });
    }
    return false;
  };

  const canChange = () => isOpen() && !snapshot.busy && snapshot.details !== null;

  /**
   * One change at a time, once the details are known; `false` when it was
   * not sent or failed. `during` holds while it is with the server.
   */
  const change = async (
    send: () => Promise<DocDetailsResult>,
    during: Partial<DocShareSnapshot> = {},
  ): Promise<boolean> => {
    if (!canChange()) {
      return false;
    }
    turns += 1;
    const run = generation;
    update({ ...during, busy: true });
    const result = await send();
    if (run !== generation) {
      return false;
    }
    update({ busy: false, pendingPublicLink: null });
    return snapshot.status === "ended" ? false : settle(result);
  };

  /** Whether the person may change the access list: its owner only. */
  const ownsDoc = () => snapshot.details?.isOwner === true;

  const refresh = async () => {
    if (!isOpen()) {
      return;
    }
    const turn = ++turns;
    const result = await services.docs.docDetails(docId);
    if (turn !== turns || snapshot.status === "ended") {
      return;
    }
    if (result.ok) {
      update({ status: "ready", details: result.value, problem: null });
    } else if (result.accessLost === true) {
      end(result.problem);
    } else if (snapshot.details === null) {
      update({ status: "failed", problem: result.problem });
    } else {
      update({ problem: result.problem });
    }
  };

  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,

    /**
     * Opens the sheet: reads the doc's details (showing those it had, if
     * any, meanwhile), and ends it if the person moves; the answer stops
     * it, dropping every answer still on its way. It opens again afresh.
     */
    start: () => {
      running = true;
      generation += 1;
      turns += 1;
      pickers += 1;
      update({
        ...initialSnapshot,
        details: snapshot.details,
        status: snapshot.details === null ? "loading" : "ready",
      });
      const stopPlace = services.docs.onPlaceChanged(() => end(switchedProblem));
      void refresh();
      return () => {
        running = false;
        generation += 1;
        turns += 1;
        pickers += 1;
        dropSearch();
        cancelCopied?.();
        cancelCopied = null;
        stopPlace();
        // Nothing still on its way is kept, so nothing passing stays either.
        update({ busy: false, picker: null, pendingPublicLink: null });
      };
    },

    /** Reads the details again (they could not be read, or may have changed elsewhere). */
    refresh,

    dismissProblem: () => update({ problem: null }),

    /** Opens the picker (M13) with nothing typed or picked, and Can edit. */
    openPicker: () => {
      if (isOpen() && ownsDoc()) {
        pickers += 1;
        update({ picker: freshPicker, problem: null });
      }
    },

    /** Back to the access list; what was typed and picked is let go. */
    closePicker: () => {
      pickers += 1;
      dropSearch();
      update({ picker: null, problem: null });
    },

    /**
     * The picker's words; people only on Slack are asked for once typing
     * settles. The words, role and picks hold still while an add is with
     * the server, so what is sent is what the picker shows.
     */
    setQuery: (query: string) => {
      const picker = snapshot.picker;
      if (picker === null || !isOpen() || snapshot.busy) {
        return;
      }
      dropSearch();
      const trimmed = query.trim();
      updatePicker(trimmed === "" ? { query, slackPeople: [] } : { query });
      if (trimmed === "") {
        return;
      }
      const search = searches;
      cancelSearch = services.setTimer(() => {
        cancelSearch = null;
        void services.docs.searchDocShareSlackPeople(trimmed).then((people) => {
          if (search === searches && isOpen()) {
            updatePicker({ slackPeople: people });
          }
        });
      }, slackSearchDelayMs);
    },

    /** The role the picked people and channels get. */
    setPickerRole: (role: DocRole) => {
      if (!snapshot.busy) {
        updatePicker({ role });
      }
    },

    /** Picks a row, or lets it go; someone only on Slack never is. */
    togglePick: (candidate: ShareCandidate) => {
      const picker = snapshot.picker;
      if (picker !== null && !snapshot.busy) {
        updatePicker({ picked: togglePicked(picker.picked, candidate) });
      }
    },

    /**
     * Adds every picked person and channel with the picker's role, one
     * after another (each new one gets the doc's card from the server). It
     * stops at the first failure, keeping what was not added picked; once
     * all are added the access list shows again. Closing the picker stops
     * it too, and it never touches a picker opened after it. It stays busy
     * from the first send to the last answer, so the picks and role cannot
     * change under it.
     */
    addPicked: async (): Promise<boolean> => {
      const picker = snapshot.picker;
      if (picker === null || picker.picked.length === 0 || !ownsDoc() || !canChange()) {
        return false;
      }
      const run = generation;
      const opened = pickers;
      const { role } = picker;
      update({ busy: true });
      for (const candidate of picker.picked) {
        turns += 1;
        const result = await services.docs.shareDoc(docId, candidateTarget(candidate), role);
        if (run !== generation || snapshot.status === "ended") {
          return false;
        }
        if (!result.ok) {
          update({ busy: false });
          settle(result);
          return false;
        }
        settle(result);
        if (opened !== pickers) {
          update({ busy: false });
          return false;
        }
        const key = candidateKey(candidate);
        if (snapshot.picker !== null) {
          updatePicker({
            picked: snapshot.picker.picked.filter((each) => candidateKey(each) !== key),
          });
        }
      }
      pickers += 1;
      dropSearch();
      update({ picker: null, busy: false });
      return true;
    },

    /** Gives an entry another role (M12); its owner only. */
    changeRole: async (entry: DocAccessEntry, role: DocRole) => {
      if (role === entry.role || !ownsDoc()) {
        return false;
      }
      return change(() => services.docs.shareDoc(docId, entryTarget(entry), role));
    },

    /** Takes an entry off the access list; its owner only. */
    remove: async (entry: DocAccessEntry) => {
      if (!ownsDoc()) {
        return false;
      }
      return change(() => services.docs.unshareDoc(docId, entryTarget(entry)));
    },

    /**
     * Turns the public link on or off (M14); the server asks the workspace
     * and the role. The switch shows the person's choice until it answers.
     */
    setPublicLink: async (enabled: boolean) => {
      const details = snapshot.details;
      if (details === null || (details.publicLink !== null) === enabled || !canChange()) {
        return false;
      }
      // A new address starts without "Copied".
      cancelCopied?.();
      cancelCopied = null;
      return change(() => services.docs.setDocPublicLink(docId, enabled), {
        copy: "idle",
        pendingPublicLink: enabled,
      });
    },

    /** Copies the public link's whole address, then says "Copied" for a moment. */
    copyLink: async () => {
      const url = snapshot.details?.publicLink?.url;
      if (url === undefined || !isOpen()) {
        return;
      }
      const run = generation;
      const copied = await services.copy(url).then(
        () => true,
        () => false,
      );
      if (run !== generation) {
        return;
      }
      cancelCopied?.();
      update({ copy: copied ? "copied" : "failed" });
      cancelCopied = services.setTimer(() => {
        cancelCopied = null;
        update({ copy: "idle" });
      }, copiedForMs);
    },
  };
};

export type DocShareController = ReturnType<typeof createDocShareController>;
