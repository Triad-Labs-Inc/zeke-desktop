// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { useMessageEditing } from "../src/renderer/lib/useMessageEditing.ts";

afterEach(() => {
  cleanup();
});

describe("A save refused after the person switched place", () => {
  it("drops the text with the place, as every edit draft is, and shows nothing", async () => {
    const { result, rerender } = renderHook(({ place }) => useMessageEditing(place), {
      initialProps: { place: "general" },
    });
    act(() => result.current.start("m-1"));
    const answer = Promise.withResolvers<boolean>();
    act(() =>
      result.current.save(
        { messageId: "m-1", text: "Lunch at noon today", savedText: "Lunch at noon" },
        () => answer.promise,
        { text: "Lunch at noon today", picked: [] },
      ),
    );
    rerender({ place: "random" });
    await act(async () => {
      answer.resolve(false);
      await answer.promise;
    });
    expect(result.current.editingId).toBeNull();
    expect(result.current.notSaved.size).toBe(0);
    // Back in the first place: no box, no draft, nothing just saved.
    rerender({ place: "general" });
    expect(result.current.editingId).toBeNull();
    expect(result.current.notSaved.size).toBe(0);
    expect(result.current.justSaved.size).toBe(0);
    expect(result.current.drafts.draftOf("m-1")).toBe("");
  });
});
