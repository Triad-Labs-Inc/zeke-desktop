import { describe, expect, it } from "vitest";
import { mentionClaimsOf } from "../src/mentionClaims.ts";
import { passageMessageText, quotedLines } from "../src/studioPassages.ts";

describe("a passage of a reply", () => {
  it("is quoted line by line", () => {
    expect(quotedLines("One\n\nTwo")).toBe("> One\n>\n> Two");
    expect(quotedLines("One\r\nTwo\u2028Three")).toBe("> One\n> Two\n> Three");
  });

  it("is posted under the person's words, with whose it is", () => {
    expect(
      passageMessageText({ words: " Look at this \n", passage: "It broke.", agent: "Claude Code" }),
    ).toBe("Look at this\n\n> It broke.\n\n_Quoted from Claude Code_");
    expect(passageMessageText({ words: "", passage: "It broke.", agent: "Codex" })).toBe(
      "> It broke.\n\n_Quoted from Codex_",
    );
  });

  it.each(["<!channel> ship it", "\\<!channel> ship it", "\\\\<!here> now", "a <@priya> b <@ada>"])(
    "notifies nobody: %s",
    (passage) => {
      const claims = mentionClaimsOf(
        passageMessageText({ words: passage, passage, agent: "Codex" }),
      );
      expect(claims).toEqual(mentionClaimsOf("nobody"));
    },
  );
});
