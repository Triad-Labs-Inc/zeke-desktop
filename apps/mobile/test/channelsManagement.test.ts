import { channelNameRule } from "@zeke/shared/channelNames";
import { canPostInChannel } from "@zeke/shared/workspacePermissions";
import { describe, expect, it } from "vitest";
import {
  addableMembersOf,
  browseChannelsOf,
  browseNeedle,
  browseRowDetail,
  browseRowsOf,
  browseTabCounts,
  canRemoveMemberFrom,
  channelAbilitiesOf,
  channelDescriptionProblem,
  channelNameProblem,
  createdLine,
  isArchivedChannel,
  isInChannel,
  newChannelOf,
  toChannelName,
} from "../src/lib/channelManagementModel.ts";
import { messageMenu } from "../src/lib/messageModel.ts";
import { defaultViewOptions, homeSections, tabBadges } from "../src/lib/sidebarModel.ts";
import {
  type Channel,
  type ChannelMember,
  type Member,
  readMessage,
  type WorkspaceRole,
} from "../src/lib/wire.ts";
import { createChannelDetailsController } from "../src/state/channelDetailsController.ts";
import { createChannelsBrowseController } from "../src/state/channelsBrowseController.ts";
import { notAllowedProblem } from "../src/state/managementServices.ts";
import { sidebarInputOf, switchedProblem } from "../src/state/workspaceController.ts";
import { adaAuthor, messageBody } from "./chatSamples.ts";
import { adaInAcme, workspaceSnapshot } from "./chatServer.ts";
import { ada, bram, settle } from "./fakes.ts";
import { adaInDesign, managementSetup } from "./managementFakes.ts";
import { generalChannel } from "./shellSamples.ts";

// ---------------------------------------------------------------------------
// Samples.

const channel = (change: Partial<Channel> = {}): Channel => ({
  _tag: "Channel",
  id: "4e9f0a1b-2c3d-4e4f-9a5b-8c9d0e1f2a3b",
  name: "launch",
  visibility: "public",
  isGeneral: false,
  isInChannel: true,
  isCreator: false,
  memberCount: 2,
  slack: null,
  archivedAt: null,
  ...change,
});

const launch = channel();
const general: Channel = { ...generalChannel, isInChannel: true, isCreator: false };
const lobby = channel({
  id: "9a4b5c6d-7e8f-4a9b-8c0d-3e4f5a6b7c8d",
  name: "lobby",
  isInChannel: false,
  description: "Say hello",
});
const vault = channel({
  id: "8b3c4d5e-6f7a-4b8c-9d0e-2f3a4b5c6d7e",
  name: "vault",
  visibility: "private",
});
const oldNews = channel({
  id: "7c2d3e4f-5a6b-4c7d-8e9f-1a2b3c4d5e6f",
  name: "old-news",
  archivedAt: "2026-11-01T00:00:00.000Z",
});

const member = (
  userId: string,
  name: string,
  role: WorkspaceRole,
  accessEndsAt: string | null = null,
): Member => ({
  _tag: "Member",
  userId,
  name,
  email: `${userId}@acme.example`,
  image: null,
  role,
  accessEndsAt,
  joinedAt: "2026-01-01T00:00:00.000Z",
});

const inChannel = (userId: string, name: string, role: WorkspaceRole): ChannelMember => ({
  _tag: "ChannelMember",
  userId,
  name,
  image: null,
  role,
});

const encodedMember = (userId: string, name: string, role: WorkspaceRole) => ({
  ...inChannel(userId, name, role),
  email: `${userId}@acme.example`,
  joinedAt: "2026-01-01T00:00:00.000Z",
});

const now = Date.parse("2026-12-10T12:00:00.000Z");

/** Whether the person may post in `target`, as the conversation and thread screens ask. */
const posting = (target: Channel) =>
  canPostInChannel({ isInChannel: isInChannel(target), isArchived: isArchivedChannel(target) });

/** A day as its ISO date, so the test reads the same in every time zone. */
const day = (iso: string) => iso.slice(0, 10);

// ---------------------------------------------------------------------------
// The model.

describe("channel management model: names and descriptions", () => {
  it("types a name into a channel name's shape and shows the server's rule when it does not fit", () => {
    expect(toChannelName("Plan Budget 2027")).toBe("plan-budget-2027");
    expect(toChannelName("x".repeat(100))).toHaveLength(80);
    expect(channelNameProblem("plan-budget", false)).toBeUndefined();
    expect(channelNameProblem("", false)).toBeUndefined();
    expect(channelNameProblem("", true)).toBe(channelNameRule);
    expect(channelNameProblem("-plan", false)).toBe(channelNameRule);
    expect(channelNameProblem("plan!", false)).toBe(channelNameRule);
    expect(channelNameProblem("café", false)).toBe(channelNameRule);
  });

  it("counts a description as it will be saved and sends a blank one as none", () => {
    expect(channelDescriptionProblem(`  ${"a".repeat(250)}  `)).toBeUndefined();
    expect(channelDescriptionProblem("a".repeat(251))).toBe(
      "A description can be up to 250 characters.",
    );
    expect(channelDescriptionProblem("a\u0000b")).toBe("A description can't hold that character.");
    expect(newChannelOf({ name: "launch", visibility: "private", description: "   " })).toEqual({
      ok: true,
      value: { name: "launch", visibility: "private" },
    });
    expect(
      newChannelOf({ name: "launch", visibility: "public", description: " Ship it " }),
    ).toEqual({
      ok: true,
      value: { name: "launch", visibility: "public", description: "Ship it" },
    });
    expect(newChannelOf({ name: "", visibility: "public", description: "" })).toEqual({
      ok: false,
      problem: channelNameRule,
    });
  });
});

describe("channel management model: Browse channels", () => {
  it("merges the public channels with the person's own, their entry winning, in Home's order", () => {
    const stale = { ...launch, memberCount: 5 };
    const all = browseChannelsOf([stale, lobby, oldNews], [general, launch, vault], true);
    expect(all.map(({ name }) => name)).toEqual([
      "general",
      "launch",
      "lobby",
      "old-news",
      "vault",
    ]);
    expect(all.find(({ id }) => id === launch.id)?.memberCount).toBe(2);
    // Browse says they are in it, their loaded list says not: they left since.
    const left = browseChannelsOf([launch], [general], true);
    expect(left.find(({ id }) => id === launch.id)).toMatchObject({
      isInChannel: false,
      memberCount: 1,
    });
    expect(browseChannelsOf([launch], [], false)[0]?.isInChannel).toBe(true);
  });

  it("puts archived channels under Archived only, and searches names and descriptions", () => {
    const all = browseChannelsOf([lobby, oldNews], [general, launch, vault], true);
    expect(browseTabCounts(all, "")).toEqual({ all: 4, joined: 3, "not-joined": 1, archived: 1 });
    expect(browseRowsOf(all, "archived", "").map(({ name }) => name)).toEqual(["old-news"]);
    expect(browseRowsOf(all, "not-joined", "").map(({ name }) => name)).toEqual(["lobby"]);
    expect(browseNeedle("  #Hello ")).toBe("hello");
    expect(browseRowsOf(all, "all", browseNeedle("#hello")).map(({ name }) => name)).toEqual([
      "lobby",
    ]);
    expect(browseRowDetail(vault)).toBe("Private · 2 people · Joined");
    expect(browseRowDetail(lobby)).toBe("Public · 2 people");
    expect(browseRowDetail({ ...oldNews, memberCount: 1 })).toBe("Public · 1 person · Archived");
  });

  it("leaves archived channels out of Home and its badge", () => {
    const input = sidebarInputOf(workspaceSnapshot({ channels: [general, oldNews] }));
    const channels = homeSections(input, defaultViewOptions).find(({ key }) => key === "channels");
    expect(channels?.rows.map(({ id }) => id)).toEqual([general.id]);
    const unread = sidebarInputOf(
      workspaceSnapshot({
        channels: [oldNews],
        readState: new Map([
          [
            oldNews.id,
            {
              latestSequence: 3,
              lastReadSequence: 1,
              unreadCount: 2,
              mentionCount: 1,
              activityAt: null,
            },
          ],
        ]),
      }),
    );
    expect(tabBadges(unread, []).home).toEqual({ unread: false, mentionCount: 0 });
  });
});

describe("channel management model: who may do what", () => {
  it("lets whoever runs a channel rename, describe, archive and remove, and anyone leave but general", () => {
    expect(channelAbilitiesOf({ ...launch, isCreator: true }, "member")).toEqual({
      rename: true,
      editDescription: true,
      archive: "archive",
      leave: true,
      addPeople: true,
      addGuests: false,
    });
    expect(channelAbilitiesOf(launch, "member")).toEqual({
      rename: false,
      editDescription: false,
      archive: null,
      leave: true,
      addPeople: true,
      addGuests: false,
    });
    expect(channelAbilitiesOf(launch, "admin")).toMatchObject({
      rename: true,
      archive: "archive",
      addGuests: true,
    });
    expect(channelAbilitiesOf(general, "owner")).toEqual({
      rename: false,
      editDescription: true,
      archive: null,
      leave: false,
      addPeople: true,
      addGuests: true,
    });
    expect(channelAbilitiesOf(launch, "guest")).toEqual({
      rename: false,
      editDescription: false,
      archive: null,
      leave: true,
      addPeople: false,
      addGuests: false,
    });
  });

  it("keeps an archived channel read-only, and asks to stop Slack's sync before archiving", () => {
    const archived = { ...oldNews, isCreator: true };
    expect(channelAbilitiesOf(archived, "member")).toEqual({
      rename: false,
      editDescription: false,
      archive: "unarchive",
      leave: true,
      addPeople: false,
      addGuests: false,
    });
    // An admin who only sees a public archived channel may still unarchive it.
    expect(channelAbilitiesOf({ ...oldNews, isInChannel: false }, "admin").archive).toBe(
      "unarchive",
    );
    expect(channelAbilitiesOf({ ...oldNews, isInChannel: false }, "member").archive).toBeNull();
    const synced = { ...launch, isCreator: true, slack: { channelName: "launch", synced: false } };
    expect(channelAbilitiesOf(synced, "member").archive).toBe("stop-sync-first");
    // A row cached before `isCreator` was kept shows no creator's buttons.
    const { isCreator: _isCreator, ...cached } = launch;
    expect(channelAbilitiesOf(cached, "member").rename).toBe(false);
  });

  it("lets nobody post, react or edit in an archived channel, while its author may still delete", () => {
    expect(posting(launch)).toBe(true);
    expect(posting(oldNews)).toBe(false);
    expect(posting(lobby)).toBe(false);

    const mine = readMessage(messageBody(1, { author: adaAuthor }));
    if (mine === undefined) {
      throw new Error("The sample message does not read.");
    }
    const context = {
      viewerId: ada.id,
      role: "member" as const,
      isChannel: true,
      isMember: true,
      inMainList: true,
    };
    expect(messageMenu(mine, { ...context, canPost: posting(launch) })).toMatchObject({
      react: true,
      edit: true,
      delete: "own",
    });
    expect(messageMenu(mine, { ...context, canPost: posting(oldNews) })).toMatchObject({
      react: false,
      edit: false,
      reply: true,
      delete: "own",
      markUnread: true,
    });
  });

  it("removes nobody from general but a guest, never oneself, and only for whoever runs it", () => {
    const grace = inChannel("grace", "Grace", "guest");
    const bramIn = inChannel(bram.id, bram.name, "member");
    expect(canRemoveMemberFrom(general, "admin", ada.id, bramIn)).toBe(false);
    expect(canRemoveMemberFrom(general, "admin", ada.id, grace)).toBe(true);
    expect(canRemoveMemberFrom(launch, "admin", ada.id, inChannel(ada.id, ada.name, "admin"))).toBe(
      false,
    );
    expect(canRemoveMemberFrom(launch, "member", ada.id, bramIn)).toBe(false);
    expect(canRemoveMemberFrom({ ...launch, isCreator: true }, "member", ada.id, bramIn)).toBe(
      true,
    );
  });

  it("offers to add only people not in it, whose access has not ended, and guests only to owners and admins", () => {
    const workspaceMembers = [
      member(ada.id, ada.name, "owner"),
      member(bram.id, bram.name, "member"),
      member("grace", "Grace", "guest"),
      member("gone", "Gone Guest", "guest", "2026-12-01T00:00:00.000Z"),
      member("lin", "Lin", "admin"),
    ];
    const channelMembers = [inChannel(ada.id, ada.name, "owner")];
    const offered = (role: WorkspaceRole, query = "") =>
      addableMembersOf({ channel: launch, role, workspaceMembers, channelMembers, query, now }).map(
        ({ name }) => name,
      );
    expect(offered("admin")).toEqual(["Bram", "Grace", "Lin"]);
    expect(offered("member")).toEqual(["Bram", "Lin"]);
    expect(offered("guest")).toEqual([]);
    expect(offered("admin", "GRA")).toEqual(["Grace"]);
    expect(offered("admin", "lin@acme")).toEqual(["Lin"]);
  });

  it("says who created a channel and when, when the server says", () => {
    expect(
      createdLine({ ...launch, createdByName: "Grace", createdAt: "2026-01-02T03:04:05Z" }, day),
    ).toBe("Created by Grace on 2026-01-02");
    expect(createdLine({ ...launch, createdByName: null }, day)).toBe(
      "Created by someone no longer here",
    );
    expect(createdLine(launch, day)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Browse channels and Create channel.

describe("channels browse controller", () => {
  const publicPath = "GET /api/workspaces/0b6f8f9e-3c1d-4d5e-9a7b-1c2d3e4f5a6b/public-channels";

  it("loads nothing for a guest, whom the server refuses", async () => {
    const setup = managementSetup({ role: "guest" });
    const browse = createChannelsBrowseController(setup.services);
    setup.hub.bind(adaInAcme);
    browse.start();
    await settle();
    expect(setup.requests).toHaveLength(0);
    expect(browse.getSnapshot().status).toBe("idle");
    expect(await browse.create({ name: "x", visibility: "public", description: "" })).toEqual({
      ok: false,
      problem: notAllowedProblem,
    });
  });

  it("loads the public channels and joins one, handing Home the server's lists", async () => {
    const setup = managementSetup({ snapshot: { channels: [general] } });
    setup.answer(publicPath, { _tag: "PublicChannelList", channels: [general, lobby] });
    const joined = { ...lobby, isInChannel: true };
    setup.answer(`POST ${setup.path(`/channels/${lobby.id}/join`)}`, {
      _tag: "ChannelList",
      channels: [general, joined],
      conversations: [],
      unlistedConversationIds: [],
    });
    const browse = createChannelsBrowseController(setup.services);
    setup.hub.bind(adaInAcme);
    browse.start();
    await settle();
    expect(browse.getSnapshot()).toMatchObject({ status: "ready", problem: null });
    expect(browse.getSnapshot().publicChannels.map(({ name }) => name)).toEqual([
      "general",
      "lobby",
    ]);
    const joining = browse.join(lobby.id);
    expect(browse.getSnapshot().joiningId).toBe(lobby.id);
    expect(await browse.join(general.id)).toEqual({
      ok: false,
      problem: "Wait a moment and try again.",
    });
    expect(await joining).toEqual({ ok: true, value: undefined });
    expect(browse.getSnapshot().joiningId).toBeNull();
    expect(setup.hub.getSnapshot().channels.map(({ name }) => name)).toEqual(["general", "lobby"]);
  });

  it("creates a channel checked as the server checks it, and keeps what was typed when the name is taken", async () => {
    const setup = managementSetup();
    setup.answer(publicPath, { _tag: "PublicChannelList", channels: [] });
    const browse = createChannelsBrowseController(setup.services);
    setup.hub.bind(adaInAcme);
    browse.start();
    await settle();
    expect(
      await browse.create({ name: "Bad Name", visibility: "public", description: "" }),
    ).toEqual({ ok: false, problem: channelNameRule });
    expect(setup.asked()).toEqual([publicPath]);

    const createKey = `POST ${setup.path("/channels")}`;
    setup.answer(createKey, { _tag: "ChannelNameTaken", message: "Taken." }, 409);
    expect(await browse.create({ name: "launch", visibility: "public", description: "" })).toEqual({
      ok: false,
      problem: "Another channel has this name.",
    });
    const created = { ...launch, isCreator: true, description: "Ship it" };
    setup.answer(createKey, created);
    expect(
      await browse.create({ name: "launch", visibility: "public", description: "  Ship it " }),
    ).toEqual({ ok: true, value: created });
    expect(JSON.parse(setup.requests.at(-1)?.body ?? "{}")).toEqual({
      name: "launch",
      visibility: "public",
      description: "Ship it",
    });
    expect(setup.put).toEqual([created]);
    expect(browse.getSnapshot().publicChannels).toEqual([created]);
    expect(browse.getSnapshot().creating).toBe(false);
  });

  it("drops a join answered after the person switched workspace, and starts over there", async () => {
    const setup = managementSetup({ snapshot: { channels: [general] } });
    setup.answer(publicPath, { _tag: "PublicChannelList", channels: [general, lobby] });
    const joinKey = `POST ${setup.path(`/channels/${lobby.id}/join`)}`;
    setup.answer(joinKey, {
      _tag: "ChannelList",
      channels: [general, lobby],
      conversations: [],
      unlistedConversationIds: [],
    });
    const browse = createChannelsBrowseController(setup.services);
    setup.hub.bind(adaInAcme);
    browse.start();
    await settle();
    setup.hold(joinKey);
    const joining = browse.join(lobby.id);
    await settle();
    setup.hub.bind(adaInDesign);
    expect(browse.getSnapshot()).toMatchObject({ joiningId: null, publicChannels: [] });
    setup.release(joinKey);
    expect(await joining).toEqual({ ok: false, problem: switchedProblem });
    expect(setup.applied).toEqual([]);
  });

  it("keeps a join in flight through a reload, and a new token for the same workspace keeps the list", async () => {
    const setup = managementSetup({ snapshot: { channels: [general] } });
    setup.answer(publicPath, { _tag: "PublicChannelList", channels: [general, lobby] });
    const joinKey = `POST ${setup.path(`/channels/${lobby.id}/join`)}`;
    setup.answer(joinKey, {
      _tag: "ChannelList",
      channels: [general, lobby],
      conversations: [],
      unlistedConversationIds: [],
    });
    const browse = createChannelsBrowseController(setup.services);
    setup.hub.bind(adaInAcme);
    browse.start();
    await settle();
    setup.hold(joinKey);
    const joining = browse.join(lobby.id);
    await browse.reload();
    setup.hub.bind({ ...adaInAcme, token: "ada-token-2" });
    expect(browse.getSnapshot().publicChannels).toHaveLength(2);
    setup.release(joinKey);
    expect(await joining).toEqual({ ok: true, value: undefined });
    expect(setup.applied).toHaveLength(1);
  });

  it("asks nothing of the server for a channel the person may not join", async () => {
    const setup = managementSetup({ snapshot: { channels: [general] } });
    const archivedLobby = { ...oldNews, isInChannel: false };
    setup.answer(publicPath, { _tag: "PublicChannelList", channels: [general, archivedLobby] });
    const browse = createChannelsBrowseController(setup.services);
    setup.hub.bind(adaInAcme);
    browse.start();
    await settle();
    expect(await browse.join(archivedLobby.id)).toEqual({ ok: false, problem: notAllowedProblem });
    expect(await browse.join(vault.id)).toEqual({ ok: false, problem: notAllowedProblem });
    expect(setup.asked()).toEqual([publicPath]);
  });

  it("loads once the person's role arrives after the screen opened", async () => {
    const setup = managementSetup({ role: null });
    setup.answer(publicPath, { _tag: "PublicChannelList", channels: [general, lobby] });
    const browse = createChannelsBrowseController(setup.services);
    setup.hub.bind(adaInAcme);
    browse.start();
    await settle();
    expect(browse.getSnapshot().status).toBe("idle");
    expect(setup.requests).toHaveLength(0);
    setup.setRole("member");
    browse.roleChanged("member");
    await settle();
    expect(browse.getSnapshot().status).toBe("ready");
    browse.roleChanged("member");
    await settle();
    expect(setup.asked()).toEqual([publicPath]);
  });

  it("hands Home a channel created after Browse closed, while the workspace is the same", async () => {
    const setup = managementSetup();
    setup.answer(publicPath, { _tag: "PublicChannelList", channels: [] });
    const createKey = `POST ${setup.path("/channels")}`;
    const created = { ...launch, isCreator: true };
    setup.answer(createKey, created);
    const browse = createChannelsBrowseController(setup.services);
    setup.hub.bind(adaInAcme);
    browse.start();
    await settle();
    setup.hold(createKey);
    const creating = browse.create({ name: "launch", visibility: "public", description: "" });
    await settle();
    browse.stop();
    setup.release(createKey);
    expect(await creating).toEqual({ ok: false, problem: switchedProblem });
    expect(setup.put).toEqual([created]);

    const moved = managementSetup();
    moved.answer(publicPath, { _tag: "PublicChannelList", channels: [] });
    moved.answer(createKey, created);
    const elsewhere = createChannelsBrowseController(moved.services);
    moved.hub.bind(adaInAcme);
    elsewhere.start();
    await settle();
    moved.hold(createKey);
    const late = elsewhere.create({ name: "launch", visibility: "public", description: "" });
    await settle();
    moved.hub.setSnapshot({ workspaceId: adaInDesign.workspaceId });
    moved.hub.bind(adaInDesign);
    moved.release(createKey);
    expect(await late).toEqual({ ok: false, problem: switchedProblem });
    expect(moved.put).toEqual([]);
  });

  it("tells the session a dead token was seen, and says why the list could not load", async () => {
    const setup = managementSetup();
    setup.answer(publicPath, {}, 401);
    const browse = createChannelsBrowseController(setup.services);
    setup.hub.bind(adaInAcme);
    browse.start();
    await settle();
    expect(setup.ended).toEqual([ada.id]);
    expect(browse.getSnapshot()).toMatchObject({
      status: "error",
      problem: "Your session ended. Sign in again to continue.",
    });
  });
});

// ---------------------------------------------------------------------------
// A channel's details.

describe("channel details controller", () => {
  const membersBody = (members: ReadonlyArray<ReturnType<typeof encodedMember>>) => ({
    _tag: "ChannelMemberList",
    members,
  });
  const adaIn = encodedMember(ada.id, ada.name, "member");
  const bramIn = encodedMember(bram.id, bram.name, "member");

  const detailsSetup = (target: Channel, role: WorkspaceRole = "member") => {
    const setup = managementSetup({
      role,
      snapshot: {
        channels: [general, target],
        members: [
          member(ada.id, ada.name, role),
          member(bram.id, bram.name, "member"),
          member("grace", "Grace", "guest"),
        ],
      },
    });
    setup.answer(`GET ${setup.path(`/channels/${target.id}/members`)}`, membersBody([adaIn]));
    const details = createChannelDetailsController(setup.services, target.id);
    setup.hub.bind(adaInAcme);
    details.start();
    return { ...setup, details, channelPath: setup.path(`/channels/${target.id}`) };
  };

  it("shows the channel from the person's lists and its people", async () => {
    const { details, asked } = detailsSetup(launch);
    await settle();
    expect(details.getSnapshot()).toMatchObject({ status: "ready", channel: launch });
    expect(details.getSnapshot().members?.map(({ name }) => name)).toEqual([ada.name]);
    expect(asked()).toEqual([
      `GET /api/workspaces/${adaInAcme.workspaceId}/channels/${launch.id}/members`,
    ]);
  });

  it("asks nothing of the server for a write the person may not make", async () => {
    const { details, requests } = detailsSetup(launch);
    await settle();
    const before = requests.length;
    expect(await details.rename("new-name")).toEqual({ ok: false, problem: notAllowedProblem });
    expect(await details.setDescription("x")).toEqual({ ok: false, problem: notAllowedProblem });
    expect(await details.setArchived(true)).toEqual({ ok: false, problem: notAllowedProblem });
    expect(await details.removeMember(ada.id)).toEqual({ ok: false, problem: notAllowedProblem });
    expect(await details.addMember("grace")).toEqual({ ok: false, problem: notAllowedProblem });
    expect(requests).toHaveLength(before);
  });

  it("renames, describes and archives a channel its creator runs, showing each answer in Home", async () => {
    const mine = { ...launch, isCreator: true };
    const { details, answer, channelPath, put, requests } = detailsSetup(mine);
    await settle();
    expect(await details.rename("Bad Name")).toEqual({ ok: false, problem: channelNameRule });
    answer(`PATCH ${channelPath}`, { _tag: "ChannelNameTaken", message: "Taken." }, 409);
    expect(await details.rename("design")).toEqual({
      ok: false,
      problem: "Another channel has this name.",
    });
    const renamed = { ...mine, name: "launch-2027" };
    answer(`PATCH ${channelPath}`, renamed);
    expect(await details.rename("launch-2027")).toEqual({ ok: true, value: undefined });
    expect(details.getSnapshot().channel?.name).toBe("launch-2027");

    const described = { ...renamed, description: "What we ship" };
    answer(`PUT ${channelPath}/description`, described);
    expect(await details.setDescription("  What we ship ")).toEqual({ ok: true, value: undefined });
    expect(JSON.parse(requests.at(-1)?.body ?? "{}")).toEqual({ description: "What we ship" });
    // The same description again asks nothing.
    const count = requests.length;
    expect(await details.setDescription("What we ship")).toEqual({ ok: true, value: undefined });
    expect(requests).toHaveLength(count);

    const archived = { ...described, archivedAt: "2026-12-10T12:00:00.000Z" };
    answer(`PUT ${channelPath}/archive`, archived);
    expect(await details.setArchived(true)).toEqual({ ok: true, value: undefined });
    expect(details.getSnapshot().channel?.archivedAt).toBe(archived.archivedAt);
    expect(put.map(({ name }) => name)).toEqual(["launch-2027", "launch-2027", "launch-2027"]);
    // Archived: read-only, so a rename is refused before the server.
    expect(await details.rename("again")).toEqual({ ok: false, problem: notAllowedProblem });
  });

  it("runs one write at a time", async () => {
    const mine = { ...launch, isCreator: true };
    const { details, answer, channelPath, hold, release } = detailsSetup(mine);
    await settle();
    answer(`PATCH ${channelPath}`, { ...mine, name: "one" });
    hold(`PATCH ${channelPath}`);
    const first = details.rename("one");
    expect(details.getSnapshot().busy).toBe("rename");
    expect(await details.setDescription("two")).toEqual({
      ok: false,
      problem: "Wait a moment and try again.",
    });
    release(`PATCH ${channelPath}`);
    expect(await first).toEqual({ ok: true, value: undefined });
    expect(details.getSnapshot().busy).toBeNull();
  });

  it("adds and removes people, guests only for owners and admins, and keeps the count", async () => {
    const { details, answer, channelPath, put, requests } = detailsSetup(
      { ...launch, memberCount: 1 },
      "admin",
    );
    await settle();
    answer(
      `POST ${channelPath}/members`,
      membersBody([adaIn, encodedMember("grace", "Grace", "guest")]),
    );
    expect(await details.addMember("grace")).toEqual({ ok: true, value: undefined });
    expect(JSON.parse(requests.at(-1)?.body ?? "{}")).toEqual({ userId: "grace" });
    expect(details.getSnapshot().members?.map(({ name }) => name)).toEqual([ada.name, "Grace"]);
    expect(put.at(-1)?.memberCount).toBe(2);
    answer(`DELETE ${channelPath}/members/grace`, membersBody([adaIn]));
    expect(await details.removeMember("grace")).toEqual({ ok: true, value: undefined });
    expect(details.getSnapshot().members?.map(({ name }) => name)).toEqual([ada.name]);
    expect(put.at(-1)?.memberCount).toBe(1);
    // Nobody removes themselves: leaving is its own action.
    expect(await details.removeMember(ada.id)).toEqual({ ok: false, problem: notAllowedProblem });
  });

  it("leaves a channel, handing Home the lists without it, and never leaves general", async () => {
    const { details, answer, channelPath, applied } = detailsSetup(launch);
    await settle();
    answer(`POST ${channelPath}/leave`, {
      _tag: "ChannelList",
      channels: [general],
      conversations: [],
      unlistedConversationIds: [],
    });
    expect(await details.leave()).toEqual({ ok: true, value: undefined });
    expect(details.getSnapshot().status).toBe("left");
    expect(applied.map(({ channels }) => channels.map(({ name }) => name))).toEqual([["general"]]);

    const atGeneral = managementSetup({ snapshot: { channels: [general] } });
    const generalDetails = createChannelDetailsController(atGeneral.services, general.id);
    atGeneral.hub.bind(adaInAcme);
    generalDetails.start();
    await settle();
    expect(await generalDetails.leave()).toEqual({ ok: false, problem: notAllowedProblem });
    expect(atGeneral.asked().some((key) => key.endsWith("/leave"))).toBe(false);
  });

  it("finds a public channel the person only sees among Browse's, so an admin may unarchive it", async () => {
    const seen = { ...oldNews, isInChannel: false };
    const setup = managementSetup({ role: "admin", snapshot: { channels: [general] } });
    setup.answer(`GET ${setup.path("/public-channels")}`, {
      _tag: "PublicChannelList",
      channels: [general, seen],
    });
    setup.answer(`GET ${setup.path(`/channels/${seen.id}/members`)}`, membersBody([bramIn]));
    const details = createChannelDetailsController(setup.services, seen.id);
    setup.hub.bind(adaInAcme);
    details.start();
    await settle();
    expect(details.getSnapshot()).toMatchObject({ status: "ready", channel: seen });
    setup.answer(`PUT ${setup.path(`/channels/${seen.id}/archive`)}`, {
      ...seen,
      archivedAt: null,
    });
    expect(await details.setArchived(false)).toEqual({ ok: true, value: undefined });
    expect(details.getSnapshot().channel?.archivedAt).toBeNull();
    // Not in the person's lists, so Home is left alone.
    expect(setup.put).toEqual([]);
  });

  it("says a channel is gone when nobody lists it, or the server no longer shows it", async () => {
    const setup = managementSetup({ snapshot: { channels: [general] } });
    setup.answer(`GET ${setup.path("/public-channels")}`, {
      _tag: "PublicChannelList",
      channels: [],
    });
    const details = createChannelDetailsController(setup.services, vault.id);
    setup.hub.bind(adaInAcme);
    details.start();
    await settle();
    expect(details.getSnapshot().status).toBe("gone");

    const removed = detailsSetup(launch);
    removed.answer(
      `GET ${removed.channelPath}/members`,
      { _tag: "ChannelNotFound", message: "Not found." },
      404,
    );
    await removed.details.reloadMembers();
    expect(removed.details.getSnapshot().status).toBe("gone");
  });

  it("says a channel could not be looked for when offline, not gone, and finds it on Try again", async () => {
    const setup = managementSetup({ snapshot: { channels: [general] } });
    const publicKey = `GET ${setup.path("/public-channels")}`;
    const membersKey = `GET ${setup.path(`/channels/${lobby.id}/members`)}`;
    setup.answer(publicKey, { _tag: "ServiceUnavailable", message: "Down." }, 503);
    setup.answer(membersKey, membersBody([bramIn]));
    const details = createChannelDetailsController(setup.services, lobby.id);
    setup.hub.bind(adaInAcme);
    details.start();
    await settle();
    expect(details.getSnapshot()).toMatchObject({ status: "error", channel: null });
    expect(details.getSnapshot().problem).not.toBeNull();

    setup.answer(publicKey, { _tag: "PublicChannelList", channels: [general, lobby] });
    details.retry();
    expect(details.getSnapshot()).toMatchObject({ status: "loading", problem: null });
    await settle();
    expect(details.getSnapshot()).toMatchObject({ status: "ready", channel: lobby, problem: null });
  });

  it("keeps members added during an older loadMembers request", async () => {
    const mine = { ...launch, isCreator: true };
    const setup = managementSetup({
      role: "member",
      snapshot: {
        channels: [general, mine],
        members: [member(ada.id, ada.name, "member"), member(bram.id, bram.name, "member")],
      },
    });
    const membersKey = `GET ${setup.path(`/channels/${mine.id}/members`)}`;
    setup.answer(membersKey, membersBody([adaIn]));
    setup.hold(membersKey);
    const details = createChannelDetailsController(setup.services, mine.id);
    setup.hub.bind(adaInAcme);
    details.start();

    setup.answer(
      `POST ${setup.path(`/channels/${mine.id}/members`)}`,
      membersBody([adaIn, bramIn]),
    );
    expect(await details.addMember(bram.id)).toEqual({ ok: true, value: undefined });
    expect(details.getSnapshot().members?.map(({ userId }) => userId)).toEqual([ada.id, bram.id]);

    // The earlier GET members response arrives late: it must not overwrite the added member.
    setup.release(membersKey);
    await settle();
    expect(details.getSnapshot().members?.map(({ userId }) => userId)).toEqual([ada.id, bram.id]);
  });

  it("closes after another workspace, dropping a write answered late, and tells the session of a dead token", async () => {
    const mine = { ...launch, isCreator: true };
    const { details, answer, channelPath, hold, release, hub, put } = detailsSetup(mine);
    await settle();
    answer(`PATCH ${channelPath}`, { ...mine, name: "late" });
    hold(`PATCH ${channelPath}`);
    const renaming = details.rename("late");
    await settle();
    hub.bind(adaInDesign);
    expect(details.getSnapshot().status).toBe("closed");
    release(`PATCH ${channelPath}`);
    expect(await renaming).toEqual({ ok: false, problem: switchedProblem });
    expect(put).toEqual([]);
    expect(await details.rename("again")).toEqual({ ok: false, problem: notAllowedProblem });

    const dead = detailsSetup(mine);
    await settle();
    dead.answer(`PUT ${dead.channelPath}/description`, {}, 401);
    expect(await dead.details.setDescription("x")).toEqual({
      ok: false,
      problem: "Your session ended. Sign in again to continue.",
    });
    expect(dead.ended).toEqual([ada.id]);
  });
});
