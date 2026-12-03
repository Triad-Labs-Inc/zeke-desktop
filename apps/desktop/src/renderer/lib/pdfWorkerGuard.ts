/**
 * What the PDF worker takes away from its own scope before pdf.js's worker
 * code runs (`pdfWorker.ts`): every way we know of for a worker to reach
 * the network or start something that could. pdf.js is a large parser of
 * the sender's bytes; with these gone, pdf.js asking for something it
 * should not (a bug, or a font or image it was tricked into wanting) has
 * nothing to ask with.
 *
 * It is the second wall. The first is the window's Content Security
 * Policy, which the worker takes as its own because it starts from a
 * `blob:` address (`browserLibrary` in `pdf.ts`): `connect-src` and the
 * rest fall back to `default-src 'self'`, and `script-src 'self'` blocks
 * a dynamic `import()` of anything but the app's own files. This guard
 * cannot take `import()` away, nor the module loader: alone it guards
 * against pdf.js misbehaving, not against a flaw that runs code.
 *
 * pdf.js never needs any of them here: it is handed the bytes whole, with
 * no address for fonts, character maps or WebAssembly (`browserLibrary`
 * in `pdf.ts`), so it has nothing to fetch, and it loads fonts in the
 * window, never in the worker.
 *
 * Pure and given the scope, so a test hands it a plain object.
 */

/** The names of a worker's ways out, each deleted and then set to `undefined`. */
export const networkGlobals = [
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
] as const;

/** The ways out on `navigator`. */
export const navigatorGlobals = ["sendBeacon", "serviceWorker"] as const;

/** The ways out on `URL`: an object URL can be handed to something that loads it. */
export const urlGlobals = ["createObjectURL"] as const;

/**
 * Takes the network away from `scope`: each of {@link networkGlobals},
 * and those on its `navigator` and `URL`, is deleted, then defined as
 * `undefined`, not writable and not configurable, so neither a lookup up
 * the prototype chain nor a later assignment brings it back. Answers the
 * names still there afterwards: none, unless the scope refused a change.
 */
export function removeNetwork(scope: object): ReadonlyArray<string> {
  for (const name of networkGlobals) {
    removeProperty(scope, name);
  }
  for (const [holder, names] of holders(scope)) {
    for (const name of names) {
      removeProperty(holder, name);
    }
  }
  return stillThere(scope);
}

/** The names of every way out `scope` still holds (one on `navigator` or `URL` named so: `URL.createObjectURL`). */
export function stillThere(scope: object): ReadonlyArray<string> {
  const left: Array<string> = networkGlobals.filter(
    (name) => Reflect.get(scope, name) !== undefined,
  );
  for (const [holder, names, prefix] of holders(scope)) {
    for (const name of names) {
      if (Reflect.get(holder, name) !== undefined) {
        left.push(`${prefix}.${name}`);
      }
    }
  }
  return left;
}

/** `scope`'s `navigator` and `URL`, when it has them, with the names to take from each. */
function holders(scope: object): ReadonlyArray<readonly [object, ReadonlyArray<string>, string]> {
  const found: Array<readonly [object, ReadonlyArray<string>, string]> = [];
  const navigator: unknown = Reflect.get(scope, "navigator");
  if (typeof navigator === "object" && navigator !== null) {
    found.push([navigator, navigatorGlobals, "navigator"]);
  }
  const url: unknown = Reflect.get(scope, "URL");
  if ((typeof url === "function" || typeof url === "object") && url !== null) {
    found.push([url, urlGlobals, "URL"]);
  }
  return found;
}

function removeProperty(target: object, name: string): void {
  try {
    Reflect.deleteProperty(target, name);
    // Shadow whatever a prototype still holds (a worker's `fetch` lives on
    // `WorkerGlobalScope.prototype`, `sendBeacon` on `Navigator.prototype`).
    Object.defineProperty(target, name, {
      value: undefined,
      writable: false,
      configurable: false,
      enumerable: false,
    });
  } catch {
    // A scope that refuses is reported by `stillThere`.
  }
}
