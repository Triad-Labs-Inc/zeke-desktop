/**
 * Reads the new messages of conversations whose row the phone can update by
 * itself, one read at a time per conversation, so a burst costs a few small
 * reads. When more than {@link maxConversations} wait at once, or a read
 * cannot say the row, the lists are loaded instead, which covers every
 * waiting message.
 */

/** Past this many conversations at once, one load of the lists costs less than reading each. */
const maxConversations = 5;

export interface EntryNotice {
  readonly channelId: string;
  readonly position: number;
  readonly inMainList: boolean;
}

export const createEntryReads = (options: {
  /** Reads the conversation's messages from a position and updates its row; `false` when it could not. */
  readonly read: (channelId: string, from: number) => Promise<boolean>;
  readonly loadLists: () => void;
}) => {
  /** Where to read each from: the last message heard of in the main list, or else the first reply. */
  const waiting = new Map<string, number>();
  const reading = new Set<string>();

  const loadLists = () => {
    waiting.clear();
    options.loadLists();
  };

  const run = async (channelId: string, from: number) => {
    reading.add(channelId);
    const updated = await options.read(channelId, from);
    reading.delete(channelId);
    if (updated) {
      start();
    } else {
      loadLists();
    }
  };

  const start = () => {
    if (new Set([...waiting.keys(), ...reading]).size > maxConversations) {
      loadLists();
      return;
    }
    for (const [channelId, from] of waiting) {
      if (!reading.has(channelId)) {
        waiting.delete(channelId);
        void run(channelId, from);
      }
    }
  };

  return {
    heard: ({ channelId, position, inMainList }: EntryNotice) => {
      waiting.set(channelId, inMainList ? position : (waiting.get(channelId) ?? position));
      start();
    },
  };
};
