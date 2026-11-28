/**
 * The line under the text box that says who is typing, from their names:
 * "Ada is typing…", "Ada and Grace are typing…", and from three people on
 * "Several people are typing…". A name the window does not know is
 * `undefined`. `null` when nobody is typing.
 */
export function typingLine(names: ReadonlyArray<string | undefined>): string | null {
  const [first, second] = names;
  if (names.length === 0) {
    return null;
  }
  if (names.length === 1) {
    return `${first ?? "Someone"} is typing…`;
  }
  if (names.length === 2) {
    return first !== undefined && second !== undefined
      ? `${first} and ${second} are typing…`
      : "Two people are typing…";
  }
  return "Several people are typing…";
}

/** Someone the window knows by name, from wherever it has them. */
export interface NamedPerson {
  readonly userId: string;
  readonly name: string;
}

/**
 * The name of each of `userIds`, from the first of `sources` that knows
 * them (the workspace's members, the channel's people, the authors of its
 * messages), or `undefined`.
 */
export function namesOf(
  userIds: ReadonlyArray<string>,
  sources: ReadonlyArray<ReadonlyArray<NamedPerson | null>>,
): Array<string | undefined> {
  return userIds.map((userId) => {
    for (const source of sources) {
      const person = source.find((candidate) => candidate?.userId === userId);
      if (person !== undefined && person !== null) {
        return person.name;
      }
    }
    return undefined;
  });
}
