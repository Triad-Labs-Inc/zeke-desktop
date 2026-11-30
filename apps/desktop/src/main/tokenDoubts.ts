/**
 * The one rule of when automatic calls go on with a token the server
 * answered 401 for: `Accounts` decides what the 401 means (it is the one
 * place that drops a token), and a token it confirms again goes on by
 * itself once; refused again after that, only the person's own actions
 * use it, or a server that disagrees with itself would loop. `Messages`
 * (the send queue) and `Attachments` (uploads, and removing what is not
 * sent) follow it, each with its own refused tokens. Pure functions.
 */

/**
 * What a service that calls the server by itself remembers of tokens the
 * server answered 401 for, beyond the refused tokens themselves, which
 * nothing uses again by itself (`Messages`' send queue keeps them in
 * `messagesState.ts`, `Attachments` beside its uploads). Kept per token,
 * so two accounts refused at once never mix:
 *
 * - `beingChecked`: refused tokens seen leaving `signed-in` since (that is
 *   `Accounts` checking them with the server). Once one is `signed-in`
 *   again, the server confirmed it, and it may send by itself again.
 * - `resumed`: the tokens that went on by themselves so once.
 * - `doubted`: of those, the ones refused again since: the server
 *   disagrees with itself, so only the person's actions send with them
 *   (and ask `Accounts` to check), or it would loop.
 *
 * A call with a token that succeeds for the session the account holds
 * forgets all of it for that token ({@link tokenWorked}).
 */
export interface TokenDoubts {
  readonly beingChecked: ReadonlySet<string>;
  readonly resumed: ReadonlySet<string>;
  readonly doubted: ReadonlySet<string>;
}

export const noTokenDoubts: TokenDoubts = {
  beingChecked: new Set(),
  resumed: new Set(),
  doubted: new Set(),
};

/**
 * After the accounts changed: each of the `refused` tokens that is not
 * among the signed-in sessions' tokens (`signedIn`) is being checked;
 * one being checked that is back among them was confirmed, and goes on
 * by itself, once (`confirmed`, for `confirmToken`). A token that is not
 * refused any more is not being checked either.
 */
export const followRefusals = (
  doubts: TokenDoubts,
  refused: ReadonlySet<string>,
  signedIn: ReadonlySet<string>,
): { readonly doubts: TokenDoubts; readonly confirmed: ReadonlyArray<string> } => {
  const beingChecked = new Set<string>();
  const resumed = new Set(doubts.resumed);
  const confirmed: Array<string> = [];
  for (const token of refused) {
    if (!signedIn.has(token)) {
      beingChecked.add(token);
    } else if (doubts.beingChecked.has(token) && !resumed.has(token)) {
      resumed.add(token);
      confirmed.push(token);
    }
  }
  return { doubts: { beingChecked, resumed, doubted: doubts.doubted }, confirmed };
};

/**
 * A send with `token` was answered 401. Returns whether the token is
 * doubted now: it went on by itself once after `Accounts` confirmed it,
 * and the server refuses it again.
 */
export const refusedOnSend = (
  doubts: TokenDoubts,
  token: string,
): { readonly doubts: TokenDoubts; readonly doubted: boolean } => {
  if (!doubts.resumed.has(token)) {
    return { doubts, doubted: false };
  }
  return { doubts: { ...doubts, doubted: new Set(doubts.doubted).add(token) }, doubted: true };
};

/**
 * A send with `token` succeeded, for the session its account holds: it is
 * not being checked, resumed or doubted any more, so sending with it goes
 * on by itself, and a later 401 is handled as the first. Returns `doubts`
 * itself when nothing changed.
 */
export const tokenWorked = (doubts: TokenDoubts, token: string): TokenDoubts => {
  if (!doubts.beingChecked.has(token) && !doubts.resumed.has(token) && !doubts.doubted.has(token)) {
    return doubts;
  }
  const without = (tokens: ReadonlySet<string>) => {
    const left = new Set(tokens);
    left.delete(token);
    return left;
  };
  return {
    beingChecked: without(doubts.beingChecked),
    resumed: without(doubts.resumed),
    doubted: without(doubts.doubted),
  };
};
