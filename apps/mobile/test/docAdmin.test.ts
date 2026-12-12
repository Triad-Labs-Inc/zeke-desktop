import { describe, expect, it } from "vitest";
import type { ApiResult } from "../src/lib/apiClient.ts";
import type { LiveNotice } from "../src/lib/liveNotices.ts";
import type { LiveStatus } from "../src/lib/liveRoom.ts";
import { canManageDocLinks, turnedOnWords, turnOffAllWords } from "../src/lib/docAdminModel.ts";
import type {
  Workspace,
  WorkspacePublicDocLink,
  WorkspacePublicDocLinks,
  WorkspaceRole,
} from "../src/lib/wire.ts";
import {
  createDocAdminController,
  type DocAdminServices,
  offNeedsConfirming,
  shownLinksEnabled,
} from "../src/state/docAdminController.ts";
import { busyProblem, notAllowedProblem } from "../src/state/managementServices.ts";
import {
  switchedProblem,
  type WorkspaceBinding,
  type WorkspaceParticipant,
} from "../src/state/workspaceController.ts";
import { acmeWorkspace, designWorkspace, settle } from "./fakes.ts";

const acme: WorkspaceBinding = {
  accountId: "adaUser01",
  workspaceId: acmeWorkspace.id,
  token: "session-secret",
};
const design: WorkspaceBinding = { ...acme, workspaceId: designWorkspace.id };

const linkOf = (docId: string, title: string, name: string): WorkspacePublicDocLink => ({
  docId,
  title,
  enabledByUserId: `${name.toLowerCase()}User`,
  enabledByName: name,
  enabledAt: "2026-12-10T09:00:00.000Z",
});

const board = linkOf("doc-board", "January board update", "Maya Chen");
const pricing = linkOf("doc-pricing", "Pricing page copy", "Priya Raman");

const linksOf = (
  enabled: boolean,
  ...links: ReadonlyArray<WorkspacePublicDocLink>
): WorkspacePublicDocLinks => ({ _tag: "WorkspacePublicDocLinks", enabled, links });

const noop = () => undefined;

const deferred = <A>() => {
  let resolve: (value: A) => void = noop;
  const promise = new Promise<A>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
};

type Answer = ReturnType<typeof deferred<ApiResult<WorkspacePublicDocLinks>>>;

const setup = (initialRole: WorkspaceRole | null = "admin") => {
  let role = initialRole;
  let participant: WorkspaceParticipant | null = null;
  /** The last participant attached, kept after it was let go. */
  let attached: WorkspaceParticipant | null = null;
  const reads: Array<{ readonly workspaceId: string; readonly answer: Answer }> = [];
  const switches: Array<{ readonly enabled: boolean; readonly answer: Answer }> = [];
  const revokes: Array<{ readonly docId: string; readonly answer: Answer }> = [];
  const saved: Array<Workspace> = [];
  const ended: Array<string> = [];
  let entry: Workspace | null = { ...acmeWorkspace, role: "admin", publicDocLinksEnabled: true };
  const services: DocAdminServices = {
    api: {
      listWorkspacePublicDocLinks: (_token, workspaceId) => {
        const answer: Answer = deferred();
        reads.push({ workspaceId, answer });
        return answer.promise;
      },
      setWorkspacePublicDocLinks: (_token, _workspaceId, enabled) => {
        const answer: Answer = deferred();
        switches.push({ enabled, answer });
        return answer.promise;
      },
      revokeWorkspacePublicDocLink: (_token, _workspaceId, docId) => {
        const answer: Answer = deferred();
        revokes.push({ docId, answer });
        return answer.promise;
      },
    },
    workspace: {
      attach: (next) => {
        participant = next;
        attached = next;
        return () => {
          participant = null;
        };
      },
    },
    workspaceRole: () => role,
    currentWorkspace: () => entry,
    savedWorkspace: (_binding, workspace) => {
      saved.push(workspace);
      entry = workspace;
    },
    onSessionEnded: (accountId) => ended.push(accountId),
  };
  const controller = createDocAdminController(services);
  controller.start();
  return {
    controller,
    reads,
    switches,
    revokes,
    saved,
    ended,
    bind: (binding: WorkspaceBinding | null) => participant?.bind(binding),
    hear: (notice: LiveNotice) => participant?.heard(notice),
    live: (status: LiveStatus) => participant?.liveStatus(status),
    /** The participant the controller attached, even once the screen let it go. */
    attached: () => attached,
    setRole: (next: WorkspaceRole) => {
      role = next;
      controller.roleChanged(next);
    },
    snapshot: () => controller.getSnapshot(),
    entry: () => entry,
  };
};

/** An admin's screen in Acme, its list read with `links`. */
const loaded = async (links = linksOf(true, board, pricing)) => {
  const context = setup();
  context.bind(acme);
  context.reads[0]?.answer.resolve({ ok: true, value: links });
  await settle();
  return context;
};

describe("Workspace settings › Docs model", () => {
  it("is for owners and admins only", () => {
    expect(canManageDocLinks("owner")).toBe(true);
    expect(canManageDocLinks("admin")).toBe(true);
    expect(canManageDocLinks("member")).toBe(false);
    expect(canManageDocLinks("guest")).toBe(false);
    expect(canManageDocLinks(null)).toBe(false);
  });

  it("says who turned a link on and when, with the year only when it is not this one's (M19)", () => {
    const now = new Date(2026, 11, 12).getTime();
    expect(turnedOnWords("Maya Chen", new Date(2026, 11, 10, 9).toISOString(), now)).toBe(
      "Turned on by Maya Chen · 10 Dec",
    );
    expect(turnedOnWords("Jonah Park", new Date(2025, 10, 28, 9).toISOString(), now)).toBe(
      "Turned on by Jonah Park · 28 Nov 2025",
    );
    expect(turnedOnWords("Jonah Park", "not a time", now)).toBe("Turned on by Jonah Park");
  });

  it("says how many links turning the switch off ends, or that it could not count them", () => {
    expect(turnOffAllWords(1)).toContain("turns off 1 active public link right away");
    expect(turnOffAllWords(3)).toContain("turns off 3 active public links right away");
    expect(turnOffAllWords(null)).toContain("turns off any active public links right away");
  });
});

describe("Workspace settings › Docs", () => {
  it("reads every public link for an admin, and shows the switch as the server has it", async () => {
    const context = await loaded(linksOf(false));
    expect(context.reads.map((read) => read.workspaceId)).toEqual([acmeWorkspace.id]);
    expect(context.snapshot()).toMatchObject({ allowed: true, status: "ready", problem: null });
    expect(shownLinksEnabled(context.snapshot(), context.entry())).toBe(false);
  });

  it("asks nothing for a member, and shows them nothing", () => {
    const context = setup("member");
    context.bind(acme);
    expect(context.reads).toHaveLength(0);
    expect(context.snapshot()).toMatchObject({ allowed: false, status: "idle", links: null });
  });

  it("reads once the role says admin, and forgets everything at once when it drops", async () => {
    const context = setup(null);
    context.bind(acme);
    expect(context.reads).toHaveLength(0);
    context.setRole("admin");
    expect(context.reads).toHaveLength(1);
    context.setRole("member");
    context.reads[0]?.answer.resolve({ ok: true, value: linksOf(true, board) });
    await settle();
    expect(context.snapshot()).toMatchObject({ allowed: false, links: null });
  });

  it("follows the workspace's entry until the first read answers", () => {
    const context = setup();
    context.bind(acme);
    expect(shownLinksEnabled(context.snapshot(), { publicDocLinksEnabled: false })).toBe(false);
    expect(shownLinksEnabled(context.snapshot(), {})).toBe(true);
    expect(offNeedsConfirming(context.snapshot())).toBe(true);
  });

  it("asks before off only while links are on, or none were read", async () => {
    expect(offNeedsConfirming((await loaded()).snapshot())).toBe(true);
    expect(offNeedsConfirming((await loaded(linksOf(true))).snapshot())).toBe(false);
  });

  it("shows the switch as asked while it is out, then the server's answer, and tells the session", async () => {
    const context = await loaded();
    void context.controller.setEnabled(false);
    expect(context.snapshot().pendingEnabled).toBe(false);
    expect(shownLinksEnabled(context.snapshot(), context.entry())).toBe(false);
    expect(await context.controller.setEnabled(true)).toEqual({ ok: false, problem: busyProblem });
    expect(context.switches).toHaveLength(1);

    context.switches[0]?.answer.resolve({ ok: true, value: linksOf(false) });
    await settle();
    expect(context.snapshot()).toMatchObject({ pendingEnabled: null, links: linksOf(false) });
    expect(context.saved.map((workspace) => workspace.publicDocLinksEnabled)).toEqual([false]);
    expect(shownLinksEnabled(context.snapshot(), context.entry())).toBe(false);
  });

  it("tells the session the switch a read answers", async () => {
    const context = setup();
    context.bind(acme);
    context.reads[0]?.answer.resolve({ ok: true, value: linksOf(false) });
    await settle();
    expect(context.saved.map((workspace) => workspace.publicDocLinksEnabled)).toEqual([false]);
    expect(context.entry()?.publicDocLinksEnabled).toBe(false);
  });

  it("never tells the session the switch an overtaken answer had", async () => {
    const context = await loaded();
    void context.controller.revoke(board.docId);
    void context.controller.setEnabled(false);
    context.switches[0]?.answer.resolve({ ok: true, value: linksOf(false) });
    await settle();
    expect(context.saved.map((workspace) => workspace.publicDocLinksEnabled)).toEqual([false]);

    // The revoke's answer left the server before the switch went off: it is older.
    context.revokes[0]?.answer.resolve({ ok: true, value: linksOf(true, pricing) });
    await settle();
    expect(context.saved.map((workspace) => workspace.publicDocLinksEnabled)).toEqual([false]);
    expect(context.entry()?.publicDocLinksEnabled).toBe(false);
    expect(context.snapshot().links).toEqual(linksOf(false));
    expect(context.reads).toHaveLength(2);
  });

  it("turns no single link off while the switch's change is out", async () => {
    const context = await loaded();
    void context.controller.setEnabled(false);
    expect(await context.controller.revoke(board.docId)).toEqual({
      ok: false,
      problem: busyProblem,
    });
    expect(context.revokes).toHaveLength(0);
  });

  it("puts the switch back and says why when the change fails, then reads the list again", async () => {
    const context = await loaded();
    const done = context.controller.setEnabled(false);
    context.switches[0]?.answer.resolve({
      ok: false,
      error: { kind: "offline", reason: "network" },
    });
    expect(await done).toEqual({
      ok: false,
      problem: "You're offline. Check your connection and try again.",
    });
    expect(context.snapshot()).toMatchObject({
      pendingEnabled: null,
      actionProblem: "You're offline. Check your connection and try again.",
    });
    expect(shownLinksEnabled(context.snapshot(), context.entry())).toBe(true);
    expect(context.saved).toEqual([]);
    expect(context.reads).toHaveLength(2);
    context.controller.dismissProblem();
    expect(context.snapshot().actionProblem).toBeNull();
  });

  it("turns one link off once per tap, and shows the list the server answers", async () => {
    const context = await loaded();
    void context.controller.revoke(board.docId);
    expect(await context.controller.revoke(board.docId)).toEqual({
      ok: false,
      problem: busyProblem,
    });
    expect(context.revokes.map((revoke) => revoke.docId)).toEqual([board.docId]);
    expect(context.snapshot().revoking).toEqual([board.docId]);
    context.revokes[0]?.answer.resolve({ ok: true, value: linksOf(true, pricing) });
    await settle();
    expect(context.snapshot()).toMatchObject({ revoking: [], links: linksOf(true, pricing) });
  });

  it("says a link already off plainly, and reads the list again", async () => {
    const context = await loaded();
    void context.controller.revoke(board.docId);
    context.revokes[0]?.answer.resolve({
      ok: false,
      error: { kind: "refused", tag: "PublicDocLinkNotFound", status: 404 },
    });
    await settle();
    expect(context.snapshot()).toMatchObject({
      revoking: [],
      actionProblem: "That public link is already off.",
    });
    expect(context.reads).toHaveLength(2);
  });

  it("reads the list again when a newer change overtook a change's answer", async () => {
    const context = await loaded();
    void context.controller.revoke(board.docId);
    void context.controller.revoke(pricing.docId);
    context.revokes[1]?.answer.resolve({ ok: true, value: linksOf(true, board) });
    await settle();
    context.revokes[0]?.answer.resolve({ ok: true, value: linksOf(true, pricing) });
    await settle();
    // The older answer still lists `pricing`: it never shows; the list is read again.
    expect(context.snapshot().links).toEqual(linksOf(true, board));
    expect(context.reads).toHaveLength(2);
    context.reads[1]?.answer.resolve({ ok: true, value: linksOf(true) });
    await settle();
    expect(context.snapshot().links).toEqual(linksOf(true));
  });

  it("keeps the list through a later failed read, and says why", async () => {
    const context = await loaded();
    void context.controller.reload();
    context.reads[1]?.answer.resolve({ ok: false, error: { kind: "server", status: 503 } });
    await settle();
    expect(context.snapshot()).toMatchObject({
      status: "error",
      links: linksOf(true, board, pricing),
      problem: "Zeke isn't available right now. Try again in a moment.",
    });
  });

  it("drops what another workspace's reads and changes answer, and reads the new one's", async () => {
    const context = await loaded();
    const change = context.controller.setEnabled(false);
    context.bind(design);
    expect(context.snapshot()).toMatchObject({ links: null, pendingEnabled: null });
    context.switches[0]?.answer.resolve({ ok: true, value: linksOf(false) });
    expect(await change).toEqual({ ok: false, problem: switchedProblem });
    expect(context.saved).toEqual([]);
    expect(context.reads.map((read) => read.workspaceId)).toEqual([
      acmeWorkspace.id,
      designWorkspace.id,
    ]);
  });

  it("keeps everything for a new token of the same workspace", async () => {
    const context = await loaded();
    context.bind({ ...acme, token: "renewed-secret" });
    expect(context.reads).toHaveLength(1);
    expect(context.snapshot().links).toEqual(linksOf(true, board, pricing));
  });

  it("refuses a change from someone who may not make it, or with no workspace", async () => {
    const context = await loaded();
    context.setRole("member");
    expect(await context.controller.revoke(board.docId)).toEqual({
      ok: false,
      problem: notAllowedProblem,
    });
    context.bind(null);
    expect(await context.controller.setEnabled(true)).toEqual({
      ok: false,
      problem: switchedProblem,
    });
    expect(context.revokes).toHaveLength(0);
    expect(context.switches).toHaveLength(0);
  });

  it("tells the session when the token was refused", async () => {
    const context = setup();
    context.bind(acme);
    context.reads[0]?.answer.resolve({ ok: false, error: { kind: "unauthorized" } });
    await settle();
    expect(context.ended).toEqual([acme.accountId]);
  });

  it("drops every answer once the screen left", async () => {
    const context = setup();
    context.bind(acme);
    context.controller.stop();
    context.reads[0]?.answer.resolve({ ok: true, value: linksOf(true, board) });
    await settle();
    expect(context.snapshot().links).toBeNull();
  });
});

describe("Workspace settings › Docs while another admin changes them", () => {
  it("reads again, keeping the list, when another admin turns public links off", async () => {
    const context = await loaded();
    context.hear({ _tag: "MembersChanged" });
    expect(context.reads).toHaveLength(2);
    // The list stays shown while the read is out.
    expect(context.snapshot()).toMatchObject({
      status: "ready",
      links: linksOf(true, board, pricing),
    });

    context.reads[1]?.answer.resolve({ ok: true, value: linksOf(false) });
    await settle();
    expect(context.snapshot()).toMatchObject({ status: "ready", links: linksOf(false) });
    expect(shownLinksEnabled(context.snapshot(), context.entry())).toBe(false);
    expect(context.saved.map((workspace) => workspace.publicDocLinksEnabled)).toEqual([false]);
    expect(context.entry()?.publicDocLinksEnabled).toBe(false);
  });

  it("reads again when another admin turns one link off", async () => {
    const context = await loaded();
    context.hear({ _tag: "DocsChanged" });
    expect(context.reads).toHaveLength(2);
    context.reads[1]?.answer.resolve({ ok: true, value: linksOf(true, pricing) });
    await settle();
    expect(context.snapshot().links).toEqual(linksOf(true, pricing));
  });

  it("reads nothing again for notices that do not change these", async () => {
    const context = await loaded();
    context.hear({ _tag: "ChannelsChanged" });
    context.hear({ _tag: "InboxChanged" });
    expect(context.reads).toHaveLength(1);
  });

  it("reads again when the room connects again, not when it first connects", async () => {
    const context = setup();
    context.bind(acme);
    context.live("connected");
    expect(context.reads).toHaveLength(1);
    context.reads[0]?.answer.resolve({ ok: true, value: linksOf(true, board) });
    await settle();

    context.live("reconnecting");
    expect(context.reads).toHaveLength(1);
    context.live("connected");
    expect(context.reads).toHaveLength(2);
    expect(context.snapshot()).toMatchObject({ status: "ready", links: linksOf(true, board) });
    context.reads[1]?.answer.resolve({ ok: true, value: linksOf(false) });
    await settle();
    expect(shownLinksEnabled(context.snapshot(), context.entry())).toBe(false);
    expect(context.snapshot().links).toEqual(linksOf(false));
    expect(context.entry()?.publicDocLinksEnabled).toBe(false);
  });

  it("reads nothing once the screen left, whatever the room says", async () => {
    const context = setup();
    context.bind(acme);
    context.live("connected");
    context.reads[0]?.answer.resolve({ ok: true, value: linksOf(true, board) });
    await settle();
    const participant = context.attached();
    context.controller.stop();
    participant?.heard({ _tag: "MembersChanged" });
    participant?.heard({ _tag: "DocsChanged" });
    participant?.liveStatus("reconnecting");
    participant?.liveStatus("connected");
    expect(context.reads).toHaveLength(1);
  });

  it("reads nothing for someone who may not see these", () => {
    const context = setup("member");
    context.bind(acme);
    context.hear({ _tag: "MembersChanged" });
    context.live("reconnecting");
    context.live("connected");
    expect(context.reads).toHaveLength(0);
  });

  it("waits for the switch's change, then shows what the server has after another admin's", async () => {
    const context = await loaded();
    void context.controller.setEnabled(false);
    // Another admin turned links back on after this change reached the server.
    context.hear({ _tag: "MembersChanged" });
    expect(context.reads).toHaveLength(1);
    expect(shownLinksEnabled(context.snapshot(), context.entry())).toBe(false);

    context.switches[0]?.answer.resolve({ ok: true, value: linksOf(false) });
    await settle();
    expect(context.reads).toHaveLength(2);
    context.reads[1]?.answer.resolve({ ok: true, value: linksOf(true) });
    await settle();
    expect(context.snapshot()).toMatchObject({ pendingEnabled: null, links: linksOf(true) });
    expect(shownLinksEnabled(context.snapshot(), context.entry())).toBe(true);
    expect(context.saved.map((workspace) => workspace.publicDocLinksEnabled)).toEqual([
      false,
      true,
    ]);
  });

  it("waits for a link's change, then shows another admin's switch off", async () => {
    const context = await loaded();
    void context.controller.revoke(board.docId);
    context.hear({ _tag: "MembersChanged" });
    context.live("reconnecting");
    context.live("connected");
    expect(context.reads).toHaveLength(1);

    // The revoke's answer left the server before the switch went off.
    context.revokes[0]?.answer.resolve({ ok: true, value: linksOf(true, pricing) });
    await settle();
    expect(context.snapshot()).toMatchObject({ revoking: [], links: linksOf(true, pricing) });
    expect(context.reads).toHaveLength(2);
    context.reads[1]?.answer.resolve({ ok: true, value: linksOf(false) });
    await settle();
    expect(context.snapshot().links).toEqual(linksOf(false));
    expect(shownLinksEnabled(context.snapshot(), context.entry())).toBe(false);
    expect(context.entry()?.publicDocLinksEnabled).toBe(false);
  });

  it("drops an older notice's read when a change overtakes it, and reads after the change", async () => {
    const context = await loaded();
    context.hear({ _tag: "DocsChanged" });
    void context.controller.revoke(board.docId);
    context.revokes[0]?.answer.resolve({ ok: true, value: linksOf(true, pricing) });
    await settle();
    // The notice's read started before the revoke: its answer is older.
    context.reads[1]?.answer.resolve({ ok: true, value: linksOf(true, board, pricing) });
    await settle();
    expect(context.snapshot().links).toEqual(linksOf(true, pricing));
    expect(context.reads).toHaveLength(2);
  });
});
