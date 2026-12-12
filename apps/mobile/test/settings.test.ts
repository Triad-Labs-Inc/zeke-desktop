import { retentionChoices } from "@zeke/shared/messageRetention";
import { describe, expect, it } from "vitest";
import type { AppConfig } from "../src/lib/appConfig.ts";
import { diagnosticsRowsOf, serverHostOf } from "../src/lib/diagnostics.ts";
import {
  accessEndLine,
  accessEndsAtFor,
  canManage,
  conversationUserIdsOf,
  hasAccessEnded,
  manageAbilitiesOf,
  memberNeedle,
  memberRowDetail,
  memberRowName,
  memberSectionsOf,
  removeMemberConfirmation,
} from "../src/lib/membersModel.ts";
import { visibleLinkPreviewsOf } from "../src/lib/messageModel.ts";
import type {
  Channel,
  LinkPreview,
  Member,
  Workspace,
  WorkspaceList,
  WorkspaceRole,
} from "../src/lib/wire.ts";
import {
  canSetChannelRetention,
  channelKeepOf,
  channelRetentionOptionLabel,
  channelRetentionOptions,
  isShorterRetention,
  leaveWorkspaceConfirmation,
  linkPreviewsOn,
  retentionConfirmation,
  storageAccessibilityValue,
  storageAmountsOf,
  storageLineOf,
  storagePercentOf,
  storageUsedWordsOf,
  workspaceKeepOf,
  workspaceSettingsAbilitiesOf,
} from "../src/lib/workspaceSettingsModel.ts";
import { createChannelDetailsController } from "../src/state/channelDetailsController.ts";
import { busyProblem, notAllowedProblem } from "../src/state/managementServices.ts";
import { createMembersController } from "../src/state/membersController.ts";
import { switchedProblem, type WorkspaceBinding } from "../src/state/workspaceController.ts";
import {
  createWorkspaceSettingsController,
  type WorkspaceSettingsServices,
} from "../src/state/workspaceSettingsController.ts";
import { adaInAcme } from "./chatServer.ts";
import { acmeWorkspace, ada, bram, designWorkspace, settle } from "./fakes.ts";
import { adaInDesign, managementSetup } from "./managementFakes.ts";
import { generalChannel } from "./shellSamples.ts";

// ---------------------------------------------------------------------------
// Samples.

const now = Date.parse("2026-12-10T12:00:00.000Z");

const person = (
  userId: string,
  name: string,
  role: WorkspaceRole,
  accessEndsAt: string | null = null,
): Member => ({
  _tag: "Member",
  userId,
  name,
  email: `${name.toLowerCase()}@acme.example`,
  image: null,
  role,
  accessEndsAt,
  joinedAt: "2026-01-01T00:00:00.000Z",
});

const adaOwner = person(ada.id, "Ada", "owner");
const bramAdmin = person(bram.id, "Bram", "admin");
const cyd = person("cydUser03", "Cyd", "member");
const dee = person("deeUser04", "Dee", "guest", "2027-01-31T23:59:59.999Z");
const eli = person("eliUser05", "Eli", "guest");
const people = [adaOwner, bramAdmin, cyd, dee, eli];

const storage = {
  _tag: "WorkspaceStorage",
  usedBytes: 38_200_000_000,
  limitBytes: 400_000_000_000,
  members: 8,
} as const;

/** A recorded request's JSON body, as the server reads it. */
const bodyOf = (body: string | undefined): unknown => {
  if (body === undefined) {
    return undefined;
  }
  const parsed: unknown = JSON.parse(body);
  return parsed;
};

const workspacePath = (tail = "") => `/api/workspaces/${acmeWorkspace.id}${tail}`;

// ---------------------------------------------------------------------------
// The models.

describe("workspace settings model", () => {
  it("gives each role only what the shared permissions allow", () => {
    expect(workspaceSettingsAbilitiesOf("owner")).toEqual({
      rename: true,
      linkPreviews: true,
      retention: true,
      storage: true,
      leave: false,
      publicDocLinks: true,
    });
    expect(workspaceSettingsAbilitiesOf("admin")).toEqual({
      rename: false,
      linkPreviews: true,
      retention: true,
      storage: true,
      leave: true,
      publicDocLinks: true,
    });
    for (const role of ["member", "guest"] as const) {
      expect(workspaceSettingsAbilitiesOf(role)).toEqual({
        rename: false,
        linkPreviews: false,
        retention: false,
        storage: false,
        leave: true,
        publicDocLinks: false,
      });
    }
  });

  it("reads a workspace from an older server as previews on and messages kept forever", () => {
    const older: Workspace = { ...acmeWorkspace };
    expect(linkPreviewsOn(older)).toBe(true);
    expect(linkPreviewsOn({ linkPreviews: false })).toBe(false);
    expect(workspaceKeepOf(older)).toBe("forever");
    expect(workspaceKeepOf({ messageRetention: "30d" })).toBe("30d");
  });

  it("hides link preview cards when workspace previews are off or the message is deleted", () => {
    const preview: LinkPreview = {
      position: 0,
      source: "page",
      url: "https://example.com/notes",
      state: "ready",
      siteName: "Example",
      title: "Notes",
      hasImage: false,
      hasIcon: false,
    };
    const cachedMessage = { linkPreviews: [preview], deletedAt: null };
    expect(visibleLinkPreviewsOf(cachedMessage, linkPreviewsOn({ linkPreviews: true }))).toEqual([
      preview,
    ]);
    expect(visibleLinkPreviewsOf(cachedMessage, linkPreviewsOn({ linkPreviews: false }))).toEqual(
      [],
    );
    expect(
      visibleLinkPreviewsOf(
        { linkPreviews: [preview], deletedAt: "2026-12-09T00:00:00.000Z" },
        true,
      ),
    ).toEqual([]);
  });

  it("asks first only for a shorter time, in the desktop app's words", () => {
    expect(isShorterRetention("forever", "2y")).toBe(true);
    expect(isShorterRetention("30d", "7d")).toBe(true);
    expect(isShorterRetention("7d", "forever")).toBe(false);
    expect(isShorterRetention("90d", "90d")).toBe(false);
    expect(
      retentionConfirmation({ workspaceName: "Acme", channelName: null }, "90d", "A note."),
    ).toEqual({
      title: "Keep messages for 90 days?",
      message:
        "Messages older than 90 days will be deleted for everyone in Acme, starting within the hour. This can't be undone.\n\nA note.",
      action: "Delete older messages",
    });
    expect(
      retentionConfirmation({ workspaceName: "Acme", channelName: "design" }, "7d", null),
    ).toMatchObject({
      title: "Keep messages in #design for 7 days?",
      message:
        "Messages older than 7 days will be deleted for everyone in #design, starting within the hour. This can't be undone.",
    });
  });

  it("works out what a channel keeps from its own choice and the workspace's current one", () => {
    const following: Channel = { ...generalChannel, messageRetention: { own: null, keep: "1y" } };
    const own: Channel = { ...generalChannel, messageRetention: { own: "30d", keep: "30d" } };
    // The cached `keep` is as old as the channel list: the workspace's choice now wins.
    expect(channelKeepOf(following, "90d")).toBe("90d");
    expect(channelKeepOf(own, "forever")).toBe("30d");
    expect(channelKeepOf(generalChannel, "6m")).toBe("6m");
    expect(channelRetentionOptions).toEqual([null, ...retentionChoices]);
    expect(channelRetentionOptionLabel(null, "1y")).toBe("Workspace setting · 1 year");
    expect(channelRetentionOptionLabel("7d", "1y")).toBe("7 days");
    expect(canSetChannelRetention(own, "owner")).toBe(true);
    expect(canSetChannelRetention(own, "admin")).toBe(true);
    expect(canSetChannelRetention(own, "member")).toBe(false);
    expect(canSetChannelRetention(own, "guest")).toBe(false);
    // A server before it says nothing about what the channel keeps.
    expect(canSetChannelRetention(generalChannel, "owner")).toBe(false);
  });

  it("writes the storage meter as the desktop app does", () => {
    expect(storageAmountsOf(storage)).toEqual({ used: "38.2 GB", limit: "400 GB" });
    expect(storagePercentOf(storage)).toBeCloseTo(9.55, 5);
    expect(storageUsedWordsOf(storage)).toBe("9.6% used");
    expect(storageUsedWordsOf({ ...storage, usedBytes: 0 })).toBe("0% used");
    expect(storageUsedWordsOf({ ...storage, usedBytes: 1_000_000 })).toBe("<1% used");
    expect(storageUsedWordsOf({ ...storage, usedBytes: 399_000_000_000 })).toBe(">99% used");
    // Members leaving can leave the pool over its limit: the bar stops full.
    expect(storagePercentOf({ ...storage, usedBytes: 500_000_000_000 })).toBe(100);
    expect(storageUsedWordsOf({ ...storage, usedBytes: 500_000_000_000 })).toBe("100% used");
    expect(storageLineOf(storage)).toBe(
      "50 GB for each of the 8 members, shared by the workspace. Copies of Slack files count. Deleting messages frees space.",
    );
    expect(storageLineOf({ ...storage, members: 1, limitBytes: 50_000_000_000 })).toBe(
      "50 GB for the workspace. Copies of Slack files count. Deleting messages frees space.",
    );
    expect(storageAccessibilityValue(storage)).toBe("38.2 / 400 GB, 9.6% used");
  });

  it("says what leaving drops of the messages waiting to send", () => {
    expect(leaveWorkspaceConfirmation("Acme", 0)).toEqual({
      title: "Leave Acme?",
      message: "You lose access to it at once. To come back, you need a new invite.",
      action: "Leave",
    });
    expect(leaveWorkspaceConfirmation("Acme", 2)).toMatchObject({
      message:
        "You lose access to it at once. To come back, you need a new invite. 2 messages waiting to send here will be deleted.",
      action: "Leave anyway",
    });
    expect(leaveWorkspaceConfirmation("Acme", 1).message).toContain("1 message waiting");
  });
});

describe("members model", () => {
  it("groups people by role in the server's order, leaving out empty groups", () => {
    const sections = memberSectionsOf(people, "");
    expect(sections.map(({ title, data }) => [title, data.map(({ name }) => name)])).toEqual([
      ["Owners", ["Ada"]],
      ["Admins", ["Bram"]],
      ["Members", ["Cyd"]],
      ["Guests", ["Dee", "Eli"]],
    ]);
    expect(memberSectionsOf([cyd], "").map(({ key }) => key)).toEqual(["member"]);
    expect(memberSectionsOf([], "")).toEqual([]);
  });

  it("narrows by name or email, ignoring case and spaces around it", () => {
    expect(memberNeedle("  DEE ")).toBe("dee");
    const byName = memberSectionsOf(people, memberNeedle(" BR"));
    expect(byName.flatMap(({ data }) => data.map(({ name }) => name))).toEqual(["Bram"]);
    const byEmail = memberSectionsOf(people, memberNeedle("eli@acme"));
    expect(byEmail.flatMap(({ data }) => data.map(({ name }) => name))).toEqual(["Eli"]);
    expect(memberSectionsOf(people, memberNeedle("nobody"))).toEqual([]);
  });

  it("says a guest's end date, ended or not, and marks the person's own row", () => {
    expect(hasAccessEnded(dee, now)).toBe(false);
    expect(hasAccessEnded({ accessEndsAt: "2026-12-01T00:00:00.000Z" }, now)).toBe(true);
    expect(accessEndLine(dee, now)).toMatch(/^Access ends /);
    expect(accessEndLine({ accessEndsAt: "2026-12-01T00:00:00.000Z" }, now)).toMatch(
      /^Access ended /,
    );
    expect(accessEndLine(eli, now)).toBeNull();
    expect(memberRowDetail(cyd, now)).toBe("Member");
    expect(memberRowDetail(dee, now)).toMatch(/^Guest · Access ends /);
    expect(memberRowName(adaOwner, ada.id)).toBe("Ada (you)");
    expect(memberRowName(cyd, ada.id)).toBe("Cyd");
  });

  it("opens the person's notes from their own row, and a one-to-one from anyone else's", () => {
    expect(conversationUserIdsOf(adaOwner, ada.id)).toEqual([]);
    expect(conversationUserIdsOf(cyd, ada.id)).toEqual([cyd.userId]);
  });

  it("lets the owner run everyone but themselves", () => {
    const owner = { userId: ada.id, role: "owner" as const };
    expect(manageAbilitiesOf(owner, bramAdmin)).toEqual({
      roles: ["member", "guest"],
      accessEnd: false,
      remove: true,
    });
    expect(manageAbilitiesOf(owner, cyd)).toEqual({
      roles: ["admin", "guest"],
      accessEnd: false,
      remove: true,
    });
    expect(manageAbilitiesOf(owner, dee)).toEqual({
      roles: ["admin", "member"],
      accessEnd: true,
      remove: true,
    });
    expect(canManage(owner, adaOwner)).toBe(false);
  });

  it("lets an admin move people between member and guest, never touch the owner or admins", () => {
    const admin = { userId: bram.id, role: "admin" as const };
    expect(manageAbilitiesOf(admin, cyd)).toEqual({
      roles: ["guest"],
      accessEnd: false,
      remove: true,
    });
    expect(manageAbilitiesOf(admin, dee)).toEqual({
      roles: ["member"],
      accessEnd: true,
      remove: true,
    });
    expect(canManage(admin, adaOwner)).toBe(false);
    expect(canManage(admin, bramAdmin)).toBe(false);
    expect(canManage(admin, { ...bramAdmin, userId: "otherAdmin" })).toBe(false);
  });

  it("lets members and guests manage nobody", () => {
    for (const role of ["member", "guest"] as const) {
      const viewer = { userId: "viewer", role };
      for (const target of people) {
        expect({ role, target: target.name, can: canManage(viewer, target) }).toEqual({
          role,
          target: target.name,
          can: false,
        });
      }
    }
  });

  it("ends a guest's access at the end of a local day, as Invite people does", () => {
    const end = new Date(accessEndsAtFor("30", now));
    expect([end.getHours(), end.getMinutes(), end.getSeconds(), end.getMilliseconds()]).toEqual([
      23, 59, 59, 999,
    ]);
    expect(end.getTime()).toBeGreaterThan(now + 29 * 24 * 60 * 60 * 1000);
    expect(removeMemberConfirmation("Cyd", "Acme")).toEqual({
      title: "Remove Cyd?",
      message: "They lose access to Acme at once. They can come back only with a new invite.",
      action: "Remove",
    });
  });
});

describe("diagnostics", () => {
  const config: AppConfig = {
    build: "installed",
    scheme: "zeke-mobile",
    bundleId: "so.zeke.mobile",
    serverOrigin: "https://work.zeke.so",
    version: "0.1.0",
  };

  it("shows the version, the build and the server's host, and nothing of a session", () => {
    expect(diagnosticsRowsOf(config)).toEqual([
      { label: "Version", value: "0.1.0" },
      { label: "Build", value: "Release" },
      { label: "Server", value: "work.zeke.so" },
    ]);
    const { version: _version, ...unversioned } = config;
    const development = diagnosticsRowsOf({
      ...unversioned,
      build: "development",
      serverOrigin: "http://localhost:1337",
    });
    expect(development).toEqual([
      { label: "Version", value: "Unknown" },
      { label: "Build", value: "Development" },
      { label: "Server", value: "localhost:1337" },
    ]);
    expect(serverHostOf("https://work.zeke.so")).toBe("work.zeke.so");
  });
});

// ---------------------------------------------------------------------------
// Workspace settings' controller.

const settingsSetup = (
  options: { readonly role?: WorkspaceRole | null; readonly workspace?: Workspace } = {},
) => {
  const setup = managementSetup({ role: options.role === undefined ? "owner" : options.role, now });
  let entry: Workspace | null = options.workspace ?? { ...acmeWorkspace };
  const saved: Array<{ binding: WorkspaceBinding; workspace: Workspace }> = [];
  const left: Array<{ binding: WorkspaceBinding; remaining: WorkspaceList }> = [];
  let workspacesChanged = 0;
  const services: WorkspaceSettingsServices = {
    ...setup.services,
    currentWorkspace: () => entry,
    savedWorkspace: (binding, workspace) => {
      saved.push({ binding, workspace });
      entry = workspace;
    },
    leftWorkspace: (binding, remaining) => {
      left.push({ binding, remaining });
      return Promise.resolve();
    },
    workspacesChanged: () => {
      workspacesChanged += 1;
    },
    unsentCount: () => Promise.resolve(2),
  };
  setup.answer(`GET ${workspacePath("/storage")}`, storage);
  const settings = createWorkspaceSettingsController(services);
  return {
    ...setup,
    settings,
    saved,
    left,
    workspacesChanged: () => workspacesChanged,
    setEntry: (next: Workspace | null) => {
      entry = next;
    },
    open: () => {
      setup.hub.bind(adaInAcme);
      settings.start();
    },
  };
};

describe("workspace settings controller", () => {
  it("renames the workspace for the owner and hands the session what the server answered", async () => {
    const setup = settingsSetup();
    setup.open();
    const renamed = { ...acmeWorkspace, name: "Acme Labs" };
    setup.answer(`PATCH ${workspacePath()}`, renamed);
    expect(await setup.settings.rename("  Acme Labs  ")).toEqual({ ok: true, value: undefined });
    expect(setup.saved).toEqual([{ binding: adaInAcme, workspace: renamed }]);
    const request = setup.requests.find(({ method }) => method === "PATCH");
    expect(bodyOf(request?.body)).toEqual({
      name: "Acme Labs",
    });
  });

  it("checks the name and the role before asking, and asks nothing for the same name", async () => {
    const setup = settingsSetup();
    setup.open();
    await settle();
    const before = setup.requests.length;
    expect(await setup.settings.rename("   ")).toEqual({
      ok: false,
      problem: "Give the workspace a name.",
    });
    expect(await setup.settings.rename("a".repeat(81))).toMatchObject({ ok: false });
    expect(await setup.settings.rename(" Acme ")).toEqual({ ok: true, value: undefined });
    for (const role of ["admin", "member", "guest"] as const) {
      setup.setRole(role);
      expect(await setup.settings.rename("Elsewhere")).toEqual({
        ok: false,
        problem: notAllowedProblem,
      });
    }
    expect(setup.requests).toHaveLength(before);
  });

  it("says a name the server refuses in plain words", async () => {
    const setup = settingsSetup();
    setup.open();
    setup.answer(
      `PATCH ${workspacePath()}`,
      { _tag: "InvalidWorkspaceRequest", message: "Bad name." },
      400,
    );
    expect(await setup.settings.rename("Fine here")).toEqual({
      ok: false,
      problem: "That name can't be used for a workspace. Try another.",
    });
    expect(setup.saved).toEqual([]);
  });

  it("turns link previews off for owners and admins only, and asks nothing when already so", async () => {
    for (const role of ["owner", "admin"] as const) {
      const setup = settingsSetup({ role });
      setup.open();
      setup.answer(`PUT ${workspacePath("/link-previews")}`, {
        ...acmeWorkspace,
        linkPreviews: false,
      });
      expect(await setup.settings.setLinkPreviews(true)).toEqual({ ok: true, value: undefined });
      expect(setup.asked()).not.toContain(`PUT ${workspacePath("/link-previews")}`);
      expect(await setup.settings.setLinkPreviews(false)).toEqual({ ok: true, value: undefined });
      expect(setup.saved.map(({ workspace }) => workspace.linkPreviews)).toEqual([false]);
    }
    for (const role of ["member", "guest"] as const) {
      const setup = settingsSetup({ role });
      setup.open();
      expect(await setup.settings.setLinkPreviews(false)).toEqual({
        ok: false,
        problem: notAllowedProblem,
      });
      expect(setup.asked()).not.toContain(`PUT ${workspacePath("/link-previews")}`);
    }
  });

  it("sets how long the workspace keeps messages for owners and admins only", async () => {
    const setup = settingsSetup({ role: "admin" });
    setup.open();
    setup.answer(`PUT ${workspacePath("/message-retention")}`, {
      ...acmeWorkspace,
      messageRetention: "90d",
    });
    expect(await setup.settings.setRetention("forever")).toEqual({ ok: true, value: undefined });
    expect(await setup.settings.setRetention("90d")).toEqual({ ok: true, value: undefined });
    expect(setup.saved.map(({ workspace }) => workspace.messageRetention)).toEqual(["90d"]);
    const request = setup.requests.find(({ method }) => method === "PUT");
    expect(bodyOf(request?.body)).toEqual({
      keep: "90d",
    });
    // The session now holds 90 days: the same choice again asks nothing.
    expect(await setup.settings.setRetention("90d")).toEqual({ ok: true, value: undefined });
    expect(setup.asked().filter((key) => key.startsWith("PUT"))).toHaveLength(1);
    setup.setRole("member");
    expect(await setup.settings.setRetention("7d")).toEqual({
      ok: false,
      problem: notAllowedProblem,
    });
  });

  it("loads storage for owners and admins, and never for members or guests", async () => {
    for (const role of ["owner", "admin"] as const) {
      const setup = settingsSetup({ role });
      setup.open();
      await settle();
      expect(setup.settings.getSnapshot().storage).toEqual({
        status: "ready",
        storage,
        problem: null,
      });
    }
    for (const role of ["member", "guest"] as const) {
      const setup = settingsSetup({ role });
      setup.open();
      await settle();
      expect(setup.asked()).toEqual([]);
      expect(setup.settings.getSnapshot().storage.status).toBe("idle");
    }
  });

  it("tries storage again after it failed, and forgets it once the role may not see it", async () => {
    const setup = settingsSetup({ role: "admin" });
    setup.answer(`GET ${workspacePath("/storage")}`, {}, 503);
    setup.open();
    await settle();
    expect(setup.settings.getSnapshot().storage).toEqual({
      status: "error",
      storage: null,
      problem: "Zeke isn't available right now. Try again in a moment.",
    });
    setup.answer(`GET ${workspacePath("/storage")}`, storage);
    await setup.settings.reloadStorage();
    expect(setup.settings.getSnapshot().storage.status).toBe("ready");
    setup.setRole("member");
    setup.settings.roleChanged("member");
    expect(setup.settings.getSnapshot().storage).toEqual({
      status: "idle",
      storage: null,
      problem: null,
    });
  });

  it("loads storage once the role arrives", async () => {
    const setup = settingsSetup({ role: null });
    setup.open();
    await settle();
    expect(setup.asked()).toEqual([]);
    setup.setRole("owner");
    setup.settings.roleChanged("owner");
    await settle();
    expect(setup.settings.getSnapshot().storage.status).toBe("ready");
  });

  it("drops a storage answer and a write's answer from before a switch of workspace", async () => {
    const setup = settingsSetup();
    const storageKey = `GET ${workspacePath("/storage")}`;
    const renameKey = `PATCH ${workspacePath()}`;
    setup.hold(storageKey);
    setup.hold(renameKey);
    setup.answer(renameKey, { ...acmeWorkspace, name: "Too late" });
    setup.open();
    await settle();
    const renaming = setup.settings.rename("Too late");
    await settle();
    expect(setup.settings.getSnapshot().busy).toBe("rename");
    setup.hub.bind(adaInDesign);
    setup.setEntry({ ...designWorkspace });
    setup.release(storageKey);
    setup.release(renameKey);
    expect(await renaming).toEqual({ ok: false, problem: switchedProblem });
    await settle();
    expect(setup.saved).toEqual([]);
    expect(setup.settings.getSnapshot().busy).toBeNull();
    // Design's storage is its own load; Acme's late answer never showed.
    expect(setup.asked()).toContain(`GET /api/workspaces/${designWorkspace.id}/storage`);
  });

  it("keeps what it showed for a new token of the same workspace", async () => {
    const setup = settingsSetup();
    setup.open();
    await settle();
    const asked = setup.asked().length;
    setup.hub.bind({ ...adaInAcme, token: "ada-token-2" });
    await settle();
    expect(setup.asked()).toHaveLength(asked);
    expect(setup.settings.getSnapshot().storage.status).toBe("ready");
  });

  it("runs one write at a time", async () => {
    const setup = settingsSetup();
    setup.open();
    const key = `PUT ${workspacePath("/link-previews")}`;
    setup.hold(key);
    setup.answer(key, { ...acmeWorkspace, linkPreviews: false });
    const first = setup.settings.setLinkPreviews(false);
    await settle();
    expect(await setup.settings.setRetention("7d")).toEqual({ ok: false, problem: busyProblem });
    setup.release(key);
    expect(await first).toEqual({ ok: true, value: undefined });
  });

  it("tells the session about a dead token, and reloads the workspaces when it is gone", async () => {
    const setup = settingsSetup();
    setup.open();
    setup.answer(`PUT ${workspacePath("/message-retention")}`, {}, 401);
    expect(await setup.settings.setRetention("7d")).toEqual({
      ok: false,
      problem: "Your session ended. Sign in again to continue.",
    });
    expect(setup.ended).toEqual([ada.id]);
    setup.answer(
      `PUT ${workspacePath("/message-retention")}`,
      { _tag: "WorkspaceNotFound", message: "Gone." },
      404,
    );
    expect(await setup.settings.setRetention("7d")).toEqual({
      ok: false,
      problem: "You're no longer in this workspace.",
    });
    expect(setup.workspacesChanged()).toBe(1);
  });

  it("lets anyone but the owner leave, and hands the session the workspaces left", async () => {
    const owner = settingsSetup();
    owner.open();
    expect(await owner.settings.leave()).toEqual({ ok: false, problem: notAllowedProblem });
    expect(owner.asked()).not.toContain(`POST ${workspacePath("/leave")}`);

    for (const role of ["admin", "member", "guest"] as const) {
      const setup = settingsSetup({ role });
      setup.open();
      const remaining = { _tag: "WorkspaceList", workspaces: [designWorkspace] } as const;
      setup.answer(`POST ${workspacePath("/leave")}`, remaining);
      expect(await setup.settings.unsentCount()).toBe(2);
      expect(await setup.settings.leave()).toEqual({ ok: true, value: undefined });
      expect(setup.left).toEqual([{ binding: adaInAcme, remaining }]);
      expect(setup.settings.getSnapshot().left).toBe(true);
      // Nothing more is written for a workspace left.
      expect(await setup.settings.setRetention("7d")).toMatchObject({ ok: false });
    }
  });
});

// ---------------------------------------------------------------------------
// The Members screen's controller.

const membersSetup = (role: WorkspaceRole | null = "owner") => {
  const setup = managementSetup({ role, now, snapshot: { members: people } });
  const members = createMembersController(setup.services);
  setup.hub.bind(adaInAcme);
  members.start();
  return { ...setup, members };
};

const memberPath = (userId: string) => workspacePath(`/members/${userId}`);

describe("members controller", () => {
  it("changes a role the viewer may give, and shows the server's answer in the workspace", async () => {
    const setup = membersSetup("owner");
    const promoted = { ...cyd, role: "admin" as const };
    setup.answer(`PATCH ${memberPath(cyd.userId)}`, promoted);
    expect(await setup.members.changeRole(cyd.userId, "admin")).toEqual({
      ok: true,
      value: undefined,
    });
    expect(setup.putPeople).toEqual([promoted]);
    expect(setup.hub.getSnapshot().members.find(({ userId }) => userId === cyd.userId)?.role).toBe(
      "admin",
    );
    const request = setup.requests.find(({ method }) => method === "PATCH");
    expect(bodyOf(request?.body)).toEqual({
      role: "admin",
    });
  });

  it("refuses, without asking, what the shared permissions refuse", async () => {
    const admin = membersSetup("admin");
    expect(await admin.members.changeRole(cyd.userId, "admin")).toEqual({
      ok: false,
      problem: notAllowedProblem,
    });
    expect(await admin.members.remove(bramAdmin.userId)).toMatchObject({ ok: false });
    expect(await admin.members.remove(adaOwner.userId)).toMatchObject({ ok: false });
    expect(await admin.members.setAccessEnd(cyd.userId, "7")).toMatchObject({ ok: false });
    expect(admin.requests).toHaveLength(0);

    const owner = membersSetup("owner");
    // Nobody changes their own role or removes themselves here.
    expect(await owner.members.changeRole(ada.id, "member")).toMatchObject({ ok: false });
    expect(await owner.members.remove(ada.id)).toMatchObject({ ok: false });
    // The role they already have is no change.
    expect(await owner.members.changeRole(cyd.userId, "member")).toMatchObject({ ok: false });
    expect(await owner.members.changeRole("unknownUser", "guest")).toMatchObject({ ok: false });
    expect(owner.requests).toHaveLength(0);

    for (const role of ["member", "guest", null] as const) {
      const setup = membersSetup(role);
      expect(await setup.members.changeRole(dee.userId, "member")).toMatchObject({ ok: false });
      expect(await setup.members.setAccessEnd(dee.userId, "30")).toMatchObject({ ok: false });
      expect(await setup.members.remove(dee.userId)).toMatchObject({ ok: false });
      expect(setup.requests).toHaveLength(0);
    }
  });

  it("sets, moves and clears a guest's last day at the end of a local day", async () => {
    const setup = membersSetup("admin");
    const moved = { ...dee, accessEndsAt: accessEndsAtFor("30", now) };
    setup.answer(`PATCH ${memberPath(dee.userId)}`, moved);
    expect(await setup.members.setAccessEnd(dee.userId, "30")).toEqual({
      ok: true,
      value: undefined,
    });
    expect(setup.hub.getSnapshot().members.find(({ userId }) => userId === dee.userId)).toEqual(
      moved,
    );
    setup.answer(`PATCH ${memberPath(dee.userId)}`, { ...dee, accessEndsAt: null });
    expect(await setup.members.setAccessEnd(dee.userId, null)).toEqual({
      ok: true,
      value: undefined,
    });
    const bodies = setup.requests.map(({ body }) => bodyOf(body));
    expect(bodies).toEqual([{ accessEndsAt: accessEndsAtFor("30", now) }, { accessEndsAt: null }]);
    // Eli has no end date: clearing it again asks nothing.
    expect(await setup.members.setAccessEnd(eli.userId, null)).toEqual({
      ok: true,
      value: undefined,
    });
    expect(setup.requests).toHaveLength(2);
  });

  it("removes someone, and the workspace shows the people the server answered", async () => {
    const setup = membersSetup("owner");
    const remaining = people.filter(({ userId }) => userId !== bramAdmin.userId);
    setup.answer(`DELETE ${memberPath(bramAdmin.userId)}`, {
      _tag: "MemberList",
      members: remaining,
    });
    expect(await setup.members.remove(bramAdmin.userId)).toEqual({ ok: true, value: undefined });
    expect(setup.putPeople).toEqual([remaining]);
    expect(setup.hub.getSnapshot().members.map(({ name }) => name)).toEqual([
      "Ada",
      "Cyd",
      "Dee",
      "Eli",
    ]);
  });

  it("says a refusal plainly and loads the people again", async () => {
    const setup = membersSetup("owner");
    setup.answer(
      `DELETE ${memberPath(cyd.userId)}`,
      { _tag: "MemberNotFound", message: "Gone." },
      404,
    );
    expect(await setup.members.remove(cyd.userId)).toEqual({
      ok: false,
      problem: "That person is no longer in this workspace.",
    });
    expect(setup.hub.events.refreshes).toBe(1);
    setup.answer(
      `PATCH ${memberPath(dee.userId)}`,
      { _tag: "InvalidWorkspaceRequest", message: "Not in the future." },
      400,
    );
    const refused = await setup.members.setAccessEnd(dee.userId, "7");
    expect(refused.ok ? null : refused.problem).toMatch(/Pick a day after today/);
  });

  it("tells the session about a dead token", async () => {
    const setup = membersSetup("owner");
    setup.answer(`PATCH ${memberPath(cyd.userId)}`, {}, 401);
    expect(await setup.members.changeRole(cyd.userId, "guest")).toMatchObject({ ok: false });
    expect(setup.ended).toEqual([ada.id]);
    expect(setup.putPeople).toEqual([]);
  });

  it("drops a write's answer from before a switch of account or workspace", async () => {
    const setup = membersSetup("owner");
    const key = `PATCH ${memberPath(cyd.userId)}`;
    setup.hold(key);
    setup.answer(key, { ...cyd, role: "guest" });
    const changing = setup.members.changeRole(cyd.userId, "guest");
    await settle();
    expect(setup.members.getSnapshot().busy).toEqual({ kind: "role", userId: cyd.userId });
    expect(await setup.members.remove(dee.userId)).toEqual({ ok: false, problem: busyProblem });
    setup.hub.bind(adaInDesign);
    setup.release(key);
    expect(await changing).toEqual({ ok: false, problem: switchedProblem });
    expect(setup.putPeople).toEqual([]);
    expect(setup.members.getSnapshot().busy).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// A channel's "Keep messages".

describe("channel retention", () => {
  const ownChannel: Channel = {
    ...generalChannel,
    isInChannel: true,
    messageRetention: { own: null, keep: "forever" },
  };
  const channelRetentionPath = workspacePath(`/channels/${generalChannel.id}/message-retention`);

  const detailsSetup = (role: WorkspaceRole) => {
    const setup = managementSetup({ role, now, snapshot: { channels: [ownChannel] } });
    setup.answer(`GET ${workspacePath(`/channels/${generalChannel.id}/members`)}`, {
      _tag: "ChannelMemberList",
      members: [],
    });
    const details = createChannelDetailsController(setup.services, generalChannel.id);
    setup.hub.bind(adaInAcme);
    details.start();
    return { ...setup, details };
  };

  it("sets a channel's own choice, or follows the workspace again, for owners and admins", async () => {
    for (const role of ["owner", "admin"] as const) {
      const setup = detailsSetup(role);
      await settle();
      const saved = { ...ownChannel, messageRetention: { own: "30d", keep: "30d" } } as const;
      setup.answer(`PUT ${channelRetentionPath}`, saved);
      expect(await setup.details.setRetention("30d")).toEqual({ ok: true, value: undefined });
      expect(setup.put).toEqual([saved]);
      expect(setup.details.getSnapshot().channel?.messageRetention).toEqual({
        own: "30d",
        keep: "30d",
      });
      setup.answer(`PUT ${channelRetentionPath}`, ownChannel);
      expect(await setup.details.setRetention(null)).toEqual({ ok: true, value: undefined });
      const bodies = setup.requests
        .filter(({ method }) => method === "PUT")
        .map(({ body }) => bodyOf(body));
      expect(bodies).toEqual([{ keep: "30d" }, { keep: null }]);
      // Following the workspace already: nothing to ask.
      expect(await setup.details.setRetention(null)).toEqual({ ok: true, value: undefined });
      expect(setup.requests.filter(({ method }) => method === "PUT")).toHaveLength(2);
    }
  });

  it("refuses members and guests without asking", async () => {
    for (const role of ["member", "guest"] as const) {
      const setup = detailsSetup(role);
      await settle();
      expect(await setup.details.setRetention("7d")).toEqual({
        ok: false,
        problem: notAllowedProblem,
      });
      expect(setup.asked()).not.toContain(`PUT ${channelRetentionPath}`);
    }
  });
});
