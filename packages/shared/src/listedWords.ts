/** "a", "a and b", "a, b and c"; empty for none. */
export const listedWords = (parts: ReadonlyArray<string>): string =>
  parts.length < 2
    ? (parts[0] ?? "")
    : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
