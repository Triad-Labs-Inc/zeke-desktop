import type { StudioChat } from "@zeke/shared";
import type { StudioSettledChatsView } from "../../studioIpc.ts";
import { studioTitleHas } from "../../studio/threadTitles.ts";
import type { StudioStoreState } from "./studioStoreTypes.ts";

/** How many settled threads the drawer reads at first, and again with each Show more. */
export const studioSettledPage = 500;

/**
 * Whether a thread is settled: there to read, with nothing going on in it until it is
 * reopened. The one rule for everything on its page. The window lists every active
 * thread, so a listed one is not settled, whatever was read of it before.
 */
export const isStudioThreadSettled = (
  {
    chats,
    chatPages,
    settledChats,
  }: Pick<StudioStoreState, "chats" | "chatPages" | "settledChats">,
  chatId: string | null,
): boolean => {
  if (chatId === null) return false;
  const known =
    chatPages[chatId]?.chat ?? settledChats?.find((settled) => settled.chatId === chatId);
  return known?.status === "archived" && !chats.some(({ chat }) => chat.chatId === chatId);
};

const newestFirst = (a: StudioChat, b: StudioChat): number =>
  b.updatedAt.localeCompare(a.updatedAt) || a.chatId.localeCompare(b.chatId);

/** The settled threads the window has read that belong in `view`. */
export const studioSettledIn = (
  chats: ReadonlyArray<StudioChat>,
  { projectId = null, text = "" }: StudioSettledChatsView,
): ReadonlyArray<StudioChat> =>
  chats.filter(
    (chat) => (projectId === null || chat.projectId === projectId) && studioTitleHas(chat, text),
  );

/**
 * The settled threads the window knows after reading `view`. The answer
 * replaces what was known as far down as it reaches; what lies outside of it
 * stays, so reading one project never forgets another's.
 */
export const withSettledRead = (
  known: ReadonlyArray<StudioChat>,
  read: ReadonlyArray<StudioChat>,
  view: StudioSettledChatsView,
  hasMore: boolean,
): ReadonlyArray<StudioChat> => {
  const last = hasMore ? read.at(-1) : undefined;
  const replaced = new Set(read.map(({ chatId }) => chatId));
  for (const chat of studioSettledIn(known, view)) {
    if (last === undefined || newestFirst(chat, last) <= 0) {
      replaced.add(chat.chatId);
    }
  }
  return [...known.filter(({ chatId }) => !replaced.has(chatId)), ...read].toSorted(newestFirst);
};
