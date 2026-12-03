import { describe, expect, it } from "vitest";
import {
  navigatorGlobals,
  networkGlobals,
  removeNetwork,
  stillThere,
  urlGlobals,
} from "../src/renderer/lib/pdfWorkerGuard.ts";

/**
 * The PDF worker's scope without the network (`pdfWorkerGuard.ts`): every
 * way out goes, whether the scope holds it or its prototype does, and
 * nothing brings it back.
 */

/** An empty object whose prototype is `prototype`. */
const withPrototype = (prototype: object): Record<string, unknown> => {
  const made: Record<string, unknown> = {};
  Object.setPrototypeOf(made, prototype);
  return made;
};

/**
 * A scope shaped as a worker's: `fetch`, `importScripts` and `caches` on
 * the scope's prototype, `sendBeacon` and `serviceWorker` on the
 * navigator's, `createObjectURL` on `URL`, the rest the scope's own.
 */
const workerLikeScope = () => {
  const called: Array<string> = [];
  const way = (name: string) => () => called.push(name);
  const scope = withPrototype({
    fetch: way("fetch"),
    importScripts: way("importScripts"),
    caches: { open: way("caches") },
  });
  for (const name of networkGlobals) {
    if (!(name in scope)) {
      scope[name] = name === "fonts" ? { add: way("fonts") } : way(name);
    }
  }
  scope["postMessage"] = way("postMessage");
  const navigator = withPrototype({
    sendBeacon: way("sendBeacon"),
    serviceWorker: { register: way("serviceWorker") },
  });
  scope["navigator"] = navigator;
  const url = Object.assign(way("URL"), { createObjectURL: way("createObjectURL") });
  scope["URL"] = url;
  return { scope, navigator, url, called };
};

const everyName = [
  ...networkGlobals,
  ...navigatorGlobals.map((name) => `navigator.${name}`),
  ...urlGlobals.map((name) => `URL.${name}`),
];

describe("the PDF worker's scope", () => {
  it("names every way out, and finds them all in a scope shaped as a worker's", () => {
    expect(networkGlobals).toEqual([
      "fetch",
      "XMLHttpRequest",
      "WebSocket",
      "WebSocketStream",
      "EventSource",
      "importScripts",
      "WebTransport",
      "Worker",
      "SharedWorker",
      "FontFace",
      "fonts",
      "caches",
    ]);
    const { scope } = workerLikeScope();
    expect(stillThere(scope)).toEqual(everyName);
  });

  it("takes them all away, on the scope, its prototype, its navigator and URL, and keeps messaging", () => {
    const { scope, navigator, url, called } = workerLikeScope();
    expect(removeNetwork(scope)).toEqual([]);
    for (const name of networkGlobals) {
      expect(scope[name]).toBeUndefined();
    }
    expect(navigator["sendBeacon"]).toBeUndefined();
    expect(navigator["serviceWorker"]).toBeUndefined();
    expect(url.createObjectURL).toBeUndefined();
    // Messaging with the window stays, and so does URL itself.
    expect(typeof scope["postMessage"]).toBe("function");
    expect(typeof scope["URL"]).toBe("function");
    expect(called).toEqual([]);
  });

  it("lets nothing put them back", () => {
    const { scope, url } = workerLikeScope();
    removeNetwork(scope);
    expect(() => {
      scope["fetch"] = () => undefined;
    }).toThrow(TypeError);
    expect(Reflect.set(scope, "WebSocket", () => undefined)).toBe(false);
    expect(Reflect.deleteProperty(scope, "fetch")).toBe(false);
    expect(Reflect.defineProperty(scope, "Worker", { value: () => undefined })).toBe(false);
    expect(Reflect.set(url, "createObjectURL", () => "blob:")).toBe(false);
    expect(stillThere(scope)).toEqual([]);
  });

  it("says what a scope that refuses a change still holds", () => {
    const { scope } = workerLikeScope();
    Object.defineProperty(scope, "WebSocket", {
      value: () => undefined,
      writable: false,
      configurable: false,
    });
    expect(removeNetwork(scope)).toEqual(["WebSocket"]);
  });
});
