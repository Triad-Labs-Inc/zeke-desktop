import type { AddedFile } from "../../addedFilesIpc.ts";
import { type DocPlace, sameHome, samePlace } from "./arrangedPlaces.ts";

/**
 * The files added to Spaces as the lists show them, plain and pure: a row
 * from the moment of the drop until its document is in the list, then where
 * the document came from, and one line for those that were not added
 * (board 13).
 */

/** The files on their way into `place` whose documents the list does not have yet. */
export const filesOnTheWay = (files: ReadonlyArray<AddedFile>, place: DocPlace) =>
  files.filter(
    (file) => file.status === "adding" && file.docId === null && samePlace(file.place, place),
  );

/** The files on their way into any place of the home `place` is in. */
export const filesOnTheWayHome = (files: ReadonlyArray<AddedFile>, place: DocPlace) =>
  files.filter(
    (file) => file.status === "adding" && file.docId === null && sameHome(file.place, place),
  );

/** Those of `files` a home shows under one of its tabs: every kind, or its own. */
export const filesOfTab = (files: ReadonlyArray<AddedFile>, tab: string) =>
  tab === "all" ? files : files.filter((file) => file.kind === tab);

/** Those of the home `place` is in that were not added. */
export const filesNotAdded = (files: ReadonlyArray<AddedFile>, place: DocPlace) =>
  files.filter((file) => file.status === "not-added" && sameHome(file.place, place));

/** "Adding…", then "from overview.docx", for a document made from a file; `null` for any other. */
export function fromFileWords(files: ReadonlyArray<AddedFile>, docId: string): string | null {
  const file = files.find((each) => each.docId === docId);
  if (file === undefined) return null;
  return file.status === "adding" ? "Adding…" : `from ${file.fileName}`;
}

/**
 * `rows` with each file on its way right after the row it goes after, or on
 * top: those after the same one keep the order they were dropped in.
 */
export function withFilesOnTheWay<Row extends { readonly id: string }>(
  rows: ReadonlyArray<Row>,
  files: ReadonlyArray<AddedFile>,
): ReadonlyArray<{ readonly row: Row } | { readonly file: AddedFile }> {
  const known = new Set(rows.map((row) => row.id));
  const on = (id: string | null) =>
    files.flatMap((file) => {
      const after = file.after !== null && known.has(file.after.id) ? file.after.id : null;
      return after === id ? [{ file }] : [];
    });
  return [...on(null), ...rows.flatMap((row) => [{ row }, ...on(row.id)])];
}

/** The most names, and reasons, one line gives before it only counts. */
const mostNamed = 3;

const listed = (names: ReadonlyArray<string>) =>
  names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/** What the line says of the files not added: how many, then why, naming each while they are few. */
export function notAddedWords(files: ReadonlyArray<AddedFile>): {
  readonly count: string;
  readonly why: string;
} {
  const unsupported = files.filter((file) => file.isUnsupported).map((file) => file.fileName);
  const named = unsupported.slice(0, mostNamed);
  const more = unsupported.length - named.length;
  const reasons = [
    ...(named.length === 0
      ? []
      : [`Spaces can't open ${listed(more === 0 ? named : [...named, `${more} more`])} yet.`]),
    ...new Set(files.flatMap((file) => (file.isUnsupported || file.why === null ? [] : file.why))),
  ];
  const said = reasons.slice(0, mostNamed);
  const unsaid = reasons.length - said.length;
  return {
    count: files.length === 1 ? "1 file wasn't added." : `${files.length} files weren't added.`,
    why: [...said, ...(unsaid === 0 ? [] : [`And ${unsaid} more.`])].join(" "),
  };
}

/** The files that could not be added, but for those of the home on screen, which says it itself. */
export const filesNotAddedElsewhere = (
  files: ReadonlyArray<AddedFile>,
  shownHome: DocPlace | null,
): ReadonlyArray<AddedFile> =>
  files.filter(
    (file) =>
      file.status === "not-added" && (shownHome === null || !sameHome(file.place, shownHome)),
  );
