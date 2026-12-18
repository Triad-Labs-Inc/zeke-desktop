import { act } from "@testing-library/react";
import { vi } from "vitest";

/**
 * A stand-in for the `matchMedia` jsdom lacks that answers `max-width`
 * queries for a window `width` px wide, and every other query with
 * `false`. `resize` changes the width and tells every list asked so far.
 */
export const stubWindowWidth = (initial: number) => {
  let width = initial;
  const lists: Array<EventTarget> = [];
  vi.stubGlobal("matchMedia", (query: string) => {
    const max = /\(max-width: ([\d.]+)px\)/.exec(query)?.[1];
    const list = new EventTarget();
    Object.defineProperties(list, {
      media: { value: query },
      matches: { get: () => max !== undefined && width <= Number(max) },
    });
    lists.push(list);
    return list;
  });
  return {
    resize: (next: number) => {
      width = next;
      act(() => {
        for (const list of lists) {
          list.dispatchEvent(new Event("change"));
        }
      });
    },
  };
};
