import { type DraftPlaceFields, draftKeyOf } from "@zeke/shared/draftKeys";
import {
  beingWrittenMillis,
  type DraftsChange,
  type DraftsZekeApi,
  type KeptDraft,
  type KeptDraftName,
  longestKeptDraft,
} from "../../draftsIpc.ts";
import { withPutBack } from "./composerText.ts";
import type { NamedPerson } from "./mentions.ts";

/**
 * What the window holds of the drafts: the text of each message box, which
 * the box reads and writes at every key without waiting for anything, and
 * beside it the drafts as the main process keeps them on the disk, which
 * the Drafts list shows.
 *
 * - A key changes a string in memory and nothing else. The main process
 *   hears of the box once the typing pauses ({@link tellPauseMillis}), at
 *   most {@link longestUntoldMillis} after the first key it has not heard
 *   of, and at once when the person leaves the box.
 * - A change from elsewhere (another device, a sign-out) shows in a box only
 *   while nobody is typing there: not while it holds words the main process
 *   has not heard, not while a message from it is on its way, and not within
 *   `beingWrittenMillis` of the last key with the box on screen. It shows
 *   once that has passed; a key pressed before makes the box's own text win.
 * - A draft has an id, given here as words enter an empty box, or the one the
 *   main process shows it with. Every call names it, the send too: a draft
 *   from another device may take its place at any moment, and must not be
 *   sent, deleted or emptied for it.
 */
export interface WindowDrafts {
  readonly draftOf: (key: string) => string;
  readonly setDraft: (key: string, text: string) => void;
  readonly pickedOf: (key: string) => ReadonlyArray<NamedPerson>;
  readonly setPicked: (key: string, picked: ReadonlyArray<NamedPerson>) => void;
  /** The box of `key` is on screen, until the answer is called: the person left it. */
  readonly open: (key: string) => () => void;
  /** The person's focus left the box. */
  readonly leave: (key: string) => void;
  /**
   * The box's text goes out as a message: it empties, until {@link sent} or
   * {@link putBack}. Answers the id of its draft, for the send to name.
   */
  readonly handOver: (key: string) => string | null;
  /**
   * Leaves the box as it is until the answer is called, whatever comes from
   * elsewhere: a question about its words is open.
   */
  readonly hold: (key: string) => () => void;
  /** The main process queued the message handed over. */
  readonly sent: (key: string) => void;
  /** Puts a text that was not queued back, before what was typed there since. */
  readonly putBack: (key: string, sent: string, picked: ReadonlyArray<NamedPerson>) => void;
  /** Counts the times a box's text was replaced by something other than its own typing. */
  readonly replacedCountOf: (key: string) => number;
  /**
   * Every draft kept that has words, newest first; the same array until one
   * changes. One begun in a box still on screen is left out until the person
   * leaves the box, so nothing in the sidebar moves while they write a message.
   */
  readonly kept: () => ReadonlyArray<KeptDraft>;
  /** Deletes a draft, here and on every device; one that took its place since stays. */
  readonly remove: (draft: KeptDraftName) => void;
  /** Has the box of `key` take the focus, its caret at the end, as it opens. */
  readonly wantFocus: (key: string) => void;
  /** Whether the box of `key` was asked to take the focus; asked once. */
  readonly takeWantedFocus: (key: string) => boolean;
  /** Whether closing Zeke now would lose words: some are not on this computer's disk. */
  readonly wouldLoseText: () => boolean;
  /** Tells the main process of everything it has not heard; done once it has. */
  readonly tellAll: () => Promise<void>;
  /** Calls `listener` when {@link kept}, {@link replacedCountOf} or a wanted focus changed, never for a key. */
  readonly subscribe: (listener: () => void) => () => void;
  /** Reads the drafts and follows them, until the answer is called. */
  readonly start: () => () => void;
}

export const tellPauseMillis = 400;
export const longestUntoldMillis = 2_000;
/** How long a wanted focus waits for its box, so it never takes the focus much later. */
const wantedFocusMillis = 10_000;

interface Box {
  readonly place: DraftPlaceFields;
  /** The id of the draft it holds, or held until it was emptied; `null` before any words. */
  draftId: string | null;
  text: string;
  picked: ReadonlyArray<NamedPerson>;
  /** When the person last typed here, and when they first typed something not told yet. */
  typedAt: number;
  untoldSince: number | null;
  /** The person typed since the box was last left. */
  isTouched: boolean;
  /** Calls that tell of it and are not answered. */
  telling: number;
  isHandedOver: boolean;
  /** The draft that was handed over. */
  goingOut: string | null;
  /** The questions about its words that are open. */
  holds: number;
  /** The main process has its text on the disk, as far as the window knows. */
  isOnDisk: boolean;
}

const nobody: ReadonlyArray<NamedPerson> = [];

const hasWords = ({ text }: KeptDraft) => text.trim() !== "";

/** Newest first: `changedAt` is in ISO 8601, in UTC. */
const newestFirst = (one: KeptDraft, other: KeptDraft) =>
  one.changedAt < other.changedAt ? 1 : one.changedAt > other.changedAt ? -1 : 0;

const samePicked = (one: ReadonlyArray<NamedPerson>, other: ReadonlyArray<NamedPerson>) =>
  one.length === other.length &&
  one.every((person, index) => {
    const there = other[index];
    return person.userId === there?.userId && person.name === there.name;
  });

const placeOfKey = (key: string): DraftPlaceFields => {
  const [accountId = "", workspaceId = "", channelId = "", parentMessageId] = key.split(" ");
  return { accountId, workspaceId, channelId, parentMessageId: parentMessageId ?? null };
};

export const makeWindowDrafts = (
  zeke: Pick<DraftsZekeApi, "getDrafts" | "keepDraft" | "deleteDraft" | "onDraftsChanged">,
): WindowDrafts => {
  const boxes = new Map<string, Box>();
  const kept = new Map<string, KeptDraft>();
  const openCounts = new Map<string, number>();
  const replacedCounts = new Map<string, number>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const listeners = new Set<() => void>();
  /** The ids of drafts begun in a box that is still on screen, by box. */
  const begun = new Map<string, string>();
  let keptList: ReadonlyArray<KeptDraft> | undefined;
  let wanted: { readonly key: string; readonly until: number } | null = null;
  let isLoaded = false;

  const changed = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  const boxAt = (key: string): Box => {
    const known = boxes.get(key);
    if (known !== undefined) {
      return known;
    }
    const made: Box = {
      place: placeOfKey(key),
      draftId: null,
      text: "",
      picked: nobody,
      typedAt: -Infinity,
      untoldSince: null,
      isTouched: false,
      telling: 0,
      isHandedOver: false,
      goingOut: null,
      holds: 0,
      isOnDisk: true,
    };
    boxes.set(key, made);
    return made;
  };

  /** Lets go of a box that holds nothing and waits for nothing. */
  const settle = (key: string, box: Box) => {
    if (
      box.text === "" &&
      box.untoldSince === null &&
      box.telling === 0 &&
      !box.isHandedOver &&
      box.holds === 0 &&
      !timers.has(key) &&
      !openCounts.has(key)
    ) {
      boxes.delete(key);
      replacedCounts.delete(key);
    }
  };

  const replaced = (key: string) => replacedCounts.set(key, (replacedCounts.get(key) ?? 0) + 1);

  /** Has `key` looked at again in `millis`, in place of the look that waited. */
  const lookAgain = (key: string, millis: number) => {
    clearTimeout(timers.get(key));
    timers.set(
      key,
      setTimeout(() => {
        timers.delete(key);
        look(key);
      }, millis),
    );
  };

  /** Shows in the box what the main process keeps of it, once nobody is typing there. */
  const follow = (key: string, box: Box) => {
    const there = kept.get(key);
    const text = there?.text ?? "";
    const picked = there?.picked ?? nobody;
    const isOwn = box.text.length > longestKeptDraft;
    if (!isLoaded || isOwn || (box.text === text && samePicked(box.picked, picked))) {
      if (isLoaded && !isOwn && box.untoldSince === null && box.telling === 0) {
        box.draftId = there?.draftId ?? null;
      }
      settle(key, box);
      return;
    }
    // What a call is still telling, or a message on its way, comes first; both look here once done.
    if (box.untoldSince !== null || box.telling > 0 || box.isHandedOver || box.holds > 0) {
      return;
    }
    const quietIn = openCounts.has(key) ? box.typedAt + beingWrittenMillis - Date.now() : 0;
    if (quietIn > 0) {
      lookAgain(key, quietIn);
      return;
    }
    box.draftId = there?.draftId ?? null;
    box.text = text;
    box.picked = picked;
    box.isOnDisk = true;
    replaced(key);
    settle(key, box);
    changed();
  };

  /**
   * Tells the main process what the box holds, if it has not heard. While a
   * message from it is on its way, words typed since wait for the answer, but
   * not if Zeke `isClosing`.
   */
  const tell = async (key: string, box: Box, isLeft: boolean, isClosing = false): Promise<void> => {
    const { draftId } = box;
    if (!isLoaded || (box.isHandedOver && !isClosing) || draftId === null) {
      return;
    }
    // Left with nothing new, it is only said that the server may have it now, and only
    // while the main process keeps the same: told again over a change from elsewhere, words
    // sent from another device would come back.
    const there = kept.get(key);
    const saysLeft =
      isLeft && box.isTouched && there?.draftId === draftId && there.text === box.text;
    if (box.untoldSince === null && !saysLeft) {
      return;
    }
    clearTimeout(timers.get(key));
    timers.delete(key);
    if (isLeft) {
      box.isTouched = false;
    }
    box.untoldSince = null;
    if (box.text.length > longestKeptDraft) {
      box.isOnDisk = false;
      return;
    }
    box.telling += 1;
    try {
      const answer = await zeke.keepDraft({
        box: box.place,
        draftId,
        text: box.text,
        picked: box.picked,
        isLeft,
      });
      box.isOnDisk = answer.onDisk;
      if (box.draftId === draftId && answer.draftId !== null) {
        box.draftId = answer.draftId;
      }
    } catch {
      // The words stay in the box, and the next key tells of them again.
      console.error("A draft could not be kept");
      box.isOnDisk = false;
      box.untoldSince ??= Date.now();
    }
    box.telling -= 1;
    follow(key, box);
  };

  function look(key: string) {
    const box = boxes.get(key);
    if (box === undefined) {
      return;
    }
    if (box.untoldSince === null) {
      follow(key, box);
      return;
    }
    // One timer runs through a burst of keys, so a key costs no timer of its own.
    const now = Date.now();
    const due = Math.min(box.typedAt + tellPauseMillis, box.untoldSince + longestUntoldMillis);
    if (due > now) {
      lookAgain(key, due - now);
    } else {
      void tell(key, box, false);
    }
  }

  const typed = (key: string, box: Box) => {
    const now = Date.now();
    box.typedAt = now;
    box.isTouched = true;
    if (box.untoldSince === null || !timers.has(key)) {
      box.untoldSince ??= now;
      lookAgain(key, tellPauseMillis);
    }
  };

  const heard = ({ boxes: changes }: DraftsChange) => {
    for (const { box: place, draft } of changes) {
      const key = draftKeyOf(place);
      const before = kept.get(key);
      if (draft === null) {
        kept.delete(key);
        begun.delete(key);
      } else {
        const isListed = before !== undefined && hasWords(before) && !begun.has(key);
        if (openCounts.has(key) && !isListed && boxes.get(key)?.draftId === draft.draftId) {
          begun.set(key, draft.draftId);
        }
        kept.set(key, draft);
      }
    }
    keptList = undefined;
    for (const { box: place } of changes) {
      const key = draftKeyOf(place);
      follow(key, boxAt(key));
    }
    changed();
  };

  const leave = (key: string) => {
    const box = boxes.get(key);
    if (box !== undefined) {
      void tell(key, box, true);
    }
  };

  const setDraft = (key: string, text: string) => {
    const box = boxAt(key);
    if (box.text === text) {
      return;
    }
    if (box.text === "") {
      // Words in an empty box are a new draft, whatever it held before.
      box.draftId = crypto.randomUUID();
    }
    box.text = text;
    if (text === "") {
      box.picked = nobody;
    }
    typed(key, box);
  };

  return {
    draftOf: (key) => boxes.get(key)?.text ?? "",
    setDraft,
    pickedOf: (key) => boxes.get(key)?.picked ?? nobody,
    setPicked: (key, picked) => {
      const box = boxes.get(key);
      const next = box === undefined || box.text === "" ? nobody : picked;
      if (box !== undefined && !samePicked(box.picked, next)) {
        box.picked = next;
        typed(key, box);
      }
    },
    open: (key) => {
      openCounts.set(key, (openCounts.get(key) ?? 0) + 1);
      return () => {
        const left = (openCounts.get(key) ?? 1) - 1;
        if (left > 0) {
          openCounts.set(key, left);
          return;
        }
        openCounts.delete(key);
        const box = boxes.get(key);
        if (box !== undefined) {
          void tell(key, box, true);
          follow(key, box);
        }
        if (begun.delete(key)) {
          keptList = undefined;
          changed();
        }
      };
    },
    leave,
    handOver: (key) => {
      const box = boxAt(key);
      const draftId = box.text === "" ? null : box.draftId;
      box.isHandedOver = true;
      box.goingOut = draftId;
      box.draftId = null;
      // The person is here: nothing from elsewhere fills the box they just emptied.
      box.typedAt = Date.now();
      box.text = "";
      box.picked = nobody;
      box.untoldSince = null;
      box.isTouched = false;
      return draftId;
    },
    hold: (key) => {
      const box = boxAt(key);
      box.holds += 1;
      return () => {
        box.holds -= 1;
        look(key);
      };
    },
    sent: (key) => {
      const box = boxAt(key);
      box.isHandedOver = false;
      // Whatever arrives first, this answer or the news of the draft, it never shows again.
      if (box.goingOut !== null && kept.get(key)?.draftId === box.goingOut) {
        kept.delete(key);
        keptList = undefined;
        changed();
      }
      box.goingOut = null;
      look(key);
    },
    putBack: (key, sent, picked) => {
      const box = boxAt(key);
      box.isHandedOver = false;
      const since = box.picked;
      setDraft(key, withPutBack(sent, box.text));
      box.picked = [
        ...picked,
        ...since.filter((person) => !picked.some((other) => other.userId === person.userId)),
      ];
      replaced(key);
      changed();
    },
    replacedCountOf: (key) => replacedCounts.get(key) ?? 0,
    kept: () =>
      (keptList ??= [...kept]
        .filter(([key, draft]) => hasWords(draft) && begun.get(key) !== draft.draftId)
        .map(([, draft]) => draft)
        .toSorted(newestFirst)),
    remove: ({ box: place, draftId }) => {
      const key = draftKeyOf(place);
      const box = boxAt(key);
      if (box.draftId === draftId) {
        // Nothing of it may be told after the delete, or it would come back.
        box.untoldSince = null;
        box.isTouched = false;
        box.typedAt = -Infinity;
      }
      if (kept.get(key)?.draftId === draftId) {
        kept.delete(key);
        keptList = undefined;
      }
      follow(key, box);
      changed();
      zeke
        .deleteDraft({ box: place, draftId })
        .catch(() => console.error("A draft could not be deleted"));
    },
    wantFocus: (key) => {
      wanted = { key, until: Date.now() + wantedFocusMillis };
      changed();
    },
    takeWantedFocus: (key) => {
      if (wanted?.key !== key) {
        return false;
      }
      const isInTime = Date.now() < wanted.until;
      wanted = null;
      return isInTime;
    },
    wouldLoseText: () =>
      [...boxes.values()].some(
        ({ text, isOnDisk }) => text !== "" && (!isOnDisk || text.length > longestKeptDraft),
      ),
    tellAll: async () => {
      await Promise.all([...boxes].map(([key, box]) => tell(key, box, true, true)));
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    start: () => {
      let isStopped = false;
      const heardFirst = new Set<string>();
      const stop = zeke.onDraftsChanged((change) => {
        if (!isLoaded) {
          for (const { box } of change.boxes) {
            heardFirst.add(draftKeyOf(box));
          }
        }
        heard(change);
      });
      const loaded = (drafts: ReadonlyArray<KeptDraft>) => {
        if (isStopped) {
          return;
        }
        for (const draft of drafts) {
          const key = draftKeyOf(draft.box);
          // One heard of meanwhile is newer than this answer.
          if (!heardFirst.has(key)) {
            kept.set(key, draft);
          }
        }
        isLoaded = true;
        keptList = undefined;
        for (const [key, draft] of kept) {
          const box = boxAt(key);
          if (box.untoldSince !== null) {
            // Typed in the instant before the drafts were read: both stay.
            setDraft(key, withPutBack(draft.text, box.text));
            box.picked = [...draft.picked, ...box.picked];
            replaced(key);
          }
        }
        for (const [key] of boxes) {
          look(key);
        }
        changed();
      };
      zeke.getDrafts().then(loaded, () => {
        console.error("The drafts could not be read");
        loaded([]);
      });
      return () => {
        isStopped = true;
        stop();
      };
    },
  };
};
