/**
 * Reads the new messages of conversations whose row the phone can update by
 * itself: one read at a time per conversation, and none for a message an
 * earlier read already covered, so a burst costs a few small reads. When
 * more than {@link maxConversations} wait at once, or a read cannot say the
 * row, the lists are loaded instead, which covers every waiting message.
 */

/** Past this many conversations at once, one load of the lists costs less than reading each. */
export const maxConversations = 5;

export interface EntryNotice {
  readonly channelId: string;
  readonly sequence: number;
  readonly inMainList: boolean;
  /** The latest sequence known before this one. */
  readonly previousSequence: number;
}

interface Range {
  /** The first sequence to read: the newest message known to be in the main list, or the first unread reply. */
  readonly from: number;
  /** The newest message heard of. */
  readonly to: number;
}

export const createEntryReads = (options: {
  /**
   * Reads the conversation's messages from `from` and updates its row;
   * answers the latest sequence it covered, or `null` when it could not.
   */
  readonly read: (channelId: string, from: number, sequence: number) => Promise<number | null>;
  readonly loadLists: () => void;
}) => {
  const waiting = new Map<string, Range>();
  const reading = new Set<string>();
  const covered = new Map<string, Range>();

  const loadLists = () => {
    waiting.clear();
    options.loadLists();
  };

  const run = async (channelId: string, range: Range) => {
    reading.add(channelId);
    const latest = await options.read(channelId, range.from, range.to);
    reading.delete(channelId);
    if (latest === null) {
      loadLists();
      return;
    }
    covered.set(channelId, { from: range.from, to: latest });
    start();
  };

  const start = () => {
    if (new Set([...waiting.keys(), ...reading]).size > maxConversations) {
      loadLists();
      return;
    }
    for (const [channelId, range] of waiting) {
      if (reading.has(channelId)) {
        continue;
      }
      waiting.delete(channelId);
      const done = covered.get(channelId);
      if (done === undefined || range.from < done.from || range.to > done.to) {
        void run(channelId, range);
      }
    }
  };

  return {
    heard: ({ channelId, sequence, inMainList, previousSequence }: EntryNotice) => {
      const known = waiting.get(channelId);
      waiting.set(channelId, {
        // A reply says nothing of the main list, so what came before it unheard is read too.
        from: inMainList ? sequence : (known?.from ?? Math.min(sequence, previousSequence + 1)),
        to: Math.max(sequence, known?.to ?? 0),
      });
      start();
    },
  };
};
