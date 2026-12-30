/** How long one page of a Space's deck or workbook may get, as JSON: about 6,000 tokens. */
export const spacePageLength = 24_000;

/** `parts` in pages of at most `max` in length each, or of one part that is longer. */
export const pagesOf = <Part>(
  parts: ReadonlyArray<Part>,
  lengthOf: (part: Part) => number,
  max: number,
): ReadonlyArray<ReadonlyArray<Part>> => {
  const pages: Array<Array<Part>> = [];
  let left = 0;
  for (const part of parts) {
    const length = lengthOf(part);
    const page = pages.at(-1);
    if (page === undefined || length > left) {
      pages.push([part]);
      left = max - length;
    } else {
      page.push(part);
      left -= length;
    }
  }
  return pages;
};
