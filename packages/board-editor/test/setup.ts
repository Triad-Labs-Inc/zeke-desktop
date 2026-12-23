import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";

// jsdom draws and lays out nothing. A board then measures text by a rule of
// thumb and draws no canvas, which is what its own tests check separately.
Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
  configurable: true,
  value: () => null,
});
Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, value: 1000 });
Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, value: 800 });
Object.defineProperty(HTMLElement.prototype, "setPointerCapture", {
  configurable: true,
  value: () => undefined,
});
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    disconnect() {}
  },
);
vi.stubGlobal("matchMedia", () => ({
  matches: false,
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
}));
Object.defineProperty(document, "fonts", {
  configurable: true,
  value: { load: () => Promise.resolve([]) },
});

afterEach(() => {
  cleanup();
});
