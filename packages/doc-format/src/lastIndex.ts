/**
 * Where the last of `list` that passes `test` is; -1 for nowhere. Array's own
 * `findLastIndex` is ES2023, and this package also runs on Hermes.
 */
export const lastIndexWhere = <Each>(
  list: ReadonlyArray<Each>,
  test: (each: Each) => boolean,
): number => {
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (test(list[index]!)) return index;
  }
  return -1;
};
