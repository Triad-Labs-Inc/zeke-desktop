// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import type { WorkspaceRole } from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioPlacesSource } from "../src/renderer/components/studio/studio-places.tsx";
import {
  offeredStudioMentions,
  studioMentionChoicesOf,
  studioMentionKey,
  studioMentionTargetOf,
} from "../src/renderer/lib/studioMentionChoices.ts";
import {
  type StudioPlace,
  studioPlaces,
  studioPlacesOf,
} from "../src/renderer/lib/studioPlaces.ts";
import type { ChannelEntry, ChannelsController } from "../src/renderer/lib/useChannels.ts";
import type { DocsController } from "../src/renderer/lib/useDocs.ts";
import type { MembersController } from "../src/renderer/lib/useMembers.ts";
import type { WorkspacePageController } from "../src/renderer/lib/useWorkspacePage.ts";
import type { AccountWorkspace } from "../src/renderer/lib/workspaces.ts";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const uuidOf = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const viewerId = "ada";

const channel = (id: string, name: string, fields: Partial<ChannelEntry> = {}): ChannelEntry => ({
  id,
  name,
  visibility: "public",
  isGeneral: false,
  isInChannel: true,
  isCreator: false,
  memberCount: 2,
  conversation: null,
  ...fields,
});
const dm = (id: string, names: ReadonlyArray<string>): ChannelEntry =>
  channel(id, "", {
    visibility: "private",
    conversation: {
      people: [viewerId, ...names].map((name) => ({
        userId: name,
        name,
        isYou: name === viewerId,
        isInWorkspace: true,
      })),
      isNotes: names.length === 0,
      lastEntryAt: null,
    },
  });
const source = {
  viewerId,
  spaces: [{ id: uuidOf(1), name: "Design" }],
  docs: [],
  channels: [],
  people: [],
};
const said = (places: ReadonlyArray<StudioPlace>) =>
  places.map(({ title, detail }) => `${title}: ${detail}`);

describe("what of the workspace Studio can name", () => {
  it("says a document's kind and place, and never lists one shared with the person or one it can't place", () => {
    const spaceId = uuidOf(1);
    const places = studioPlacesOf({
      ...source,
      docs: [
        { id: uuidOf(10), title: "Principles", kind: "doc", spaceId, isOwner: false },
        { id: uuidOf(11), title: "Pitch", kind: "slides", spaceId, isOwner: true },
        { id: uuidOf(12), title: "Numbers", kind: "sheets", spaceId, isOwner: true },
        { id: uuidOf(13), title: " ", kind: "whiteboard", spaceId, isOwner: true },
        { id: uuidOf(14), title: "Diary", kind: "doc", spaceId: null, isOwner: true },
        { id: uuidOf(17), title: "Shared with me", kind: "doc", spaceId: null, isOwner: false },
        { id: uuidOf(15), title: "From an older server", kind: "doc", isOwner: true },
        { id: uuidOf(16), title: "Elsewhere", kind: "doc", spaceId: uuidOf(2), isOwner: true },
      ],
    });
    expect(said(places)).toEqual([
      "Design: Space · 4 items",
      "Principles: Doc in Design",
      "Pitch: Slides in Design",
      "Numbers: Sheet in Design",
      "Untitled: Whiteboard in Design",
      "Diary: Doc in Personal",
    ]);
    expect(said(studioPlacesOf(source))).toEqual(["Design: Space · 0 items"]);
  });

  it("lists joined channels, and direct messages by who is in them", () => {
    const places = studioPlacesOf({
      ...source,
      spaces: [],
      channels: [
        channel(uuidOf(20), "launch"),
        channel(uuidOf(21), "leads", { visibility: "private" }),
        channel(uuidOf(22), "random", { isInChannel: false }),
        dm(uuidOf(23), ["Priya", "Jonah"]),
        dm(uuidOf(24), []),
      ],
    });
    expect(said(places)).toEqual([
      "launch: Channel",
      "leads: Private channel",
      "DM with Priya, Jonah: Lets the agent read this DM",
      "ada (you): Lets the agent read this DM",
    ]);
  });
});

describe("what @ offers of it", () => {
  const places = studioPlacesOf({
    ...source,
    channels: [
      ...Array.from({ length: 30 }, (_, index) => channel(uuidOf(100 + index), `team-${index}`)),
      dm(uuidOf(200), ["Tea Marin"]),
    ],
    people: [{ userId: "teaUserId", name: "Tea Marin" }],
  });
  const choices = studioMentionChoicesOf({ chats: [], settledChats: null, projects: [], places });
  const offered = (typed: string) =>
    offeredStudioMentions(choices, typed, null).map(({ title }) => title);

  it("is a few of each kind, with people and their messages only once something is typed", () => {
    expect(offered("tea")).toEqual([
      "team-0",
      "team-1",
      "team-2",
      "Tea Marin",
      "DM with Tea Marin",
    ]);
    expect(offered("")).toEqual(["Design", "team-0", "team-1", "team-2"]);
    expect(offered("nothing like it")).toEqual([]);
  });

  it("has a key for each, which gives back exactly what it stands for", () => {
    for (const { target, key } of choices) {
      expect(studioMentionKey(target)).toBe(key);
      expect(studioMentionTargetOf(key)).toEqual(target);
    }
    for (const key of ["typed", "channel_x", "file_1", `person_`, uuidOf(1)]) {
      expect(studioMentionTargetOf(key)).toBeUndefined();
    }
  });
});

/** A controller with only what the component reads. */
// oxlint-disable-next-line typescript/no-unsafe-type-assertion, typescript/no-unnecessary-type-parameters -- reading anything else fails the test
const partOf = <Whole,>(part: unknown): Whole => part as Whole;
const retry = () => act(() => studioPlaces.getState().retryPeople?.());
const titles = () => studioPlaces.getState().places.map(({ title }) => title);

describe("where Studio has it from", () => {
  const entryAs = (role: WorkspaceRole, id = "w"): AccountWorkspace =>
    partOf({ accountId: viewerId, workspace: { id, name: "W", role } });
  const about = { accountId: viewerId, workspaceId: "w" };
  const controllers = () => {
    const showSpaces = vi.fn<DocsController["showSpaces"]>();
    const openDoc = vi.fn<DocsController["open"]>();
    const go = vi.fn<WorkspacePageController["go"]>();
    const open = vi.fn<WorkspacePageController["open"]>();
    return {
      showSpaces,
      openDoc,
      go,
      open,
      props: {
        channels: partOf<ChannelsController>({
          view: {
            workspace: {
              ...about,
              channels: [channel(uuidOf(20), "launch")],
              candidates: {
                status: "loaded",
                people: [{ userId: "shared", name: "Shares a channel" }],
              },
            },
          },
        }),
        members: partOf<MembersController>({
          view: {
            workspace: {
              ...about,
              members: [
                { userId: "grace", name: "Grace", accessEnded: false },
                { userId: "gone", name: "A guest until May", accessEnded: true },
              ],
            },
          },
        }),
        docs: partOf<DocsController>({
          workspace: { docs: [] },
          spaces: { workspace: { spaces: source.spaces } },
          showSpaces,
          open: openDoc,
        }),
        pages: partOf<WorkspacePageController>({ go, open }),
      },
    };
  };

  /** A new view each time, as Main's are, that has not read whom a guest may message. */
  const withNobody = () =>
    partOf<ChannelsController>({
      act: (work: () => Promise<unknown>) => work(),
      view: { workspace: { ...about, channels: [], candidates: null } },
    });

  it("is the lists the window holds, for as long as Studio is open", () => {
    const { props } = controllers();
    const { unmount, rerender } = render(
      <StudioPlacesSource entry={entryAs("member")} {...props} />,
    );
    expect(titles()).toEqual(["Design", "launch", "Grace"]);
    // Lists still about another workspace are not this one's.
    rerender(<StudioPlacesSource entry={entryAs("member", "x")} {...props} />);
    expect(titles()).toEqual(["Design"]);
    unmount();
    expect(studioPlaces.getState()).toEqual({
      places: [],
      open: null,
      openMessage: null,
      retryPeople: null,
      sendSource: null,
    });
  });

  it("gives a guest only the people they share a channel with", () => {
    render(<StudioPlacesSource entry={entryAs("guest")} {...controllers().props} />);
    expect(titles()).toEqual(["Design", "launch", "Shares a channel"]);
  });

  it("keeps the next workspace's when the window goes from one to another", () => {
    const { props } = controllers();
    const { rerender } = render(
      <StudioPlacesSource key="places x" entry={entryAs("member", "x")} {...props} />,
    );
    expect(titles()).toEqual(["Design"]);
    rerender(<StudioPlacesSource key="places w" entry={entryAs("member")} {...props} />);
    expect(titles()).toEqual(["Design", "launch", "Grace"]);
    expect(studioPlaces.getState().open).not.toBeNull();
  });

  it("asks once for the people a guest shares a channel with, when the window has none", () => {
    const load = vi.fn<(accountId: string, workspaceId: string) => Promise<void>>(() =>
      Promise.resolve(),
    );
    vi.stubGlobal("zeke", { loadConversationCandidates: load });
    const { props } = controllers();
    const show = (role: WorkspaceRole, channels: ChannelsController, id = "w") => (
      <StudioPlacesSource entry={entryAs(role, id)} {...props} channels={channels} />
    );
    const { rerender } = render(show("member", withNobody()));
    // Nor while the channels on hand are still another workspace's.
    rerender(show("guest", withNobody(), "x"));
    expect(load).not.toHaveBeenCalled();
    rerender(show("guest", withNobody()));
    rerender(show("guest", withNobody()));
    expect(load.mock.calls).toEqual([[viewerId, "w"]]);
    rerender(show("guest", props.channels));
    expect(titles()).toEqual(["Design", "launch", "Shares a channel"]);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("asks again for a guest's people when Studio or its message box is next used, and not by itself", async () => {
    const answers: Array<() => void> = [];
    const load = vi.fn<() => Promise<void>>(
      () => new Promise((resolve) => void answers.push(resolve)),
    );
    vi.stubGlobal("zeke", { loadConversationCandidates: load });
    const { props } = controllers();
    const show = (status: "loading" | "unreachable" | null) => (
      <StudioPlacesSource
        entry={entryAs("guest")}
        {...props}
        channels={partOf<ChannelsController>({
          act: (work: () => Promise<unknown>) => work(),
          view: {
            workspace: {
              ...about,
              channels: [],
              candidates: status === null ? null : { status, people: [] },
            },
          },
        })}
      />
    );
    const settle = () => act(async () => answers.pop()?.());

    const first = render(show(null));
    first.rerender(show("loading"));
    retry();
    expect(load).toHaveBeenCalledTimes(1);
    first.rerender(show("unreachable"));
    await settle();
    first.rerender(show("unreachable"));
    expect(load).toHaveBeenCalledTimes(1);

    // The box is used. The list says "unreachable" while it is asked for again.
    retry();
    retry();
    expect(load).toHaveBeenCalledTimes(2);
    await settle();
    first.rerender(show("unreachable"));
    expect(load).toHaveBeenCalledTimes(2);

    // Studio is opened again.
    first.unmount();
    const second = render(show("unreachable"));
    expect(load).toHaveBeenCalledTimes(3);
    await settle();
    second.rerender(<StudioPlacesSource entry={entryAs("guest")} {...props} />);
    expect(titles()).toContain("Shares a channel");
    retry();
    expect(load).toHaveBeenCalledTimes(3);
  });

  it("opens each where it lives, and no person", () => {
    const { props, showSpaces, openDoc, go, open } = controllers();
    render(<StudioPlacesSource entry={entryAs("member")} {...props} />);
    const show = studioPlaces.getState().open!;
    show({ kind: "person", id: "grace" });
    for (const call of [showSpaces, openDoc, go, open]) expect(call).not.toHaveBeenCalled();
    show({ kind: "space", id: "s" });
    expect(showSpaces).toHaveBeenCalledWith({ kind: "space", spaceId: "s" });
    show({ kind: "doc", id: "d" });
    expect(openDoc).toHaveBeenCalledWith("d");
    expect(go.mock.calls).toEqual([["docs"], ["docs"]]);
    show({ kind: "channel", id: "c" });
    show({ kind: "dm", id: "m" });
    expect(open.mock.calls).toEqual([
      [{ place: "home", channelId: "c" }],
      [{ place: "dms", channelId: "m" }],
    ]);
  });
});
