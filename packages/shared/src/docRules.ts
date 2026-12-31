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

/**
 * The kinds of collaborative document (`docs.kind`): prose docs, slide decks
 * and spreadsheets, matching the Studio names, and whiteboards. The `docs`
 * CHECK constraint spells out the same list; change both together.
 */
export const docKinds = ["doc", "slides", "sheets", "whiteboard"] as const;

export type DocKind = (typeof docKinds)[number];

/** What people call a document of `kind` in sentences: "doc", "deck", "sheet" or "whiteboard". */
export type DocKindNoun = "doc" | "deck" | "sheet" | "whiteboard";

const docKindNouns: Readonly<Record<DocKind, DocKindNoun>> = {
  doc: "doc",
  slides: "deck",
  sheets: "sheet",
  whiteboard: "whiteboard",
};

export const docKindNounOf = (kind: DocKind): DocKindNoun => docKindNouns[kind];

/**
 * The query parameter a client names the kinds it can open with, as a
 * comma-separated list (`?kinds=doc,slides,sheets`), on every route that
 * lists, searches or opens docs, the doc room's included. A client that
 * leaves it out is an older desktop build or the mobile app, which open
 * prose docs only ({@link olderClientDocKinds}).
 */
export const docKindsQueryName = "kinds";

/** What a client that does not name its kinds can open: prose docs only. */
export const olderClientDocKinds: ReadonlyArray<DocKind> = ["doc"];

/** Whether `value` names a kind this code knows ({@link docKinds}). */
export const isDocKind = (value: string): value is DocKind =>
  (docKinds as ReadonlyArray<string>).includes(value);

/**
 * The kinds a client can open, from every {@link docKindsQueryName} value
 * of its query (`URLSearchParams.getAll`): {@link olderClientDocKinds} when
 * it sent none; `undefined` when it sent the parameter more than once, or a
 * value that is empty or names a kind this server does not know, which the
 * server refuses as a bad request.
 */
export const parseDocKinds = (
  values: ReadonlyArray<string>,
): ReadonlyArray<DocKind> | undefined => {
  const [value, ...more] = values;
  if (value === undefined) {
    return olderClientDocKinds;
  }
  if (more.length > 0) {
    return undefined;
  }
  const parts = value.split(",");
  if (!parts.every(isDocKind)) {
    return undefined;
  }
  return docKinds.filter((kind) => parts.includes(kind));
};

/** `path` with the query that tells the server a client opens `kinds`. */
export const withDocKinds = (path: string, kinds: ReadonlyArray<DocKind>) =>
  `${path}${path.includes("?") ? "&" : "?"}${docKindsQueryName}=${kinds.join(",")}`;

const rankOf = (role: DocAccessRole) => docAccessRoles.indexOf(role);

/** Whether `role` may change the doc's text and title. */
export const canEditWithDocRole = (role: DocAccessRole) => role === "edit";

/**
 * Whether the doc is in the person's Personal: in no Space, and their own. One that somebody
 * shared with them is not, whatever their role on it.
 */
export const isPersonalDoc = (doc: {
  readonly spaceId: string | null;
  readonly isOwner: boolean;
}): boolean => doc.spaceId === null && doc.isOwner;

/** Whether `role` may comment on the doc. Editors may too. */
export const canCommentWithDocRole = (role: DocAccessRole) => rankOf(role) >= rankOf("comment");

/**
 * Whether a document may have its own access list (shared with a person or
 * a channel): only prose docs (`kind === "doc"`) outside a Space
 * (`spaceId === null`). A deck, sheet or whiteboard outside a Space stays private to its
 * owner; inside a Space, the Space's members have it instead. The same
 * documents may have a public link.
 */
export const canHaveDocAccessList = (doc: {
  readonly kind: DocKind;
  readonly spaceId: string | null;
}) => doc.kind === "doc" && doc.spaceId === null;

/**
 * The longest title, in characters (Unicode code points, as Postgres'
 * `char_length` counts them).
 */
export const docTitleMaxLength = 200;

/** The longest folder name, in characters, as {@link docTitleMaxLength}. */
export const docFolderNameMaxLength = 100;

/** The longest Space name, in characters, as {@link docTitleMaxLength}. */
export const spaceNameMaxLength = 100;

/** The longest Space description, in characters, as {@link docTitleMaxLength}. */
export const spaceDescriptionMaxLength = 500;

/**
 * The newest stored document format this code reads and writes. A client
 * that meets a higher one than it knows opens the doc read-only. Version 2
 * added the image and link preview blocks (`docImage`, `docLinkPreview` in
 * `@zeke/doc-format`), and version 3 added editable tables (`table`,
 * `tableRow`, `tableHeader`, `tableCell`).
 */
export const docFormatVersion = 3;

/**
 * The stored format a new doc starts with (the `docs.format_version`
 * default): the oldest, so an app that knows only version 1 still edits a
 * doc until it holds media or tables. A doc rises to
 * {@link docMediaFormatVersion} when media is added and to
 * {@link docTableFormatVersion} when a table is added.
 */
export const docStartFormatVersion = 1;

/**
 * The stored format a doc needs once it holds an image or a link preview
 * block: the server raises a doc's `format_version` to at least this when
 * the first one is added (`createDocImage`, `attachDocLinkPreview` in
 * `packages/db`), so an app that knows only {@link docStartFormatVersion}
 * opens it read-only rather than dropping blocks it cannot draw.
 */
export const docMediaFormatVersion = 2;

/**
 * The stored format a doc needs once it holds a table: the doc room raises
 * its stored format to at least this before relaying any table update, and
 * the projection raises `docs.format_version` to match, so an app that knows
 * only version 1 or 2 turns read-only rather than stripping the table.
 */
export const docTableFormatVersion = 3;

/**
 * The newest stored format of each kind this code reads and writes. A
 * deck's first layout (`deckYjsLayout.ts` in `@zeke/doc-format`), a
 * workbook's (`workbookYjsLayout.ts`) and a whiteboard's
 * (`whiteboardYjsLayout.ts`) are {@link docStartFormatVersion};
 * a client that meets a higher one than it knows for the kind opens it
 * read-only.
 */
export const docKindFormatVersions: Readonly<Record<DocKind, number>> = {
  doc: docFormatVersion,
  slides: docStartFormatVersion,
  sheets: docStartFormatVersion,
  whiteboard: docStartFormatVersion,
};

/** The newest stored format of `kind` this code knows ({@link docKindFormatVersions}). */
export const newestDocFormatVersionOf = (kind: DocKind): number => docKindFormatVersions[kind];

/**
 * The stored format a doc of `kind` needs once it holds an image: a prose
 * doc rises to {@link docMediaFormatVersion}. Every other kind's first
 * layout ({@link docStartFormatVersion}) stays as it is: a deck's and a
 * whiteboard's hold pictures already, and only apps that open that kind are sent one.
 */
export const docImageFormatVersionOf = (kind: DocKind): number =>
  kind === "doc" ? docMediaFormatVersion : docStartFormatVersion;

/**
 * Whether a doc of `kind` lists link previews: only a prose doc has
 * preview blocks. Listing one raises a doc to {@link docMediaFormatVersion},
 * past what a deck or workbook layout knows, which would leave it read-only.
 */
export const docKindListsLinkPreviews = (kind: DocKind): boolean => kind === "doc";

/**
 * The shortest time between two versions the server keeps of one doc, in
 * milliseconds: a change projected sooner after the newest version replaces
 * it with a new version (a new id, the same number), so it keeps the end
 * state of an editing burst and never changes a version's bytes under its id.
 */
export const docVersionMinIntervalMs = 60_000;

/** The most versions kept of one doc; keeping one more drops the oldest. */
export const docMaxVersionsPerDoc = 100;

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
  "image",
  "linkPreview",
  "table",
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
export const isStorableDocText = (text: string): boolean => {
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
  if (!isStorableDocText(title)) {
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
  if (!isStorableDocText(name)) {
    return null;
  }
  const trimmed = name.trim();
  const length = characterCount(trimmed);
  return length >= 1 && length <= docFolderNameMaxLength ? trimmed : null;
};

/**
 * A Space name as it is stored: trimmed, 1 to {@link spaceNameMaxLength}
 * characters, storable as a title is; `null` for any other.
 */
export const normalizeSpaceName = (name: string): string | null => {
  if (!isStorableDocText(name)) {
    return null;
  }
  const trimmed = name.trim();
  const length = characterCount(trimmed);
  return length >= 1 && length <= spaceNameMaxLength ? trimmed : null;
};

/**
 * A Space description as it is stored: trimmed, with an empty one (or
 * `null`) stored as `null`; `undefined` when it is longer than
 * {@link spaceDescriptionMaxLength} or not storable as a title is.
 */
export const normalizeSpaceDescription = (
  description: string | null,
): string | null | undefined => {
  if (description === null) {
    return null;
  }
  if (!isStorableDocText(description)) {
    return undefined;
  }
  const trimmed = description.trim();
  if (trimmed === "") {
    return null;
  }
  return characterCount(trimmed) <= spaceDescriptionMaxLength ? trimmed : undefined;
};

/**
 * The longest comment or reply, in characters (Unicode code points, as
 * Postgres' `char_length` counts them), once trimmed. The `doc_comments`
 * and `doc_comment_replies` CHECK constraints use the same value.
 */
export const docCommentBodyMaxLength = 4000;

/** The longest quote of the commented text a comment keeps, in characters, once trimmed. */
export const docCommentQuoteMaxLength = 500;

/**
 * The most bytes each end of a comment's anchor may have: one encoded Yjs
 * relative position, a few dozen bytes in practice.
 */
export const docCommentAnchorMaxBytes = 512;

/** The most people one comment or reply may mention; any more are dropped. */
export const docCommentMaxMentions = 50;

/**
 * The most comments one doc may have, open and resolved. Each anchored one
 * adds a mark to the doc's Yjs copy, so this also bounds what commenters
 * can add to it.
 */
export const docMaxCommentsPerDoc = 1000;

/**
 * A comment or reply body as it is stored: trimmed, 1 to
 * {@link docCommentBodyMaxLength} characters, storable as a title is;
 * `null` for any other.
 */
export const normalizeDocCommentBody = (body: string): string | null => {
  if (!isStorableDocText(body)) {
    return null;
  }
  const trimmed = body.trim();
  const length = characterCount(trimmed);
  return length >= 1 && length <= docCommentBodyMaxLength ? trimmed : null;
};

/**
 * The commented text cut to a quote that fits: trimmed, then its first
 * {@link docCommentQuoteMaxLength} characters (Unicode code points, so a
 * pair is never split), so a long selection keeps its start rather than
 * losing the quote.
 */
export const truncateDocCommentQuote = (quote: string): string => {
  const trimmed = quote.trim();
  return characterCount(trimmed) <= docCommentQuoteMaxLength
    ? trimmed
    : Array.from(trimmed).slice(0, docCommentQuoteMaxLength).join("").trimEnd();
};

/**
 * A comment's quote as it is stored: trimmed, at most
 * {@link docCommentQuoteMaxLength} characters (an empty quote is allowed);
 * `null` for any other.
 */
export const normalizeDocCommentQuote = (quote: string): string | null => {
  if (!isStorableDocText(quote)) {
    return null;
  }
  const trimmed = quote.trim();
  return characterCount(trimmed) <= docCommentQuoteMaxLength ? trimmed : null;
};

/**
 * The longest block id a comment may target or a block atom may carry, in
 * characters. A block's id is its permanent `blockId` from
 * `@zeke/doc-format` (`crypto.randomUUID()`, 36 characters); the bound
 * leaves room without letting a request store an essay. (The readable
 * copy keeps any id up to its own, larger, `docBlockIdMaxLength`.)
 */
export const docTargetBlockIdMaxLength = 64;

/**
 * The shape of a block id a comment may target, or a block atom may
 * carry: letters, digits, `_` and `-` only. The `unassigned:<position>`
 * stand-ins of the readable copy (`doc_blocks`) never match, so a comment
 * never targets a block that has no id of its own. The `doc_comments`
 * CHECK constraint spells out the same pattern.
 */
export const docBlockIdPattern = new RegExp(`^[A-Za-z0-9_-]{1,${docTargetBlockIdMaxLength}}$`);

/** Whether `blockId` has the shape of {@link docBlockIdPattern}. */
export const isValidDocBlockId = (blockId: string): boolean => docBlockIdPattern.test(blockId);

/**
 * Why a new comment's target cannot be stored, or `undefined` when it can:
 * a comment marks text (`anchor`), or a whole block such as an image
 * (`targetBlockId`, of {@link docBlockIdPattern}'s shape), or neither (the
 * doc as a whole), never both.
 */
export const docCommentTargetProblem = (input: {
  readonly anchor?: unknown;
  readonly targetBlockId?: string | null | undefined;
}): "both" | "block-id" | undefined => {
  const blockId = input.targetBlockId ?? null;
  if (blockId === null) {
    return undefined;
  }
  if (input.anchor !== undefined && input.anchor !== null) {
    return "both";
  }
  return isValidDocBlockId(blockId) ? undefined : "block-id";
};

/**
 * A public link's token: 16 random bytes as base64url with no padding,
 * 22 characters. A fresh one every time a link is turned on, so a link
 * turned off never works again.
 */
export const docPublicLinkTokenPattern = /^[A-Za-z0-9_-]{22}$/;

/** Whether `token` has the form of a public link's token; any other names no doc. */
export const isValidDocPublicLinkToken = (token: string): boolean =>
  docPublicLinkTokenPattern.test(token);

/** The path of a doc's public page, on the server's public origin. */
export const publicDocPath = (token: string) => `/p/${token}`;

/** The path of the public page's style sheet. */
export const publicDocStylePath = "/p/style.css";

/**
 * The order of named lists (Spaces, doc folders): by name in any case,
 * then by id, so two of the same name keep one order everywhere.
 */
export const byNameThenId = (
  a: { readonly name: string; readonly id: string },
  b: { readonly name: string; readonly id: string },
) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.id.localeCompare(b.id);
