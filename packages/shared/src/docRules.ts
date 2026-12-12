/**
 * The rules for docs, in a file that imports nothing, so the desktop
 * window and the iPhone app can check a title or a folder name and
 * compare roles without bundling Effect. `packages/db/src/schema.ts` builds
 * its CHECK constraints from the same values; change both together.
 *
 * A doc with no entries on its access list is Private: only its owner has
 * it. Each entry (a person, or a named channel) gives a role, and someone
 * reached by several entries gets the highest of them (`edit` over
 * `comment` over `view`).
 */

/**
 * The roles an access list entry can give, lowest first. The `doc_access`
 * CHECK constraint spells out the same list.
 */
export const docAccessRoles = ["view", "comment", "edit"] as const;

export type DocAccessRole = (typeof docAccessRoles)[number];

const rankOf = (role: DocAccessRole) => docAccessRoles.indexOf(role);

/** Whether `role` may change the doc's text and title. */
export const canEditWithDocRole = (role: DocAccessRole) => role === "edit";

/** Whether `role` may comment on the doc. Editors may too. */
export const canCommentWithDocRole = (role: DocAccessRole) => rankOf(role) >= rankOf("comment");

/**
 * The longest title, in characters (Unicode code points, as Postgres'
 * `char_length` counts them).
 */
export const docTitleMaxLength = 200;

/** The longest folder name, in characters, as {@link docTitleMaxLength}. */
export const docFolderNameMaxLength = 100;

/**
 * The version of the stored document format a new doc starts with. A
 * client that meets a higher one than it knows opens the doc read-only.
 */
export const docFormatVersion = 1;

/**
 * The kinds of row in a doc's readable copy (`extractDocBlocks` in
 * `@zeke/doc-format`). The `doc_blocks` CHECK constraint spells out the
 * same list.
 */
export const docBlockKinds = [
  "paragraph",
  "heading1",
  "heading2",
  "heading3",
  "bulletItem",
  "orderedItem",
  "taskItem",
  "blockquote",
  "codeBlock",
  "horizontalRule",
] as const;

export type DocBlockKind = (typeof docBlockKinds)[number];

/**
 * The kinds of change in a doc's readable copy: it changed (`updated`), or
 * the shrink guard kept it (`shrink_blocked`). The `doc_changes` CHECK
 * constraint is built from this list.
 */
export const docChangeKinds = ["updated", "shrink_blocked"] as const;

export type DocChangeKind = (typeof docChangeKinds)[number];

const characterCount = (text: string) => Array.from(text).length;

/**
 * Whether Postgres can store `text` unchanged: no NUL character, which a
 * `text` column cannot hold, and no lone UTF-16 surrogate, which has no
 * UTF-8 form. The same check as `messageTextProblem` in `messageText.ts`,
 * written out so this file still imports nothing.
 */
const isStorable = (text: string): boolean => {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 0) {
      return false;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        index += 1;
        continue;
      }
      return false;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
};

/**
 * A title as it is stored: trimmed. An empty title is allowed (the apps
 * show "Untitled"); `null` when it is longer than {@link docTitleMaxLength}
 * or Postgres could not store it (a NUL or a lone surrogate).
 */
export const normalizeDocTitle = (title: string): string | null => {
  if (!isStorable(title)) {
    return null;
  }
  const trimmed = title.trim();
  return characterCount(trimmed) <= docTitleMaxLength ? trimmed : null;
};

/**
 * A folder name as it is stored: trimmed, 1 to
 * {@link docFolderNameMaxLength} characters, storable as a title is;
 * `null` for any other.
 */
export const normalizeDocFolderName = (name: string): string | null => {
  if (!isStorable(name)) {
    return null;
  }
  const trimmed = name.trim();
  const length = characterCount(trimmed);
  return length >= 1 && length <= docFolderNameMaxLength ? trimmed : null;
};
