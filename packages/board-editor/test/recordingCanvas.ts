type Call = readonly [name: string, ...rest: ReadonlyArray<unknown>];

/** A canvas that only remembers what it was told, with the fill colour of the moment. */
export const recordingCanvas = () => {
  const calls: Array<Call> = [];
  const canvas = { width: 0, height: 0 };
  const state: Record<string, unknown> = { canvas };
  const context = new Proxy(state, {
    get: (kept, name) => {
      if (typeof name !== "string") return undefined;
      if (name === "measureText") {
        return () => ({ width: 10, fontBoundingBoxAscent: 90, fontBoundingBoxDescent: 30 });
      }
      if (name in kept) return kept[name];
      return (...given: ReadonlyArray<unknown>) => {
        calls.push([name, ...given, state["fillStyle"]]);
        return name === "createPattern" ? { setTransform: () => undefined } : undefined;
      };
    },
    set: (kept, name, value) => Reflect.set(kept, name, value),
  });
  return {
    // eslint-disable-next-line typescript/no-unsafe-type-assertion -- stands in for the browser's
    context: context as unknown as CanvasRenderingContext2D,
    canvas,
    calls,
    texts: () => calls.filter(([name]) => name === "fillText").map(([, text]) => text),
  };
};
