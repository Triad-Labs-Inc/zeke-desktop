/**
 * The longest workspace name after trimming, as JavaScript string length:
 * UTF-16 code units, so an emoji counts as two or more. The window's
 * `maxLength` on the name field counts the same way, so it never lets
 * through a name the server refuses for its length.
 *
 * This file imports nothing, so the desktop window can use it (for the name
 * field's `maxLength`) without bundling Effect. `Workspaces.ts` checks names
 * with it.
 */
export const workspaceNameMaxLength = 80;
