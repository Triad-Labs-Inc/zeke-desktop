import { describe, expect, it } from "vitest";
import { boardCardOf } from "../src/renderer/lib/boardCardWords.ts";
import { cardUuid, docCard, messageCard } from "./boardCardFixtures.ts";

/** A whiteboard card's words, for what the person may see and for everything they may not. */

const now = Date.parse("2026-12-01T12:00:00.000Z");
const quiet = { now, changedAt: null };
const names = {
  personOf: (id: string) => (id === "maya" ? "Maya Chen" : undefined),
  conversationOf: (id: string) => (id === cardUuid(2) ? "Grace Hopper, Alan Turing" : undefined),
};
const contentOf = (
  card: ReturnType<typeof docCard>,
  options: Partial<{ status: "current" | "last"; changedAt: number }> = {},
) => {
  const shown = boardCardOf(
    { status: options.status ?? "current", card },
    { kind: "loading" },
    names,
    { now, changedAt: options.changedAt ?? null },
  );
  if (shown.status !== "ready") throw new Error(shown.status);
  return shown.content;
};

describe("a card the person may see", () => {
  it("is a doc by its title and first words", () => {
    expect(
      contentOf(docCard("doc", cardUuid(1), "Exit interviews", { preview: "“I set it up." })),
    ).toMatchObject({
      title: "Exit interviews",
      place: "Doc",
      body: { kind: "text", text: "“I set it up." },
      footer: { text: "Edited 2 hours ago", isNew: false },
      label: "Doc, Exit interviews",
    });
    expect(contentOf(docCard("doc", cardUuid(1), "", { preview: "" })).body).toEqual({
      kind: "note",
      text: "Nothing here yet",
    });
  });

  it("is a deck by its title alone until its slide is drawn, whatever its preview says", () => {
    const leaking = docCard("slides", cardUuid(1), "Q4", { preview: "Speaker notes" });
    expect(JSON.stringify(contentOf(leaking))).not.toContain("Speaker");
  });

  it("is a message with who wrote it, where, and the names of those it mentions", () => {
    const text = "**Third** customer, <@maya> and <@gone>";
    expect(contentOf(messageCard(cardUuid(9), cardUuid(3), text))).toMatchObject({
      title: "Dev Malhotra",
      place: "# support",
      body: { kind: "text", text: "Third customer, @Maya Chen and @unknown" },
      footer: null,
      label: "Message from Dev Malhotra, # support, Third customer, @Maya Chen and @unknown",
    });
    const inConversation = { channelKind: "conversation", channelName: null } as const;
    const place = (channel: number) =>
      contentOf(messageCard(cardUuid(channel), cardUuid(3), "Hi", inConversation)).place;
    expect(place(2)).toBe("Grace Hopper, Alan Turing");
    expect(place(3)).toBe("Direct message");
  });

  it("names files alone, a Slack author, and an account that is gone", () => {
    const files = contentOf(messageCard(cardUuid(9), cardUuid(3), "", { fileCount: 2 }));
    expect(files.body).toEqual({ kind: "text", text: "Shared 2 files" });
    const slackAuthor = {
      slackPersonId: "s",
      name: "Lin",
      kind: "person",
      company: null,
      hasPicture: false,
    } as const;
    expect(
      contentOf(messageCard(cardUuid(9), cardUuid(3), "Hi", { author: null, slackAuthor })).title,
    ).toBe("Lin");
    expect(contentOf(messageCard(cardUuid(9), cardUuid(3), "Hi", { author: null })).title).toBe(
      "Someone",
    );
  });

  it("says that it just changed, and that it is what the server said last", () => {
    const card = docCard("doc", cardUuid(1), "Plan");
    expect(contentOf(card, { changedAt: now - 5_000 }).footer).toEqual({
      text: "Updated just now",
      isNew: true,
    });
    expect(contentOf(card, { status: "last" }).footer?.text).toBe("Offline · Edited 2 hours ago");
  });
});

describe("a card with nothing to show", () => {
  it("is one locked card, with no word of what it is or why", () => {
    const locked = boardCardOf(
      { status: "current", card: { _tag: "WhiteboardCardLocked" } },
      { kind: "loading" },
      names,
      quiet,
    );
    expect(locked).toEqual({ status: "locked" });
  });

  it("is not locked before the server said so", () => {
    expect(boardCardOf(null, { kind: "loading" }, names, quiet)).toEqual({ status: "loading" });
    expect(boardCardOf({ status: "failed" }, { kind: "loading" }, names, quiet)).toEqual({
      status: "failed",
    });
  });
});
