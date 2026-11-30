import { describe, expect, it } from "vitest";
import { filesKeyOf, filesOfKey } from "../src/renderer/lib/messageFiles.ts";

/** A message's files as one string for a memoised row, and read back (`lib/messageFiles.ts`). */

const photo = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "photo.png",
  size: 1234,
  kind: "png" as const,
  width: 640,
  height: 480,
  hasPreview: true,
};
const notes = {
  ...photo,
  id: "22222222-2222-4222-8222-222222222222",
  name: 'notes, "v2".txt',
  kind: null,
  width: null,
  height: null,
  hasPreview: false,
};

describe("a message's files as one string", () => {
  it("is null for none, and reads back what it wrote, in order", () => {
    expect(filesKeyOf(undefined)).toBeNull();
    expect(filesKeyOf([])).toBeNull();
    expect(filesOfKey(null)).toEqual([]);
    expect(filesOfKey(filesKeyOf([photo, notes]))).toEqual([photo, notes]);
  });

  it("is equal for equal files, so a memoised row does not draw again", () => {
    expect(filesKeyOf([{ ...photo }])).toBe(filesKeyOf([photo]));
    expect(filesKeyOf([photo])).not.toBe(filesKeyOf([{ ...photo, hasPreview: false }]));
  });

  it("reads as none when it is not what it writes", () => {
    expect(filesOfKey('{"id":1}')).toEqual([]);
    expect(filesOfKey('[["id","name",1,"svg",null,null,false]]')).toEqual([]);
  });
});
