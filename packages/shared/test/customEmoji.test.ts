import { describe, expect, it } from "vitest";
import { customEmojiImageOf } from "../src/customEmojiImages.ts";
import {
  customEmojiMaxBytes,
  customEmojiNameMaxLength,
  customEmojiNameOfReaction,
  customEmojiNameProblem,
  customReactionOf,
} from "../src/customEmojiNames.ts";
import {
  isReaction,
  isShownEmoji,
  maxReactionEmojiLength,
  reactionOf,
} from "../src/reactionEmoji.ts";
import { reactionOfSlackName } from "../src/slackText.ts";
import {
  canAddCustomEmoji,
  canImportSlackEmoji,
  canRemoveCustomEmoji,
  canSeeCustomEmojiAdders,
} from "../src/workspacePermissions.ts";

/** A workspace's custom emoji: names, reactions, images and who may do what. */

const ascii = (text: string) => Array.from(text, (character) => character.charCodeAt(0));
const u32 = (value: number) => [
  value >>> 24,
  (value >>> 16) & 255,
  (value >>> 8) & 255,
  value & 255,
];
const u16le = (value: number) => [value & 255, value >>> 8];
const chunk = (type: string, data: ReadonlyArray<number>) => [
  ...u32(data.length),
  ...ascii(type),
  ...data,
  0,
  0,
  0,
  0,
];
const png = (width: number, height: number, animated = false) =>
  new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...chunk("IHDR", [...u32(width), ...u32(height), 8, 6, 0, 0, 0]),
    ...(animated ? chunk("acTL", [...u32(2), ...u32(0)]) : []),
    ...chunk("IDAT", [0x78, 0x9c, 0, 0]),
    ...chunk("IEND", []),
  ]);
const gif = (width: number, height: number, frames: number) => {
  const frame = [0x2c, ...u16le(0), ...u16le(0), ...u16le(width), ...u16le(height), 0, 2, 1, 0, 0];
  return new Uint8Array([
    ...ascii("GIF89a"),
    ...u16le(width),
    ...u16le(height),
    0,
    0,
    0,
    ...Array.from({ length: frames }, () => frame).flat(),
    0x3b,
  ]);
};
const webp = (animated: boolean) =>
  new Uint8Array([
    ...ascii("RIFF"),
    ...u32(30),
    ...ascii("WEBP"),
    ...ascii("VP8X"),
    10,
    0,
    0,
    0,
    animated ? 0x02 : 0,
    0,
    0,
    0,
    // Width and height less one, 24 bits little-endian each: 64 by 64.
    63,
    0,
    0,
    63,
    0,
    0,
  ]);

describe("a custom emoji's name", () => {
  it("takes Slack's characters, up to the length a reaction can hold", () => {
    expect(customEmojiNameProblem("party-parrot")).toBeUndefined();
    expect(customEmojiNameProblem("ship_it2")).toBeUndefined();
    expect(customEmojiNameProblem("a".repeat(customEmojiNameMaxLength))).toBeUndefined();
    expect(customEmojiNameProblem("a".repeat(customEmojiNameMaxLength + 1))).toBe("shape");
    for (const name of ["", "Party", "ship it", "fern:", "naïve", "a.b", "a+b", "rock'n"]) {
      expect(customEmojiNameProblem(name)).toBe("shape");
    }
  });

  it("never shadows a standard emoji, skin tones included", () => {
    expect(customEmojiNameProblem("smile")).toBe("standard");
    expect(customEmojiNameProblem("thumbsup")).toBe("standard");
    expect(customEmojiNameProblem("skin-tone-3")).toBe("standard");
  });

  it("keeps `:name:` within what every installed app reads as a reaction", () => {
    const longest = `:${"a".repeat(customEmojiNameMaxLength)}:`;
    expect(longest.length).toBeLessThanOrEqual(maxReactionEmojiLength);
    // An app from before custom emoji shows it as a pill of text.
    expect(isShownEmoji(longest)).toBe(true);
  });
});

describe("a reaction", () => {
  it("is a Unicode emoji or a custom emoji by its name", () => {
    expect(reactionOf("👍")).toBe("👍");
    expect(reactionOf("❤")).toBe("❤️");
    expect(reactionOf(":dancing-fern:")).toBe(":dancing-fern:");
    expect(isReaction(":dancing-fern:")).toBe(true);
    expect(customReactionOf(":smile:")).toBeNull();
    expect(reactionOf(":Fern:")).toBeNull();
    expect(reactionOf("fern")).toBeNull();
    expect(reactionOf("::")).toBeNull();
    expect(reactionOf(":fern: ")).toBeNull();
    expect(customEmojiNameOfReaction(":fern:")).toBe("fern");
    expect(customEmojiNameOfReaction("👍")).toBeNull();
  });

  it("from Slack keeps a custom emoji by its name, and a standard one as the emoji", () => {
    expect(reactionOfSlackName("thumbsup")).toBe("👍");
    expect(reactionOfSlackName("party-parrot")).toBe(":party-parrot:");
    // A tone on a custom emoji, and a name Zeke cannot keep, are left out.
    expect(reactionOfSlackName("party-parrot::skin-tone-2")).toBeNull();
    expect(reactionOfSlackName("a".repeat(customEmojiNameMaxLength + 1))).toBeNull();
    expect(reactionOfSlackName("Shouting")).toBeNull();
  });
});

describe("a custom emoji's image", () => {
  it("is read from its bytes: kind, size and whether it moves", () => {
    expect(customEmojiImageOf(png(64, 32))).toMatchObject({
      kind: "png",
      width: 64,
      height: 32,
      animated: false,
    });
    expect(customEmojiImageOf(png(64, 64, true))).toMatchObject({ kind: "png", animated: true });
    expect(customEmojiImageOf(gif(32, 32, 1))).toMatchObject({ kind: "gif", animated: false });
    expect(customEmojiImageOf(gif(32, 32, 3))).toMatchObject({ kind: "gif", animated: true });
    expect(customEmojiImageOf(webp(false))).toMatchObject({ kind: "webp", animated: false });
    expect(customEmojiImageOf(webp(true))).toMatchObject({ kind: "webp", animated: true });
  });

  it("refuses SVG, an empty file, a large file and a large picture", () => {
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    expect(customEmojiImageOf(svg)).toEqual({ problem: "not-an-image" });
    expect(customEmojiImageOf(new Uint8Array())).toEqual({ problem: "too-large" });
    const large = new Uint8Array(customEmojiMaxBytes + 1);
    large.set(png(16, 16));
    expect(customEmojiImageOf(large)).toEqual({ problem: "too-large" });
    expect(customEmojiImageOf(png(513, 16))).toEqual({ problem: "too-many-pixels" });
    expect(customEmojiImageOf(png(512, 512))).toMatchObject({ kind: "png" });
  });
});

describe("who may do what with custom emoji", () => {
  it("lets everyone but guests add, owners and admins remove any and import", () => {
    expect(canAddCustomEmoji("member")).toBe(true);
    expect(canAddCustomEmoji("guest")).toBe(false);
    expect(canRemoveCustomEmoji({ role: "admin", addedByThem: false })).toBe(true);
    expect(canRemoveCustomEmoji({ role: "member", addedByThem: true })).toBe(true);
    expect(canRemoveCustomEmoji({ role: "member", addedByThem: false })).toBe(false);
    expect(canRemoveCustomEmoji({ role: "guest", addedByThem: true })).toBe(false);
    expect(canImportSlackEmoji("owner")).toBe(true);
    expect(canImportSlackEmoji("member")).toBe(false);
  });

  it("shows who added each one to everyone but guests", () => {
    expect(canSeeCustomEmojiAdders("member")).toBe(true);
    expect(canSeeCustomEmojiAdders("admin")).toBe(true);
    expect(canSeeCustomEmojiAdders("guest")).toBe(false);
  });
});
