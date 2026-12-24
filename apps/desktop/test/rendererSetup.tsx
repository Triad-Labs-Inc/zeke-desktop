import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";

// Shared jsdom renderer tests (`isolate: false`) reset DOM and storage cleanly
// between tests so live-region elements (e.g. role="status") never leak across files.
afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  localStorage.clear();
});
