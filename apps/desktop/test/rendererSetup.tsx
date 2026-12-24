import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";

// Shared jsdom renderer tests (`isolate: false`) reset DOM, storage, spies, and
// per-test `window.zeke` stubs cleanly between tests so nothing leaks across files.
afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
