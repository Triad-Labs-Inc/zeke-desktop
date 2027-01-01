import type { ConnectionsAnswer } from "../../connectionsIpc.ts";

/** What people read when main never answered at all, in main's own words for it. */
export const noAnswer = {
  notStarted: "Zeke could not start that. Try again in a moment.",
  notLoaded: "Zeke could not load this. Try again in a moment.",
  notCleared: "Zeke could not clear that. Try again in a moment.",
  notSaved: "Zeke could not save that. Try again in a moment.",
  notChosen: "Zeke could not open that. Try again in a moment.",
  notReviewed: "Zeke could not check that command. Try again in a moment.",
  unreachable: "The app did not answer. Try again in a moment.",
} as const;

/** A call that is rejected says so like any other refusal, so nothing keeps waiting for it. */
export const answerOf = <Value>(
  call: Promise<ConnectionsAnswer<Value>>,
  message: string,
): Promise<ConnectionsAnswer<Value>> => call.catch(() => ({ status: "error", message }));
