/**
 * A place of a workspace the main process asks the window to show: a doc whose link was clicked, or
 * the Studio thread a notification is about. The workspace is selected already. The window opens
 * the place as a press of it there does, so a doc the person may not open shows what it always does.
 */
export interface OpenedPlace {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly place:
    | { readonly kind: "doc"; readonly docId: string }
    | { readonly kind: "thread"; readonly chatId: string };
}
