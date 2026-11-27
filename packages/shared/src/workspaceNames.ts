/**
 * The longest workspace name, in characters, after trimming.
 *
 * This file imports nothing, so the desktop window can use it (for the name
 * field's `maxLength`) without bundling Effect. `Workspaces.ts` checks names
 * with it.
 */
export const workspaceNameMaxLength = 80;
