import { type DraftPlaceFields, draftKeyOf } from "@zeke/shared/draftKeys";
import {
  beingWrittenMillis,
  type DraftsChange,
  type DraftsZekeApi,
  hasWords,
  type KeepDraftRequest,
  type KeptDraft,
  longestKeptDraft,
  type SeenDraft,
} from "../../draftsIpc.ts";
import { withPutBack } from "./composerText.ts";
import type { NamedPerson } from "./mentions.ts";

/**
 * What the window holds of the drafts: the text of each message box, which
 * the box reads and writes at every key without waiting for anything, and
 * beside it the drafts as the main process keeps them on the disk, which
 * the Drafts list shows. No box is there to type in before those were read
 * ({@link WindowDrafts.isRead}).
 *
 * - A key changes a string in memory and nothing else. The main process
 *   hears of the box once the typing pauses ({@link tellPauseMillis}), at
 *   most {@link longestUntoldMillis} after the first key it has not heard
 *   of, and at once when the person leaves the box, or takes the last word
 *   out of it: that draft is over, and the next word begins another.
 * - A change from elsewhere (another device, a sign-out) shows in a box only
 *   while nobody is typing there: not while it holds words the main process
 *   has not kept, not while a message from it is on its way, and not within
 *   `beingWrittenMillis` of the last key with the box on screen. It shows
 *   once that has passed; a key pressed before makes the box's own text win.
 * - A draft has an id, given here with its first word, or the one the main
 *   process shows it with. Every call names it, the send too: a draft from
 *   another device may take its place at any moment, and must not be sent,
 *   deleted or emptied for it.
 */
export interface WindowDrafts {
  /** Whether the drafts were read, so that a box may show and be typed in. */
  readonly isRead: () => boolean;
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
   * {@link putBack}. Answers the id of its draft, for the send to name. The
   * main process hears first of words it does not have: it keeps them until
   * the message is on the disk. One that `waitsForFiles` may take minutes, so
   * they are written at once.
   */
  readonly handOver: (key: string, waitsForFiles: boolean) => string | null;
  /**
   * Leaves the box as it is until the answer is called, whatever comes from
   * elsewhere: a question about its words is open.
   */
  readonly hold: (key: string) => () => void;
  /** The main process queued the message handed over. */
  readonly sent: (key: string) => void;
  /**
   * Puts the text handed over, which was not queued, back before what was
   * typed there since, unless its draft was deleted meanwhile, here or on
   * another device.
   */
  readonly putBack: (key: string, sent: string, picked: ReadonlyArray<NamedPerson>) => void;
  /** Counts the times a box's text was replaced by something other than its own typing. */
  readonly replacedCountOf: (key: string) => number;
  /**
   * Every draft kept, newest first; the same array until one changes. One
   * begun in a box still on screen is left out until the person leaves the
   * box, so nothing in the sidebar moves while they write a message.
   */
  readonly kept: () => ReadonlyArray<KeptDraft>;
  /**
   * Deletes a draft, here and on every device, if it still reads as the
   * person saw it. One that goes out as a message and waits for its files is
   * not put back once that ends. Answers whether it was deleted.
   */
  readonly remove: (draft: SeenDraft) => Promise<boolean>;
  /** Has the box of `key` take the focus, its caret at the end, as it opens. */
  readonly wantFocus: (key: string) => void;
  /** Whether the box of `key` was asked to take the focus; asked once. */
  readonly takeWantedFocus: (key: string) => boolean;
  /** Whether closing Zeke now would lose words: some are not on this computer's disk. */
  readonly wouldLoseText: () => boolean;
  /** Tells the main process of everything that is not on the disk; done once it has answered. */
  readonly tellAll: () => Promise<void>;
  /**
   * Calls `listener` when {@link isRead}, {@link kept}, {@link replacedCountOf}
   * or a wanted focus changed, never for a key that adds to a draft.
   */
  readonly subscribe: (listener: () => void) => () => void;
  /** Reads the drafts and follows them, until the answer is called. */
  readonly start: () => () => void;
}

export const tellPauseMillis = 400;
export const longestUntoldMillis = 2_000;
/** How long after the main process did not keep a box's words it is told of them again. */
export const tellAgainMillis = 5_000;
/** How long a wanted focus waits for its box, so it never takes the focus much later. */
const wantedFocusMillis = 10_000;

interface Box {
  readonly place: DraftPlaceFields;
  text: string;
  picked: ReadonlyArray<NamedPerson>;
  /** The id of the draft its words are; `null` while it has no words. */
  draftId: string | null;
  /** The draft was begun here, and the box was on screen ever since: the list leaves it out. */
  isBegun: boolean;
  /** When the person last typed here. */
  typedAt: number;
  /** Since when it holds words the main process has not kept; `null` while it holds none. */
  untoldSince: number | null;
  /** The next look at whether to tell of it, or to show a change from elsewhere. */
  timer: ReturnType<typeof setTimeout> | undefined;
  /** Calls that tell of it and are not answered. */
  telling: number;
  /** The main process had the words it was last told of on the disk. */
  isOnDisk: boolean;
  /**
   * The words that went out of it as a message, until that is queued or they
   * are over: the draft they were, if any, and whether the list leaves it out
   * still. Only while it is here can they be put back.
   */
  goingOut: { readonly draftId: string | null; readonly isBegun: boolean } | null;
  /** How often it is on screen, and the open questions about its words. */
  opens: number;
  holds: number;
  /** See {@link WindowDrafts.replacedCountOf}. */
  replacedCount: number;
}

const nobody: ReadonlyArray<NamedPerson> = [];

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
  const listeners = new Set<() => void>();
  let keptList: ReadonlyArray<KeptDraft> | undefined;
  let wanted: { readonly key: string; readonly until: number } | null = null;
  let isRead = false;

  const changed = () => {
    keptList = undefined;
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
      text: "",
      picked: nobody,
      draftId: null,
      isBegun: false,
      typedAt: -Infinity,
      untoldSince: null,
      timer: undefined,
      telling: 0,
      isOnDisk: true,
      goingOut: null,
      opens: 0,
      holds: 0,
      replacedCount: 0,
    };
    boxes.set(key, made);
    return made;
  };

  /** The box holds nothing to tell of, and is not looked at. */
  const nothingToTell = (box: Box) => {
    clearTimeout(box.timer);
    box.timer = undefined;
    box.untoldSince = null;
  };

  /** Has the box looked at again in `millis`, in place of the look that waited. */
  const lookAgain = (key: string, box: Box, millis: number) => {
    clearTimeout(box.timer);
    box.timer = setTimeout(() => {
      box.timer = undefined;
      look(key, box);
    }, millis);
  };

  /** Shows in the box what the main process keeps of it, once nobody is typing there. */
  const follow = (key: string, box: Box) => {
    // What is not kept, or on its way, comes first; each looks here once it is done.
    if (
      box.untoldSince !== null ||
      box.telling > 0 ||
      box.goingOut !== null ||
      box.holds > 0 ||
      box.text.length > longestKeptDraft
    ) {
      return;
    }
    const there = kept.get(key);
    const text = there?.text ?? "";
    const picked = there?.picked ?? nobody;
    const isSame =
      there === undefined
        ? !hasWords(box.text)
        : box.text === text && samePicked(box.picked, picked);
    const quietIn = box.opens > 0 ? box.typedAt + beingWrittenMillis - Date.now() : 0;
    if (!isSame && quietIn > 0) {
      lookAgain(key, box, quietIn);
      return;
    }
    box.draftId = there?.draftId ?? null;
    if (!isSame) {
      box.text = text;
      box.picked = picked;
      box.isBegun = false;
      box.isOnDisk = true;
      box.replacedCount += 1;
      if (box.opens > 0) {
        changed();
      }
    }
    if (there === undefined && box.opens === 0) {
      clearTimeout(box.timer);
      boxes.delete(key);
    }
  };

  const tellMain = (
    box: Box,
    words: { draftId: string } & Pick<Box, "text" | "picked">,
    how: Pick<KeepDraftRequest, "isLeft" | "goesOut">,
  ) => {
    box.telling += 1;
    return zeke
      .keepDraft({ box: box.place, ...words, ...how })
      .catch(() => {
        console.error("A draft could not be kept");
        return null;
      })
      .finally(() => {
        box.telling -= 1;
      });
  };

  /**
   * Tells the main process of words it has not kept. While a message from the
   * box is on its way, words typed since wait for the answer, but not if Zeke
   * `isClosing`; then it is also asked again for words the disk did not take.
   */
  const tell = async (
    key: string,
    box: Box,
    how: Pick<KeepDraftRequest, "isLeft" | "goesOut">,
    isClosing = false,
  ): Promise<void> => {
    const { draftId, text, picked } = box;
    const there = kept.get(key);
    // Never over a change from elsewhere: words sent from another device would come back.
    const isToWriteAgain =
      isClosing && !box.isOnDisk && there?.draftId === draftId && there?.text === text;
    if (
      draftId === null ||
      (box.goingOut !== null && !isClosing) ||
      (box.untoldSince === null && !isToWriteAgain)
    ) {
      return;
    }
    nothingToTell(box);
    if (text.length > longestKeptDraft) {
      box.isOnDisk = false;
      return;
    }
    const answer = await tellMain(box, { draftId, text, picked }, how);
    box.isOnDisk = answer?.onDisk === true;
    if (answer === null) {
      // The words stay in the box, and are told of again, with the next key or without.
      if (box.draftId === draftId) {
        box.untoldSince ??= Date.now();
        setTimeout(() => {
          if (box.untoldSince !== null && box.timer === undefined) {
            look(key, box);
          }
        }, tellAgainMillis);
      }
    } else if (answer.draftId !== null) {
      if (box.draftId === draftId) {
        box.draftId = answer.draftId;
      }
      if (box.goingOut?.draftId === draftId) {
        box.goingOut = { ...box.goingOut, draftId: answer.draftId };
      }
    }
    follow(key, box);
  };

  function look(key: string, box: Box) {
    if (box.untoldSince === null) {
      follow(key, box);
      return;
    }
    // One timer runs through a burst of keys, so a key costs no timer of its own.
    const now = Date.now();
    const due = Math.min(box.typedAt + tellPauseMillis, box.untoldSince + longestUntoldMillis);
    if (due > now) {
      lookAgain(key, box, due - now);
    } else {
      void tell(key, box, { isLeft: false });
    }
  }

  /** The person changed the draft of the box. */
  const typed = (key: string, box: Box) => {
    box.typedAt = Date.now();
    if (box.untoldSince === null || box.timer === undefined) {
      box.untoldSince ??= box.typedAt;
      lookAgain(key, box, tellPauseMillis);
    }
  };

  const heard = ({ boxes: changes }: DraftsChange) => {
    for (const { box: place, draft } of changes) {
      const key = draftKeyOf(place);
      const box = boxAt(key);
      if (draft === null) {
        const before = kept.get(key);
        if (before !== undefined && box.goingOut?.draftId === before.draftId) {
          // Queued, or over, maybe on another device: either way nothing of it is put back.
          box.goingOut = null;
        }
        kept.delete(key);
      } else {
        kept.set(key, draft);
      }
      follow(key, box);
    }
    changed();
  };

  const setDraft = (key: string, text: string) => {
    const box = boxAt(key);
    if (box.text === text) {
      return;
    }
    const { draftId } = box;
    box.text = text;
    if (hasWords(text)) {
      if (draftId === null) {
        box.draftId = crypto.randomUUID();
        box.isBegun = box.opens > 0;
      }
      typed(key, box);
      return;
    }
    box.picked = nobody;
    box.typedAt = Date.now();
    if (draftId !== null) {
      // At once: the timer is for the words typed next, which are another draft.
      box.draftId = null;
      nothingToTell(box);
      void tellMain(box, { draftId, text: "", picked: nobody }, { isLeft: true }).then(() =>
        follow(key, box),
      );
    }
  };

  return {
    isRead: () => isRead,
    draftOf: (key) => boxes.get(key)?.text ?? "",
    setDraft,
    pickedOf: (key) => boxes.get(key)?.picked ?? nobody,
    setPicked: (key, picked) => {
      const box = boxes.get(key);
      if (box !== undefined && box.draftId !== null && !samePicked(box.picked, picked)) {
        box.picked = picked;
        typed(key, box);
      }
    },
    open: (key) => {
      const box = boxAt(key);
      box.opens += 1;
      return () => {
        box.opens -= 1;
        if (box.opens > 0) {
          return;
        }
        const wasBegun = box.isBegun;
        box.isBegun = false;
        void tell(key, box, { isLeft: true });
        follow(key, box);
        if (wasBegun) {
          changed();
        }
      };
    },
    leave: (key) => {
      const box = boxes.get(key);
      if (box !== undefined) {
        void tell(key, box, { isLeft: true });
      }
    },
    handOver: (key, waitsForFiles) => {
      const box = boxAt(key);
      const { draftId } = box;
      void tell(key, box, { isLeft: false, goesOut: waitsForFiles ? "with-files" : "now" });
      nothingToTell(box);
      box.goingOut = { draftId, isBegun: box.isBegun && !waitsForFiles };
      box.draftId = null;
      box.isBegun = false;
      box.text = "";
      box.picked = nobody;
      // The person is here: nothing from elsewhere fills the box they just emptied.
      box.typedAt = Date.now();
      return draftId;
    },
    hold: (key) => {
      const box = boxAt(key);
      box.holds += 1;
      return () => {
        box.holds -= 1;
        look(key, box);
      };
    },
    sent: (key) => {
      const box = boxAt(key);
      const { goingOut } = box;
      box.goingOut = null;
      // Whatever arrives first, this answer or the news of the draft, it never shows again.
      if (goingOut !== null && kept.get(key)?.draftId === goingOut.draftId) {
        kept.delete(key);
        changed();
      }
      look(key, box);
    },
    putBack: (key, sent, picked) => {
      const box = boxAt(key);
      if (box.goingOut === null) {
        return;
      }
      box.goingOut = null;
      const since = box.picked;
      setDraft(key, withPutBack(sent, box.text));
      box.picked = [
        ...picked,
        ...since.filter((person) => !picked.some((other) => other.userId === person.userId)),
      ];
      box.replacedCount += 1;
      changed();
      // At once: the main process still has them as the draft that went out, which this one
      // replaces there. Sent or emptied before it heard, this one could not end that.
      void tell(key, box, { isLeft: false });
    },
    replacedCountOf: (key) => boxes.get(key)?.replacedCount ?? 0,
    kept: () =>
      (keptList ??= [...kept]
        .filter(([key, { draftId }]) => {
          const box = boxes.get(key);
          const isBegun = box?.isBegun === true && box.draftId === draftId;
          return !isBegun && !(box?.goingOut?.isBegun === true && box.goingOut.draftId === draftId);
        })
        .map(([, draft]) => draft)
        .toSorted(newestFirst)),
    remove: ({ box: place, draftId, text }) => {
      const key = draftKeyOf(place);
      const there = kept.get(key);
      // Else the main process refuses it too, and what is in the box stays as it is.
      if (there?.draftId === draftId && there.text === text) {
        const box = boxAt(key);
        if (box.draftId === draftId) {
          // Nothing of it may be told after the delete, or it would come back.
          nothingToTell(box);
          box.typedAt = -Infinity;
        }
        if (box.goingOut?.draftId === draftId) {
          box.goingOut = null;
        }
        kept.delete(key);
        follow(key, box);
        changed();
      }
      return zeke.deleteDraft({ box: place, draftId, text }).catch(() => {
        console.error("A draft could not be deleted");
        return false;
      });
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
        (box) =>
          !box.isOnDisk && (box.draftId !== null || (box.goingOut?.draftId ?? null) !== null),
      ),
    tellAll: async () => {
      await Promise.all([...boxes].map(([key, box]) => tell(key, box, { isLeft: true }, true)));
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    start: () => {
      let isStopped = false;
      /** Changes told before the answer that has all drafts, which may be older than they are. */
      const early: Array<DraftsChange> = [];
      const stop = zeke.onDraftsChanged((change) => {
        if (isRead) {
          heard(change);
        } else {
          early.push(change);
        }
      });
      const read = (drafts: ReadonlyArray<KeptDraft>) => {
        if (isStopped) {
          return;
        }
        isRead = true;
        for (const changes of [
          { boxes: drafts.map((draft) => ({ box: draft.box, draft })) },
          ...early,
        ]) {
          heard(changes);
        }
      };
      zeke.getDrafts().then(read, () => {
        console.error("The drafts could not be read");
        read([]);
      });
      return () => {
        isStopped = true;
        stop();
      };
    },
  };
};
