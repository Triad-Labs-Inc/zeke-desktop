import { describe, expect, it } from "vitest";
import { savedStudioQuestion } from "../src/studioQuestions.ts";

const link = "zeke-desktop://studio/threads/0b9f1c1e-8f1d-4c1b-9a51-3d7f1f0f8c11";

describe("a saved question that names a thread", () => {
  it("shows its words, never the link, and holds whatever brackets an agent writes", () => {
    const layout = {
      root: "a",
      elements: { a: { options: [`Ask [Website](${link})`, "[", `x](${link})`, 'Say "no"'] } },
    };
    expect(savedStudioQuestion({ payload: { ui: layout } })).toEqual({
      root: "a",
      elements: { a: { options: ["Ask Website", "[", `x](${link})`, 'Say "no"'] } },
    });
    expect(savedStudioQuestion({ payload: {} })).toBeUndefined();
  });
});
