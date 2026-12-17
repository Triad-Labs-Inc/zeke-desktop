/**
 * The chart parts of an exported `.pptx`, in the order they were added.
 * PptxGenJS numbers charts with a counter shared by every export in the
 * process, so the first chart of an export is not always `chart1.xml`.
 */
export const chartEntriesInOrder = (entryNames: Iterable<string>): ReadonlyArray<string> =>
  [...entryNames]
    .map((name) => ({ name, number: /^ppt\/charts\/chart(\d+)\.xml$/.exec(name)?.[1] }))
    .filter((entry) => entry.number !== undefined)
    .toSorted((a, b) => Number(a.number) - Number(b.number))
    .map((entry) => entry.name);
