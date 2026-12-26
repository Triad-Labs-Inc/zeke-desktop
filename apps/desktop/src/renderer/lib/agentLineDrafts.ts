import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { type AccountWorkspace, entryKey } from "./workspaces.ts";

/**
 * What someone wrote on the start page's agent line and has not sent, by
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

/** Forgets the lines of any account but `accountIds`, those still signed in here. */
export const keepAgentLineDraftsOf = (accountIds: Iterable<string>) => {
  const signedIn = new Set(accountIds);
  drafts.setState(
    new Map([...drafts.getState()].filter(([, { accountId }]) => signedIn.has(accountId))),
    true,
  );
};
