import { assert, describe, it } from "@effect/vitest";
import { Option, Schema } from "effect";
import { ChannelsView, type ChannelsViewEncoded } from "../src/index.ts";

const workspace: NonNullable<ChannelsViewEncoded["workspace"]> = {
  accountId: "ada",
  workspaceId: "00000000-0000-4000-8000-000000000001",
  status: "loaded",
  channels: [
    {
      id: "20000000-0000-4000-8000-000000000001",
      name: "general",
      visibility: "public",
      isGeneral: true,
      isInChannel: true,
      isCreator: false,
      memberCount: 3,
      conversation: null,
    },
    {
      id: "20000000-0000-4000-8000-000000000009",
      name: "",
      visibility: "private",
      isGeneral: false,
      isInChannel: true,
      isCreator: false,
      memberCount: 2,
      conversation: {
        people: [
          { userId: "ada", name: "Ada", isYou: true, isInWorkspace: true },
          { userId: "grace", name: "Grace", isYou: false, isInWorkspace: false },
        ],
        isNotes: false,
        lastEntryAt: "2026-11-28T09:30:00.000Z",
      },
    },
  ],
  selectedChannelId: "20000000-0000-4000-8000-000000000001",
  viewedChannel: null,
  people: {
    channelId: "20000000-0000-4000-8000-000000000001",
    status: "loaded",
    people: [
      {
        userId: "ada",
        name: "Ada",
        email: "ada@test.invalid",
        image: null,
        role: "owner",
        isYou: true,
      },
    ],
  },
  browse: null,
  candidates: {
    status: "loaded",
    people: [{ userId: "grace", name: "Grace", email: "grace@test.invalid", role: "member" }],
  },
};

const view: ChannelsViewEncoded = { _tag: "ChannelsView", workspace, notice: null };

describe("ChannelsView", () => {
  it("crosses IPC unchanged", () => {
    const decoded = Schema.decodeUnknownSync(ChannelsView)(view);
    assert.deepStrictEqual(Schema.encodeSync(ChannelsView)(decoded), view);
  });

  it("carries a channel viewed without joining", () => {
    const [general] = workspace.channels;
    const viewed = {
      ...general!,
      id: "20000000-0000-4000-8000-000000000002",
      name: "lounge",
      isGeneral: false,
      isInChannel: false,
    };
    const viewing: ChannelsViewEncoded = {
      ...view,
      workspace: { ...workspace, selectedChannelId: viewed.id, viewedChannel: viewed },
    };
    const decoded = Schema.decodeUnknownSync(ChannelsView)(viewing);
    assert.deepStrictEqual(Schema.encodeSync(ChannelsView)(decoded), viewing);
  });

  it("refuses a visibility or status it does not know", () => {
    const decode = Schema.decodeUnknownOption(ChannelsView);
    const [channel] = workspace.channels;
    assert.isTrue(
      Option.isNone(
        decode({
          ...view,
          workspace: { ...workspace, channels: [{ ...channel, visibility: "secret" }] },
        }),
      ),
    );
    assert.isTrue(
      Option.isNone(decode({ ...view, workspace: { ...workspace, status: "failed" } })),
    );
  });
});
