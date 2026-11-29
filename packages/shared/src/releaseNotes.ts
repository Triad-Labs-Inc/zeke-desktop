/**
 * The release notes of one version, as written in
 * `release-notes/<version>.md` at the repository root, and the one place
 * their format is described. The release scripts refuse a release whose
 * notes do not read (`apps/desktop/scripts/release-notes.ts`), the
 * desktop app bundles them, and the published `release-notes.json`
 * (`PublishedReleaseNotes.ts`) holds the same fields under the same
 * limits.
 *
 * The format is tiny and read strictly, so the notes are plain text for
 * people and never need a Markdown renderer:
 *
 * ```md
 * The headline, one line of plain text.
 *
 * - A change, one line of plain text.
 * - Another change.
 *
 * ## Fixed
 *
 * - A fix, one line of plain text.
 * ```
 *
 * - Line 1 is the headline: 1 to 120 characters, starting with neither
 *   `#`, `-` nor a space.
 * - Line 2 is empty.
 * - Then 1 to 12 bullets, each one line: `- ` and 1 to 200 characters.
 * - Optionally an empty line, the line `## Fixed`, an empty line, and 1
 *   to 12 bullets of the same form.
 * - The file ends with one newline. LF line ends only; no other heading,
 *   no nested bullet, no empty line inside a list, no space at the end of
 *   a line.
 * - The text holds no `<`, `>` or `](` (no HTML, link or image), and no
 *   control character. Backticks and asterisks are plain characters: the
 *   notes are always shown as text.
 *
 * This file imports nothing, so the window, the release scripts and the
 * main process can use it without bundling Effect.
 */

/** The most characters of a headline. */
export const releaseHeadlineMaxLength = 120;

/** The most characters of one bullet, after its `- `. */
export const releaseBulletMaxLength = 200;

/** The most bullets in one list: the changes, or the fixes. */
export const releaseBulletsMax = 12;

/** The heading of the optional list of fixes. */
export const releaseFixedHeading = "## Fixed";

/** The notes of one version. */
export interface ReleaseNotes {
  readonly headline: string;
  readonly changes: ReadonlyArray<string>;
  readonly fixed: ReadonlyArray<string>;
}

/** The notes, or why they do not read, as a sentence that names the line. */
export type ReleaseNotesReading =
  | { readonly ok: true; readonly notes: ReleaseNotes }
  | { readonly ok: false; readonly refusal: string };

/**
 * Control characters, and the characters that reorder or break text
 * without showing (line and paragraph separators, bidirectional
 * overrides and isolates).
 */
const invisibleCharacter = /[\p{Cc}\u2028\u2029\u202A-\u202E\u2066-\u2069]/u;

/**
 * Why `text` is not one line of plain text of at most `max` characters,
 * or `undefined` when it is. Shared by the headline and the bullets, here
 * and in the published notes' Schema.
 */
const plainTextProblem = (text: string, max: number): string | undefined => {
  if (text.length === 0) {
    return "is empty";
  }
  if (text.length > max) {
    return `is longer than ${max} characters`;
  }
  if (invisibleCharacter.test(text)) {
    return "holds a control character";
  }
  if (/^\s/u.test(text) || /\s$/u.test(text)) {
    return "starts or ends with a space";
  }
  if (text.includes("<") || text.includes(">")) {
    return "holds < or >; release notes are plain text, with no HTML";
  }
  if (text.includes("](")) {
    return "holds ](; release notes are plain text, with no links or images";
  }
  return undefined;
};

/** Why `text` is not a headline, or `undefined` when it is. */
export const releaseHeadlineProblem = (text: string): string | undefined => {
  if (text.startsWith("#") || text.startsWith("-")) {
    return "starts with # or -; the headline is plain text";
  }
  return plainTextProblem(text, releaseHeadlineMaxLength);
};

/** Why `text`, a bullet without its `- `, is not a bullet's text, or `undefined` when it is. */
export const releaseBulletProblem = (text: string): string | undefined =>
  plainTextProblem(text, releaseBulletMaxLength);

const refused = (lineNumber: number, problem: string): ReleaseNotesReading => ({
  ok: false,
  refusal: `Line ${lineNumber} ${problem}.`,
});

/**
 * Reads the bullets from line index `start` of `lines` up to the first
 * line that is not a bullet: their texts and the index after them, or a
 * refusal.
 */
const readBullets = (
  lines: ReadonlyArray<string>,
  start: number,
):
  | { readonly ok: true; readonly bullets: ReadonlyArray<string>; readonly next: number }
  | { readonly ok: false; readonly refusal: string } => {
  const bullets: Array<string> = [];
  let index = start;
  while (index < lines.length && (lines[index] ?? "").startsWith("- ")) {
    const text = (lines[index] ?? "").slice(2);
    const problem = releaseBulletProblem(text);
    if (problem !== undefined) {
      return { ok: false, refusal: `Line ${index + 1}: the bullet ${problem}.` };
    }
    bullets.push(text);
    index += 1;
  }
  if (bullets.length === 0) {
    return {
      ok: false,
      refusal: `Line ${start + 1} must be a bullet: "- " and one line of text.`,
    };
  }
  if (bullets.length > releaseBulletsMax) {
    return {
      ok: false,
      refusal: `Line ${start + releaseBulletsMax + 1}: a list holds at most ${releaseBulletsMax} bullets.`,
    };
  }
  return { ok: true, bullets, next: index };
};

/** Reads the text of one notes file in the format at the top of this file. */
export const parseReleaseNotes = (text: string): ReleaseNotesReading => {
  const carriageReturn = text.indexOf("\r");
  if (carriageReturn !== -1) {
    const lineNumber = text.slice(0, carriageReturn).split("\n").length;
    return refused(lineNumber, "ends with a carriage return; use LF line ends only");
  }
  if (!text.endsWith("\n")) {
    return { ok: false, refusal: "The file must end with one newline." };
  }
  const lines = text.slice(0, -1).split("\n");
  if (lines.at(-1) === "") {
    return { ok: false, refusal: "The file must end with one newline, not an empty line." };
  }
  const headline = lines[0] ?? "";
  const headlineProblem = releaseHeadlineProblem(headline);
  if (headlineProblem !== undefined) {
    return refused(1, `(the headline) ${headlineProblem}`);
  }
  if (lines.length < 2 || lines[1] !== "") {
    return refused(2, "must be empty, after the headline");
  }
  const changes = readBullets(lines, 2);
  if (!changes.ok) {
    return changes;
  }
  if (changes.next === lines.length) {
    return { ok: true, notes: { headline, changes: changes.bullets, fixed: [] } };
  }
  const blank = changes.next;
  if (lines[blank] !== "") {
    return refused(blank + 1, 'must be a bullet, or the empty line before "## Fixed"');
  }
  if (lines[blank + 1] !== releaseFixedHeading) {
    return refused(blank + 2, `must be "${releaseFixedHeading}", the only other heading`);
  }
  if (lines[blank + 2] !== "") {
    return refused(blank + 3, `must be empty, after "${releaseFixedHeading}"`);
  }
  const fixed = readBullets(lines, blank + 3);
  if (!fixed.ok) {
    return fixed;
  }
  if (fixed.next !== lines.length) {
    return refused(fixed.next + 1, "must be a bullet; nothing follows the fixes");
  }
  return { ok: true, notes: { headline, changes: changes.bullets, fixed: fixed.bullets } };
};

/** The three numbers of a release version. */
const versionParts = (version: string) => version.split(".").map(Number);

/**
 * Orders two release versions (`isReleaseVersion` in
 * `desktopDownloads.ts`, plain `X.Y.Z`): negative when `a` is lower, 0
 * when equal, positive when higher.
 */
export const compareReleaseVersions = (a: string, b: string): number => {
  const [aParts, bParts] = [versionParts(a), versionParts(b)];
  for (let index = 0; index < 3; index++) {
    const difference = (aParts[index] ?? 0) - (bParts[index] ?? 0);
    if (difference !== 0) {
      return difference;
    }
  }
  return 0;
};
