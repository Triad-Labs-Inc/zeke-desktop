/**
 * A workspace's file storage: a fair-use pool its files share, in a file
 * with no Effect import, so the window reads the same numbers and words
 * without bundling Effect.
 *
 * The pool is {@link storagePoolBytesPerMember} for each owner, admin and
 * member (guests do not count), and never less than
 * {@link storagePoolMinimumBytes}. Every file of the workspace's messages
 * counts toward it, wherever it was sent (channels, direct messages,
 * notes), and so does every copy of a Slack file; an upload not sent yet
 * counts from its start, at the size it declared, so uploads started at
 * once can never overfill it. A file stops counting once its removal
 * begins (its message deleted, the upload removed, the sweep). Custom
 * emoji do not count: they are bounded on their own (`maxCustomEmoji`
 * images of at most `customEmojiMaxBytes`).
 *
 * When the pool cannot take a file, starting its upload is refused
 * (`StoragePoolFull`), and a Slack file is not copied: it stays in Slack
 * (`pool-full`), still downloadable through Zeke. The pool is not
 * advertised; owners and admins see its use in Settings › Messages.
 *
 * Sizes are decimal, as `formatFileSize` writes them: 50 GB is
 * 50,000,000,000 bytes, so "38.2 GB of 400 GB" says the numbers the
 * server compares ({@link formatStorageSize}).
 */

import { formatFileSize } from "./fileSizes.ts";

const gigabyte = 1_000_000_000;
const terabyte = 1000 * gigabyte;

/** What each owner, admin and member adds to the pool: 50 GB. */
export const storagePoolBytesPerMember = 50_000_000_000;

/** The smallest pool, whatever the members: 50 GB. */
export const storagePoolMinimumBytes = 50_000_000_000;

/**
 * The pool of a workspace of `members` owners, admins and members:
 * {@link storagePoolBytesPerMember} each, at least
 * {@link storagePoolMinimumBytes}.
 */
export const storagePoolLimit = (members: number): number =>
  Math.max(storagePoolMinimumBytes, storagePoolBytesPerMember * Math.max(0, members));

/**
 * The address the storage-full line's "contact Zeke" opens: the one
 * address the main process opens a `mailto:` link to.
 */
export const storagePoolContactAddress = "founders@triadlabs.ai";

/** The `mailto:` link of {@link storagePoolContactAddress}. */
export const storagePoolContactLink = `mailto:${storagePoolContactAddress}`;

/**
 * What the server answers a start the pool cannot take, and the words
 * the window shows under the message box (where "contact Zeke" is a
 * link): "Fernhill has used its file storage. Delete old files or ask an
 * admin to contact Zeke."
 */
export const storagePoolFullSentence = (workspaceName: string) => {
  const parts = storagePoolFullParts(workspaceName);
  return `${parts.before}${parts.link}${parts.after}`;
};

/**
 * {@link storagePoolFullSentence} in its three parts, so the window draws
 * `link` ("contact Zeke") as the button that opens the mail: the words
 * live once, here, and the sentence is these parts joined.
 */
export const storagePoolFullParts = (workspaceName: string) => ({
  before: `${workspaceName} has used its file storage. Delete old files or ask an admin to `,
  link: "contact Zeke",
  after: ".",
});

/**
 * A storage total as people read it: below 1 GB as a file's size
 * (`formatFileSize`), then GB and TB with one decimal under 100 ("38.2 GB",
 * "1.5 TB") and none from 100 up ("400 GB"), never "38.0". A total that
 * rounds to 1,000 GB reads "1 TB".
 */
export const formatStorageSize = (bytes: number): string => {
  if (bytes < gigabyte) {
    return formatFileSize(bytes);
  }
  const inTerabytes = Math.round(bytes / gigabyte) >= 1000;
  const value = inTerabytes ? bytes / terabyte : bytes / gigabyte;
  const amount = value >= 99.95 ? String(Math.round(value)) : String(Math.round(value * 10) / 10);
  return `${amount} ${inTerabytes ? "TB" : "GB"}`;
};
