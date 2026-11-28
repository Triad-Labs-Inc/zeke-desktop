import { describe, expect, it } from "vitest";
import { historyLineText, namesInWords } from "../src/renderer/lib/conversations.ts";

const linus = { userId: "u-linus", name: "Linus" };
const grace = { userId: "u-grace", name: "Grace" };
const alan = { userId: "u-alan", name: "Alan" };

describe("namesInWords", () => {
  it("joins one, two or several names as a sentence does", () => {
    expect(namesInWords(["Linus"])).toBe("Linus");
    expect(namesInWords(["Linus", "Grace"])).toBe("Linus and Grace");
    expect(namesInWords(["Linus", "Grace", "Alan"])).toBe("Linus, Grace and Alan");
  });
});

/** Ada adding Linus with the history, seen by someone else, with `extra` over it. */
const line = (extra: Partial<Parameters<typeof historyLineText>[0]>) =>
  historyLineText({
    actorName: "Ada",
    actorIsYou: false,
    people: [linus],
    viewerId: "u-viewer",
    sharedHistory: true,
    ...extra,
  });

describe("historyLineText", () => {
  it("says who added whom, and what became of the history", () => {
    expect(line({})).toBe("Ada added Linus and shared the history");
    expect(line({ sharedHistory: false })).toBe("Ada added Linus and started without history");
    expect(line({ people: [linus, grace] })).toBe(
      "Ada added Linus and Grace and shared the history",
    );
    expect(line({ people: [linus, grace, alan] })).toBe(
      "Ada added Linus, Grace and Alan and shared the history",
    );
  });

  it("says You for the person looking, and Someone for an account that is gone", () => {
    expect(line({ actorIsYou: true })).toBe("You added Linus and shared the history");
    expect(line({ people: [linus, { userId: "u-viewer", name: "Viewer" }] })).toBe(
      "Ada added Linus and you and shared the history",
    );
    expect(line({ actorName: null })).toBe("Someone added Linus and shared the history");
  });
});
