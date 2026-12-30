import { shallow } from "zustand/shallow";

/**
 * For `memo`: whether every prop is the same, lists by what is in them.
 * Splitting a Studio turn makes new lists of the same steps each time its text
 * grows. It names no prop, so none can be forgotten.
 */
export const areSameProps = (before: object, after: object): boolean => {
  const was = new Map<string, unknown>(Object.entries(before));
  const is = Object.entries(after);
  return (
    is.length === was.size &&
    is.every(([name, value]) => was.has(name) && shallow(was.get(name), value))
  );
};
