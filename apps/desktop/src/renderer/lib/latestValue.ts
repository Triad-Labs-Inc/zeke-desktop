/** A value read later than it was given, such as a deck's name at an export. */
export interface LatestValue<A> {
  readonly get: () => A;
  readonly set: (next: A) => void;
}

export const latestValue = <A>(initial: A): LatestValue<A> => {
  let now = initial;
  return {
    get: (): A => now,
    set: (next: A) => {
      now = next;
    },
  };
};
