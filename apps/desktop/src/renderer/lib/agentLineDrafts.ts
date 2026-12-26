import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { withWordsAdded } from "./studioNewThreadDrafts.ts";
import { type AccountWorkspace, entryKey } from "./workspaces.ts";

/**
 * What someone wrote on the Spaces page's agent line and has not sent, by
 * workspace of an account, so it is still there after a look at another
 * page. In memory while the app runs, like comments: it never reaches the disk.
 */
interface AgentLineDraft {
  readonly accountId: string;
  readonly text: string;
}

const drafts = createStore<ReadonlyMap<string, AgentLineDraft>>(() => new Map());

const textIn = (kept: ReadonlyMap<string, AgentLineDraft>, entry: AccountWorkspace) =>
  kept.get(entryKey(entry))?.text ?? "";

export const agentLineDraftOf = (entry: AccountWorkspace) => textIn(drafts.getState(), entry);

export const useAgentLineDraft = (entry: AccountWorkspace) =>
  useStore(drafts, (kept) => textIn(kept, entry));

export const keepAgentLineDraft = (entry: AccountWorkspace, text: string) => {
  const next = new Map(drafts.getState());
  if (text === "") next.delete(entryKey(entry));
  else next.set(entryKey(entry), { accountId: entry.accountId, text });
  drafts.setState(next, true);
};

/** Lines on their way to Studio, until it has them or their account signs out here. */
const sending = new Set<{ readonly accountId: string }>();

/**
 * Clears the line and hands its words to `send`, which answers whether they
 * were taken. Words it did not take come back, after what was written since,
 * unless the account signed out here meanwhile, even if it is back by now.
 */
export const sendAgentLineDraft = async (
  entry: AccountWorkspace,
  send: (words: string) => Promise<boolean>,
) => {
  const words = agentLineDraftOf(entry).trim();
  if (words === "") {
    return;
  }
  const own = { accountId: entry.accountId };
  sending.add(own);
  keepAgentLineDraft(entry, "");
  const wasTaken = await send(words);
  if (sending.delete(own) && !wasTaken) {
    keepAgentLineDraft(entry, withWordsAdded(agentLineDraftOf(entry), words));
  }
};

/** Forgets the lines of any account but `accountIds`, those still signed in here. */
export const keepAgentLineDraftsOf = (accountIds: Iterable<string>) => {
  const signedIn = new Set(accountIds);
  for (const line of sending) {
    if (!signedIn.has(line.accountId)) sending.delete(line);
  }
  drafts.setState(
    new Map([...drafts.getState()].filter(([, { accountId }]) => signedIn.has(accountId))),
    true,
  );
};
