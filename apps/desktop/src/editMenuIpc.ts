/**
 * The IPC of the Edit menu, apart from `ipc.ts` (which spreads these names
 * into `IpcChannel` and whose `ZekeApi` extends {@link EditMenuZekeApi}).
 *
 * macOS sends the menu's Undo, Redo, Delete and Select All straight to the
 * page, where Chromium acts on them only in a text field and tells the page
 * nothing. While a whiteboard's canvas has the focus the window says which
 * of them it answers itself, and the menu sends it those instead. Cut, Copy
 * and Paste need none of this: the page hears them as clipboard events.
 */
export const editCommands = ["undo", "redo", "delete", "selectAll"] as const;

export type EditCommand = (typeof editCommands)[number];

export const EditMenuIpcChannel = {
  /** Window to main, without an answer: the commands the window answers itself now. */
  takeEditCommands: "edit-menu:take",
  /** Main to window: one of them was chosen. */
  editCommand: "edit-menu:command",
} as const;

export interface EditMenuZekeApi {
  /** Has the Edit menu send `commands` to the window until told otherwise; none by default. */
  takeEditCommands(commands: ReadonlyArray<EditCommand>): void;
  /** Calls `listener` with each command taken as it is chosen; returns a function that stops it. */
  onEditCommand(listener: (command: EditCommand) => void): () => void;
}
