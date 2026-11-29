import { createContext, useContext } from "react";
import type { NamedPerson } from "./mentions.ts";

/**
 * The people the window has at hand for the channel on screen (its
 * workspace's members, the channel's or conversation's people), and
 * whether it is a channel, for what has no mentions of its own from the
 * server yet: an unsent message's tokens, and a reply's excerpt of its
 * parent. The channel page provides it (`channel-page.tsx`); rows read it.
 * A saved message shows its mentions by what the server said, never by
 * this.
 */
export interface MentionPeople {
  readonly people: ReadonlyArray<NamedPerson>;
  readonly inChannel: boolean;
}

const nobodyAtHand: MentionPeople = { people: [], inChannel: true };

export const MentionPeopleContext = createContext<MentionPeople>(nobodyAtHand);

/** The people at hand for the channel on screen (see {@link MentionPeople}). */
export const useMentionPeople = () => useContext(MentionPeopleContext);
