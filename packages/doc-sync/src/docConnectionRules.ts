import { docReactionToClose } from "./docSyncRules.ts";

/**
 * What a doc's connection does after a try, as rules each app's connection
 * follows (the desktop's in Effect; an iPhone one would in plain
 * TypeScript), so they decide alike.
 *
 * A try opens a socket and reads it until it ends. When it never opened,
 * or the room asked to check again, the check route says why: a WebSocket's
 * error says nothing about the handshake's answer, and only the check tells
 * a lost network from a lost session (401) or a lost doc (404).
 */

/**
 * How a connection ended for good: the person lost the doc, it was
 * deleted, the server refused the account's token, or the account has no
 * signed-in session to connect with.
 */
export type DocConnectionEnd = "access-ended" | "deleted" | "session-ended" | "no-session";

/**
 * How the open part of a try ended: the socket closed with `code`, the
 * heartbeat heard nothing (`lost`), or a regular check found the session
 * refused or the person's access ended.
 */
export type DocOpenEnd =
  | { readonly kind: "closed"; readonly code: number }
  | { readonly kind: "lost" }
  | { readonly kind: "refused" }
  | { readonly kind: "access-ended" };

/** How a try ended: its socket never opened, or it opened and ended after `upMillis`. */
export type DocTryOutcome =
  | { readonly kind: "not-opened" }
  | { readonly kind: "ended"; readonly end: DocOpenEnd; readonly upMillis: number };

/** What to do after a try: stop for good, or reconnect at once or after the growing pause. */
export type DocConnectionReaction = DocConnectionEnd | "reconnect-now" | "reconnect-later";

/**
 * Why the check route refused: the token (401), the doc or its workspace
 * (404), or anything else (the network, the server).
 */
export type DocCheckFailureKind = "unauthorized" | "not-found" | "other";

/** A failed check, as what to do next. */
export const docReactionToCheckFailure = (kind: DocCheckFailureKind): DocConnectionReaction => {
  switch (kind) {
    case "unauthorized":
      return "session-ended";
    case "not-found":
      return "access-ended";
    case "other":
      return "reconnect-later";
  }
  return kind satisfies never;
};

/**
 * What to do after a try: a reaction, or first a call to the check route,
 * with why (the socket never opened, or the room asked to check again) and
 * what to do when it passes (`whenPassed`); a failed check reacts by
 * {@link docReactionToCheckFailure}.
 */
export type DocAfterTry =
  | { readonly kind: "react"; readonly reaction: DocConnectionReaction }
  | {
      readonly kind: "check";
      readonly reason: "not-opened" | "check-again";
      readonly whenPassed: "reconnect-now" | "reconnect-later";
    };

const react = (reaction: DocConnectionReaction): DocAfterTry => ({ kind: "react", reaction });

/** What to do after `outcome`. */
export const docReactionToTryOutcome = (outcome: DocTryOutcome): DocAfterTry => {
  if (outcome.kind === "not-opened") {
    // A passing check means the trouble is the network or the room: wait
    // before trying again.
    return { kind: "check", reason: "not-opened", whenPassed: "reconnect-later" };
  }
  const end = outcome.end;
  switch (end.kind) {
    case "refused":
      return react("session-ended");
    case "access-ended":
      return react("access-ended");
    case "lost":
      return react("reconnect-later");
    case "closed": {
      const reaction = docReactionToClose(end.code);
      return reaction === "check-again"
        ? { kind: "check", reason: "check-again", whenPassed: "reconnect-now" }
        : react(reaction);
    }
  }
  return end satisfies never;
};
