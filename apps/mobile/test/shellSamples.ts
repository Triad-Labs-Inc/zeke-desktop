import { ada, bram } from "./fakes.ts";

/**
 * Channels and conversations as the server writes them (the encoded JSON of
 * the shared Schemas), with synthetic people only.
 */

export const grace = { id: "graceUser03", name: "Grace" };

export const generalChannel = {
  _tag: "Channel",
  id: "6c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f",
  name: "general",
  visibility: "public",
  isGeneral: true,
  memberCount: 3,
  isFavorite: false,
  slack: null,
  description: "Everyone at Acme",
} as const;

export const designChannel = {
  _tag: "Channel",
  id: "7d2e3f4a-5b6c-4d7e-9f8a-1b2c3d4e5f6a",
  name: "design",
  visibility: "private",
  isGeneral: false,
  memberCount: 2,
  isFavorite: true,
} as const;

export const partnersChannel = {
  _tag: "Channel",
  id: "8e3f4a5b-6c7d-4e8f-8a9b-2c3d4e5f6a7b",
  name: "partners",
  visibility: "public",
  isGeneral: false,
  memberCount: 5,
  slack: { channelName: "partners", shared: true, synced: true },
} as const;

const person = (user: { readonly id: string; readonly name: string }) => ({
  userId: user.id,
  name: user.name,
  image: null,
  isInWorkspace: true,
});

export const notesConversation = {
  _tag: "Conversation",
  id: "9f4a5b6c-7d8e-4f9a-9b0c-3d4e5f6a7b8c",
  people: [person(ada)],
  lastEntryAt: null,
  isNotes: true,
} as const;

export const bramDm = {
  _tag: "Conversation",
  id: "0a5b6c7d-8e9f-4a0b-8c1d-4e5f6a7b8c9d",
  people: [person(ada), person(bram)],
  lastEntryAt: "2026-12-09T09:00:00.000Z",
  isNotes: false,
  lastEntryPreview: { kind: "message", text: "See you at  ten", authorName: "Bram", isSelf: false },
} as const;

export const groupConversation = {
  _tag: "Conversation",
  id: "1b6c7d8e-9f0a-4b1c-9d2e-5f6a7b8c9d0e",
  people: [person(ada), person(bram), person(grace)],
  lastEntryAt: "2026-12-09T10:00:00.000Z",
  isNotes: false,
  isFavorite: false,
  lastEntryPreview: { kind: "file", text: "Shared a file", authorName: "Grace", isSelf: false },
} as const;

export const slackDm = {
  _tag: "Conversation",
  id: "2c7d8e9f-0a1b-4c2d-8e3f-6a7b8c9d0e1f",
  people: [person(ada)],
  slackPeople: [{ id: "U123", name: "Lin", external: true, company: "Globex" }],
  slack: {
    kind: "im",
    external: true,
    broughtInByUserId: ada.id,
    broughtInByName: ada.name,
    linkedAt: "2026-11-01T00:00:00.000Z",
  },
  lastEntryAt: "2026-12-08T10:00:00.000Z",
  isNotes: false,
  lastEntryPreview: { kind: "message", text: "Thanks!", authorName: ada.name, isSelf: true },
} as const;
