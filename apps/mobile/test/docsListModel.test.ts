import { notesAudience } from "@zeke/shared/docPlaces";
import { describe, expect, it } from "vitest";
import {
  changedAgo,
  conversationDocsOf,
  deleteDocWords,
  docCardSubtitle,
  docRowDetail,
  docsTabHeading,
  docsTabPlaceOf,
  docTitleOf,
  unsentMissingDocIds,
} from "../src/lib/docsListModel.ts";
import type { Conversation, ConversationPerson } from "../src/lib/wire.ts";
import { bramsDocOf, docChannelIdOf, docIdOf, docOf, editedAt } from "./docsSamples.ts";
import { ada, bram } from "./fakes.ts";

const launch = { id: docChannelIdOf(1), name: "launch", visibility: "public" } as const;
const design = { id: docChannelIdOf(2), name: "design", visibility: "public" } as const;
const leads = { id: docChannelIdOf(3), name: "eng-leads", visibility: "private" } as const;
const grace = { id: "graceUser03", name: "Grace Hopper" };

const inChannels = (
  ...channels: ReadonlyArray<{ readonly id: string; readonly name: string }>
) => ({
  isShared: true,
  sharedChannelIds: channels.map(({ id }) => id),
  sharedChannels: channels.map(({ id, name }) => ({ channelId: id, name, role: "view" as const })),
});

const personOf = (user: { readonly id: string; readonly name: string }): ConversationPerson => ({
  userId: user.id,
  name: user.name,
  image: null,
  isInWorkspace: true,
});

const conversationOf = (
  people: ReadonlyArray<{ readonly id: string; readonly name: string }>,
  change: Partial<Conversation> = {},
): Conversation => ({
  _tag: "Conversation",
  id: "0a5b6c7d-8e9f-4a0b-8c1d-4e5f6a7b8c9d",
  people: people.map(personOf),
  lastEntryAt: null,
  isNotes: false,
  ...change,
});

/** People a doc is shared with, by name. */
const people = (...names: ReadonlyArray<string>) =>
  names.map((name, index) => ({ userId: `u${index}`, name, role: "view" as const }));

describe("doc words", () => {
  it("calls an empty title Untitled", () => {
    expect(docTitleOf("")).toBe("Untitled");
    expect(docTitleOf("   ")).toBe("Untitled");
    expect(docTitleOf("Plan")).toBe("Plan");
  });

  it("words a card with its role", () => {
    expect(docCardSubtitle("edit")).toBe("Doc · Can edit");
    expect(docCardSubtitle("comment")).toBe("Doc · Can comment");
    expect(docCardSubtitle("view")).toBe("Doc · Can view");
  });

  it("asks before deleting, saying who loses it", () => {
    expect(deleteDocWords(docOf(1, { title: "" }))).toEqual({
      title: "Delete “Untitled”?",
      message: "It is deleted for good. This can't be undone.",
    });
    expect(deleteDocWords(docOf(1, { isShared: true })).message).toBe(
      "It is deleted for everyone who has it. This can't be undone.",
    );
  });

  it("says when a doc changed", () => {
    const noon = Date.UTC(2026, 11, 9, 12, 0);
    expect(changedAgo(noon - 20_000, noon)).toBe("just now");
    expect(changedAgo(noon - 2 * 60_000, noon)).toBe("2 min ago");
    expect(changedAgo(noon - 60 * 60_000, noon)).toBe("1 hour ago");
    expect(changedAgo(noon - 25 * 3_600_000, noon)).toBe("yesterday");
    expect(changedAgo(noon - 3 * 86_400_000, noon)).toBe("3 days ago");
    expect(changedAgo(new Date(2026, 10, 30, 12).getTime(), noon)).toBe("30 Nov");
    const doc = docOf(2);
    expect(docRowDetail(doc, noon, { showOwner: true })).toBe("Ada · Changed 2 min ago");
    expect(docRowDetail(doc, noon, { showOwner: false })).toBe("Changed 2 min ago");
  });
});

describe("unsent docs", () => {
  it("keeps a row for each doc with unsent edits the list lost", () => {
    expect(
      unsentMissingDocIds([docOf(1)], [docIdOf(1), docIdOf(2), docIdOf(2), docIdOf(3)]),
    ).toEqual([docIdOf(2), docIdOf(3)]);
  });
});

describe("conversationDocsOf", () => {
  const launchDocs = [
    docOf(5, { ...inChannels(launch), title: "Launch checklist" }),
    bramsDocOf(1, "edit", {
      ...inChannels(launch),
      sharedChannels: [{ channelId: launch.id, name: "launch", role: "comment" }],
    }),
    docOf(2, inChannels(design)),
  ];

  it("lists a channel's docs, newest first, with the channel's own role", () => {
    const place = docsTabPlaceOf({ kind: "channel", channel: launch }, ada.id);
    const docs = conversationDocsOf(place, launchDocs, ada.id);
    expect(docs?.kind).toBe("channel");
    expect(
      docs?.kind === "notes" ? null : docs?.rows.map(({ doc, audience }) => [doc.id, audience]),
    ).toEqual([
      [docIdOf(1), "Can comment"],
      [docIdOf(5), "Can view"],
    ]);
    expect(docs === null ? "" : docsTabHeading(docs)).toBe("2 docs shared with this channel");
    // "Share a doc" offers Ada's own docs not shared here yet.
    expect(docs?.kind === "notes" ? null : docs?.shareable.map((doc) => doc.id)).toEqual([
      docIdOf(2),
    ]);
  });

  it("has no tab for a channel with nothing shared there", () => {
    const place = docsTabPlaceOf({ kind: "channel", channel: leads }, ada.id);
    expect(conversationDocsOf(place, launchDocs, ada.id)).toBeNull();
  });

  it("lists in a one-to-one the docs the two shared with each other directly", () => {
    const place = docsTabPlaceOf(
      { kind: "conversation", conversation: conversationOf([ada, bram]) },
      ada.id,
    );
    expect(place).toEqual({ kind: "person", userId: bram.id, name: bram.name });
    const docs = conversationDocsOf(
      place,
      [
        // Bram's, shared with Ada.
        bramsDocOf(1, "view"),
        // Ada's, shared with Bram.
        docOf(2, {
          isShared: true,
          sharedPeople: [{ userId: bram.id, name: bram.name, role: "edit" }],
        }),
        // Ada's, shared with Grace only.
        docOf(3, {
          isShared: true,
          sharedPeople: [{ userId: grace.id, name: grace.name, role: "edit" }],
        }),
        // Bram's, reaching Ada only through a channel.
        bramsDocOf(4, "view", { ...inChannels(launch), sharedPeople: [] }),
        // Grace's, shared with Ada.
        bramsDocOf(5, "edit", { ownerId: grace.id, ownerName: grace.name }),
      ],
      ada.id,
    );
    expect(
      docs?.kind === "notes" ? null : docs?.rows.map(({ doc, audience }) => [doc.id, audience]),
    ).toEqual([
      [docIdOf(1), "You can view"],
      [docIdOf(2), "Bram can edit"],
    ]);
    expect(docs === null ? "" : docsTabHeading(docs)).toBe("2 docs shared with Bram");
    // Ada's own docs not yet shared with Bram, newest change first.
    expect(docs?.kind === "notes" ? null : docs?.shareable.map((doc) => doc.id)).toEqual([
      docIdOf(3),
    ]);
  });

  it("has no tab in a group, or a one-to-one with someone only on Slack", () => {
    expect(
      docsTabPlaceOf(
        { kind: "conversation", conversation: conversationOf([ada, bram, grace]) },
        ada.id,
      ),
    ).toBeNull();
    expect(
      docsTabPlaceOf(
        {
          kind: "conversation",
          conversation: conversationOf([ada], {
            slackPeople: [{ id: "U1", name: "Lin", external: false, company: null }],
          }),
        },
        ada.id,
      ),
    ).toBeNull();
  });

  it("lists a doc with only a public link in the notes as Shared, never as Only you", () => {
    const listed = docOf(2, { isShared: true, sharedPeople: people("Priya Raman") });
    const docs = conversationDocsOf(
      { kind: "notes" },
      [docOf(1, { hasPublicLink: true }), { ...listed, hasPublicLink: true }, docOf(3)],
      ada.id,
    );
    if (docs?.kind !== "notes") {
      throw new Error("The notes always have their tab.");
    }
    expect(docs.privateRows.map(({ doc }) => doc.id)).toEqual([docIdOf(3)]);
    expect(docs.sharedRows.map(({ audience }) => audience)).toEqual([
      "Public link",
      "Priya, public link",
    ]);
  });

  it("lists in the notes every doc the person made, Private then Shared, and never someone else's", () => {
    const place = docsTabPlaceOf(
      { kind: "conversation", conversation: conversationOf([ada], { isNotes: true }) },
      ada.id,
    );
    expect(place).toEqual({ kind: "notes" });
    const docs = conversationDocsOf(
      place,
      [
        docOf(3),
        docOf(1, inChannels(launch)),
        bramsDocOf(2),
        docOf(4, {
          isShared: true,
          sharedPeople: [{ userId: bram.id, name: "Bram Stoker", role: "view" }],
        }),
      ],
      ada.id,
    );
    expect(docs?.kind).toBe("notes");
    if (docs?.kind !== "notes") {
      return;
    }
    expect(docs.privateRows.map(({ doc, audience }) => [doc.id, audience])).toEqual([
      [docIdOf(3), "Only you"],
    ]);
    expect(docs.sharedRows.map(({ doc, audience }) => [doc.id, audience])).toEqual([
      [docIdOf(1), "#launch"],
      [docIdOf(4), "Bram"],
    ]);
    expect(docs.count).toBe(3);
    expect(docsTabHeading(docs)).toBe("Every doc you made, private and shared");
  });

  it("always has the notes' tab, even with no docs", () => {
    expect(conversationDocsOf({ kind: "notes" }, [], ada.id)?.count).toBe(0);
  });

  it("orders by when each doc changed, newest first, keeping the list's order on a tie", () => {
    const tied = [
      docOf(9, { id: docIdOf(20), editedAt: editedAt(1) }),
      docOf(9, { id: docIdOf(21), editedAt: editedAt(1) }),
      docOf(9, { id: docIdOf(22), editedAt: editedAt(0) }),
    ];
    const docs = conversationDocsOf({ kind: "notes" }, tied, ada.id);
    expect(docs?.kind === "notes" ? docs.privateRows.map(({ doc }) => doc.id) : null).toEqual([
      docIdOf(22),
      docIdOf(20),
      docIdOf(21),
    ]);
  });

  it("names who a doc of the person's is shared with in a few words", () => {
    expect(notesAudience(docOf(1, { isShared: true }))).toBe("Shared");
    expect(
      notesAudience(
        docOf(1, { sharedPeople: people("Priya Raman"), ...inChannels(launch), isShared: true }),
      ),
    ).toBe("Priya, #launch");
    expect(
      notesAudience(
        docOf(1, { isShared: true, sharedPeople: people("Priya", "Jonah", "Maya", "Lin") }),
      ),
    ).toBe("Priya, Jonah and 2 others");
  });
});
