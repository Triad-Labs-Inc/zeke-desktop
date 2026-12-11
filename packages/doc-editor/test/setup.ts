import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";

// jsdom does no layout. ProseMirror measures ranges to place the caret and
// scroll it into view, so give ranges and the point lookup empty answers.
Object.defineProperty(Range.prototype, "getBoundingClientRect", {
  configurable: true,
  value: () => new DOMRect(0, 0, 0, 0),
});
Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [] });
Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => null });

afterEach(() => {
  cleanup();
});
