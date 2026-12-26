import {
  channelDraftPath,
  MessageDraftEnded,
  MessageDraftSaved,
  MessageDraftsList,
  SaveMessageDraftRequest,
  workspaceDraftPath,
  workspaceDraftsPath,
} from "@zeke/shared";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { apiPaths, createApiClient } from "../src/lib/apiClient.ts";
import { readMessageDraftAnswer, readMessageDraftsList } from "../src/lib/wire.ts";
import { uuidOf } from "./chatSamples.ts";
import { fakeFetch, json } from "./fakes.ts";

const updatedAt = "2026-12-26T10:00:00.123Z";
const draft = {
  _tag: "MessageDraft",
  id: uuidOf(1),
  channelId: uuidOf(2),
  channelKind: "channel",
  channelName: "launch",
  channelVisibility: "public",
  people: [],
  slackPeople: [],
  parentMessageId: uuidOf(3),
  text: "Hello @Lin",
  picked: [{ userId: "slack-lin", name: "Lin", slack: true }],
  updatedAt,
};

/** `body` as the server's Schema reads and writes it, so a sample can never drift from it. */
const asSent = <S extends Schema.Codec<unknown, unknown>>(schema: S, body: unknown) =>
  Schema.encodeUnknownSync(schema)(Schema.decodeUnknownSync(schema)(body));

describe("drafts on the wire", () => {
  it("names the shared routes", () => {
    expect(apiPaths.drafts("w 1")).toBe(workspaceDraftsPath("w 1"));
    expect(apiPaths.draft("w 1", "d/1")).toBe(workspaceDraftPath("w 1", "d/1"));
    expect(apiPaths.channelDraft("w 1", "c 1", "d/1")).toBe(channelDraftPath("w 1", "c 1", "d/1"));
  });

  it("reads the list and both answers of a save", () => {
    const list = asSent(MessageDraftsList, { _tag: "MessageDraftsList", drafts: [draft] });
    expect(readMessageDraftsList(list)).toEqual({
      drafts: [
        {
          id: draft.id,
          channelId: draft.channelId,
          parentMessageId: draft.parentMessageId,
          text: draft.text,
          picked: draft.picked,
          updatedAt,
        },
      ],
    });
    expect(
      readMessageDraftAnswer(
        asSent(MessageDraftSaved, { _tag: "MessageDraftSaved", draftId: draft.id, updatedAt }),
      ),
    ).toEqual({ draftId: draft.id, updatedAt });
    expect(
      readMessageDraftAnswer(
        asSent(MessageDraftEnded, { _tag: "MessageDraftEnded", draftId: draft.id }),
      ),
    ).toEqual({ draftId: draft.id, updatedAt: null });
    expect(
      readMessageDraftsList({ _tag: "MessageDraftsList", drafts: [{ ...draft, id: "x" }] }),
    ).toBeUndefined();
    expect(readMessageDraftAnswer({ _tag: "MessageDraftSaved", draftId: draft.id })).toBe(
      undefined,
    );
  });

  it("saves with a body the server reads", async () => {
    const { fetch, requests } = fakeFetch(() =>
      json(200, { _tag: "MessageDraftSaved", draftId: draft.id, updatedAt }),
    );
    const api = createApiClient({
      serverOrigin: "https://work.zeke.so",
      scheme: "zeke-mobile",
      fetch,
    });
    const picked = [{ userId: "slack-lin", name: "Lin", slack: true as const }];
    await api.saveDraft("token", "w1", { ...draft, picked });
    await api.saveDraft("token", "w1", { ...draft, parentMessageId: null, picked: [] });
    const bodies = requests.map(({ body }) =>
      Schema.decodeUnknownSync(SaveMessageDraftRequest)(JSON.parse(body ?? "{}")),
    );
    expect(bodies).toEqual([
      { text: draft.text, parentMessageId: draft.parentMessageId, picked },
      { text: draft.text },
    ]);
  });
});
