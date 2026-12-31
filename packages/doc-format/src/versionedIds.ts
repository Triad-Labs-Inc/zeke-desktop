/** IDs as an outside agent gets them: with the version of the part it read (`spaceVersions.ts`). */

/** Of a mark (`contentMark.ts`), enough to tell two states of one part apart. */
export const versionOf = (mark: string): string => mark.slice(mark.indexOf(".") + 1);

/** `id` as a read gives it; a part not shown in full has no version. */
export const versionedId = (id: string, mark: string | null | undefined): string =>
  mark === null || mark === undefined ? id : `${id}~${versionOf(mark)}`;

// No ID of a block, slide, object or item has a "~".
const versioned = /^([^~]+)~([0-9a-z]{1,7})$/u;

export const partsOfId = (given: string) => {
  const [, id = given, version] = versioned.exec(given.trim()) ?? [];
  return { id, version };
};

/** An ID an agent gives, without its version. */
export const plainId = (given: string): string => partsOfId(given).id;
