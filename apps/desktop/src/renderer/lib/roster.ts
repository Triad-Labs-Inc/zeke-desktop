/** "Grace" from "Grace Hopper": the first word of a name, or the name itself. */
export const firstNameOf = (name: string) => name.trim().split(/\s+/)[0] || name;

/**
 * Who is in a channel, in words: "Priya and Maya are here.", "Priya, Maya,
 * and Alex are here.", and past three names "Priya, Maya, Alex, and 2
 * others are here.". `names` are the people the window can name, in order;
 * `total` is how many there are, which may be more (people it has not
 * loaded count among the others). `null` when there is nobody to name or
 * only one person.
 */
export function rosterLine(names: ReadonlyArray<string>, total: number): string | null {
  const count = Math.max(total, names.length);
  if (names.length === 0 || count < 2) {
    return null;
  }
  const named = names.slice(0, count > 3 ? 3 : count);
  const others = count - named.length;
  const parts = others === 0 ? named : [...named, others === 1 ? "1 other" : `${others} others`];
  const words =
    parts.length === 2
      ? `${parts[0]} and ${parts[1]}`
      : `${parts.slice(0, -1).join(", ")}, and ${parts.at(-1)}`;
  return `${words} are here.`;
}
