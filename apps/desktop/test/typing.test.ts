import { describe, expect, it } from "vitest";
import { namesOf, typingLine } from "../src/renderer/lib/typing.ts";

describe("The typing line", () => {
  it("names one or two people, and says several from three on", () => {
    expect(typingLine([])).toBeNull();
    expect(typingLine(["Ada"])).toBe("Ada is typing…");
    expect(typingLine(["Ada", "Grace"])).toBe("Ada and Grace are typing…");
    expect(typingLine(["Ada", "Grace", "Linus"])).toBe("Several people are typing…");
    expect(typingLine(["Ada", undefined, "Linus", "Alan"])).toBe("Several people are typing…");
  });

  it("does not make up a name it does not know", () => {
    expect(typingLine([undefined])).toBe("Someone is typing…");
    expect(typingLine(["Ada", undefined])).toBe("Two people are typing…");
  });
});

describe("Names of the people typing", () => {
  it("takes each name from the first source that knows it", () => {
    const members = [{ userId: "ada", name: "Ada Lovelace" }];
    const people = [
      { userId: "ada", name: "Ada" },
      { userId: "grace", name: "Grace Hopper" },
    ];
    const authors = [null, { userId: "linus", name: "Linus" }];
    expect(namesOf(["grace", "ada", "linus", "alan"], [members, people, authors])).toEqual([
      "Grace Hopper",
      "Ada Lovelace",
      "Linus",
      undefined,
    ]);
  });
});
