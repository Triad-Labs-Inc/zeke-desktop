import { afterEach, expect, it, vi } from "vitest";

afterEach(() => vi.unstubAllGlobals());

// The window's Content Security Policy has no 'unsafe-eval', and reports
// even an attempt that is caught.
it("json-render and zod load and check a question without compiling code", async () => {
  const compiled = vi.fn<() => void>();
  vi.stubGlobal(
    "Function",
    new Proxy(Function, {
      construct: () => {
        compiled();
        throw new EvalError("Blocked by the Content Security Policy");
      },
    }),
  );
  const { catalogAccepts } = await import("../src/renderer/lib/generatedUi/catalog.ts");
  const { checkGeneratedUi } = await import("@zeke/shared/generatedUi");
  const check = checkGeneratedUi({ question: "Which?", options: ["x", "y"] });
  expect(check.ok && catalogAccepts(check.spec)).toBe(true);
  expect(compiled).not.toHaveBeenCalled();
});
