import { fileKinds, type FileKind } from "@zeke/shared/messageFileRules";

/**
 * A message's files as the window carries them to a row: one plain string,
 * so a memoised row can take it as a prop and compare it by value, as it
 * takes its mentions (`mentionsKeyOf` in `mentions.ts`), and read back in
 * the row. Plain values only, never bytes; downloading and previews are
 * not drawn yet.
 */

/** One file of a message, as `MessageFileView` holds it. */
export interface MessageFileValues {
  readonly id: string;
  readonly name: string;
  readonly size: number;
  readonly kind: FileKind | null;
  readonly width: number | null;
  readonly height: number | null;
  readonly hasPreview: boolean;
}

/** `files` as one string, `null` for none: the JSON of their values in order. */
export const filesKeyOf = (files: ReadonlyArray<MessageFileValues> | undefined): string | null =>
  files === undefined || files.length === 0
    ? null
    : JSON.stringify(
        files.map((file) => [
          file.id,
          file.name,
          file.size,
          file.kind,
          file.width,
          file.height,
          file.hasPreview,
        ]),
      );

const isKind = (value: unknown): value is FileKind | null =>
  value === null || (fileKinds as ReadonlyArray<unknown>).includes(value);

const isSide = (value: unknown): value is number | null =>
  value === null || typeof value === "number";

/** {@link filesKeyOf}'s string read back; none for `null` or a string that does not read. */
export const filesOfKey = (key: string | null): ReadonlyArray<MessageFileValues> => {
  if (key === null) {
    return [];
  }
  const value: unknown = JSON.parse(key);
  if (!Array.isArray(value)) {
    return [];
  }
  const files: Array<MessageFileValues> = [];
  for (const entry of value) {
    if (!Array.isArray(entry)) {
      return [];
    }
    const [id, name, size, kind, width, height, hasPreview] = entry as ReadonlyArray<unknown>;
    if (
      typeof id !== "string" ||
      typeof name !== "string" ||
      typeof size !== "number" ||
      !isKind(kind) ||
      !isSide(width) ||
      !isSide(height) ||
      typeof hasPreview !== "boolean"
    ) {
      return [];
    }
    files.push({ id, name, size, kind, width, height, hasPreview });
  }
  return files;
};
