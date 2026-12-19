import { afterEach, describe, expect, it, vi } from "vitest";
import { newSpaceSlideId } from "../src/deckEditing.ts";
import { randomUuid } from "../src/randomUuid.ts";

const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("randomUuid", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uses crypto.randomUUID where there is one", () => {
    expect(randomUuid()).toMatch(uuidV4);
    expect(newSpaceSlideId()).toMatch(/^slide-[0-9a-f-]{36}$/);
  });

  it("builds a version 4 id from random bytes on a Hermes without randomUUID", () => {
    const getRandomValues = vi.fn<(bytes: Uint8Array) => Uint8Array>((bytes) => bytes.fill(0xff));
    vi.stubGlobal("crypto", { getRandomValues });
    expect(randomUuid()).toBe("ffffffff-ffff-4fff-bfff-ffffffffffff");
    expect(getRandomValues).toHaveBeenCalledOnce();
  });

  it("still makes distinct version 4 ids with no crypto at all", () => {
    vi.stubGlobal("crypto", undefined);
    const ids = new Set(Array.from({ length: 50 }, () => randomUuid()));
    expect(ids.size).toBe(50);
    for (const id of ids) expect(id).toMatch(uuidV4);
  });
});
