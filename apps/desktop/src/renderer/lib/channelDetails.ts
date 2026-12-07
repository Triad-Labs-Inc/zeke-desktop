/**
 * The plain rules behind the channel details drawer (`channel-details-*.tsx`):
 * its tabs and how its dates read. The Members tab searches like the
 * Members page (`membersDirectory.ts`). No React here, so tests call them
 * directly.
 */

/** The drawer's tabs, in the order it shows them. */
export const channelDetailsTabs = ["members", "about", "settings"] as const;

export type ChannelDetailsTab = (typeof channelDetailsTabs)[number];

export const channelDetailsTabTitles: Readonly<Record<ChannelDetailsTab, string>> = {
  members: "Members",
  about: "About",
  settings: "Settings",
};

const createdDateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "long" });

/** A channel's creation date as the About tab says it ("November 1, 2026"), or `null`. */
export const createdDateWords = (createdAt: string | undefined) => {
  if (createdAt === undefined) {
    return null;
  }
  const date = new Date(createdAt);
  return Number.isNaN(date.getTime()) ? null : createdDateFormat.format(date);
};
