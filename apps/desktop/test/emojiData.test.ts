import { describe, expect, it } from "vitest";
import {
  loadEmojiData,
  makeEmojiDataLoader,
  newestEmojiVersion,
  toPickerData,
} from "../src/renderer/lib/emojiData.ts";

const messages = {
  groups: [
    { key: "smileys-emotion", message: "smileys & emotion", order: 0 },
    { key: "component", message: "components", order: 2 },
  ],
  skinTones: [
    { key: "light", message: "light skin tone" },
    { key: "medium-light", message: "medium-light skin tone" },
    { key: "medium", message: "medium skin tone" },
    { key: "medium-dark", message: "medium-dark skin tone" },
    { key: "dark", message: "dark skin tone" },
  ],
};

describe("toPickerData", () => {
  it("keeps grouped emoji no newer than the system draws, and leaves out components", () => {
    const data = toPickerData(
      [
        { emoji: "😀", label: "grinning face", group: 0, version: 1, tags: ["smile"] },
        { emoji: "🫩", label: "face with bags", group: 0, version: 16 },
        { emoji: "🏻", label: "light skin tone", group: 2, version: 2 },
        { emoji: "🇦", label: "regional indicator A", version: 0 },
      ],
      messages,
    );
    expect(data.emojis).toEqual([
      { emoji: "😀", category: 0, label: "Grinning face", version: 1, tags: ["smile"] },
    ]);
    expect(data.categories).toEqual([{ index: 0, label: "Smileys & emotion" }]);
    expect(data.skinTones.light).toBe("Light skin tone");
  });

  it("gives an emoji its five single skin tones", () => {
    const tones = ["🏻", "🏼", "🏽", "🏾", "🏿"];
    const data = toPickerData(
      [
        {
          emoji: "👋",
          label: "waving hand",
          group: 0,
          version: 0.6,
          skins: [
            ...tones.map((tone, index) => ({ emoji: `👋${tone}`, tone: index + 1 })),
            { emoji: "🤝🏻🏿", tone: [1, 5] },
          ],
        },
      ],
      messages,
    );
    expect(data.emojis[0]?.skins).toEqual({
      light: "👋🏻",
      "medium-light": "👋🏼",
      medium: "👋🏽",
      "medium-dark": "👋🏾",
      dark: "👋🏿",
    });
  });

  it("loads the bundled data once, without the network", async () => {
    const data = await loadEmojiData();
    expect(data.emojis.length).toBeGreaterThan(1_500);
    expect(data.emojis.every((emoji) => emoji.version <= newestEmojiVersion)).toBe(true);
    expect(data.categories.map((category) => category.label)).toContain("Food & drink");
    expect(await loadEmojiData()).toBe(data);
  });

  it("does not keep a failed load, so the next open tries again", async () => {
    let tries = 0;
    const load = makeEmojiDataLoader(() => {
      tries += 1;
      return tries === 1
        ? Promise.reject(new Error("no data"))
        : Promise.resolve({ emojis: [], messages });
    });
    await expect(load()).rejects.toThrow("no data");
    expect((await load()).emojis).toEqual([]);
    await load();
    expect(tries).toBe(2);
  });
});
