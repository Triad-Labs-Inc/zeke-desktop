import { studioUntitledChatTitle } from "@zeke/shared/studioTitles";

/** A thread's title as the window shows it, which is also what a search looks through. */
export const studioThreadTitle = (chat: { readonly title: string }): string =>
  chat.title.trim().length > 0 ? chat.title : studioUntitledChatTitle;

/** Whether a thread's title has `text` in it, whatever the case; no text is in every title. */
export const studioTitleHas = (chat: { readonly title: string }, text: string): boolean =>
  studioThreadTitle(chat).toLocaleLowerCase().includes(text.trim().toLocaleLowerCase());
