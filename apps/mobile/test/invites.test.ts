import { emailInviteTryLaterMessage, maxEmailInvitesPerBatch } from "@zeke/shared/inviteEmails";
import { describe, expect, it } from "vitest";
import {
  canOpenInvites,
  canRegenerateInvite,
  canResendInvite,
  canRevokeInvite,
  emailBatchOf,
  emailCountLine,
  emailOutcomeLines,
  expiresInWords,
  guestAccessEndsAtFor,
  inviteChoiceOf,
  inviteRoleChoices,
  inviteUsageWord,
  madeByLine,
  splitInvites,
} from "../src/lib/invitesModel.ts";
import type { CreatedInvite, Invite } from "../src/lib/wire.ts";
import { createInvitesController } from "../src/state/invitesController.ts";
import { notAllowedProblem } from "../src/state/managementServices.ts";
import { switchedProblem } from "../src/state/workspaceController.ts";
import { adaInAcme } from "./chatServer.ts";
import { ada, settle } from "./fakes.ts";
import { adaInDesign, managementSetup } from "./managementFakes.ts";

// ---------------------------------------------------------------------------
// Samples.

const now = Date.parse("2026-12-10T12:00:00.000Z");

const memberLink: Invite = {
  _tag: "Invite",
  id: "3d8e9f0a-1b2c-4d3e-8f4a-7b8c9d0e1f2a",
  role: "member",
  createdAt: "2026-12-09T00:00:00.000Z",
  expiresAt: "2026-12-16T00:00:00.000Z",
  guestAccessEndsAt: null,
  createdByName: "Ada",
};

const adminLink: Invite = {
  ...memberLink,
  id: "4e9f0a1b-2c3d-4e4f-9a5b-8c9d0e1f2a3b",
  role: "admin",
};

const guestEmail: Invite = {
  ...memberLink,
  id: "5f0a1b2c-3d4e-4f5a-8b6c-9d0e1f2a3b4c",
  role: "guest",
  guestAccessEndsAt: "2027-01-31T23:59:59.999Z",
  createdByName: null,
  email: "lin@globex.example",
};

const slackLink: Invite = {
  ...memberLink,
  id: "6a1b2c3d-4e5f-4a6b-9c7d-0e1f2a3b4c5d",
  forSlackPerson: true,
};

const created = (invite: Invite, link = "https://work.zeke.so/invite#new"): CreatedInvite => {
  const { _tag, ...fields } = invite;
  return { _tag: "CreatedInvite", ...fields, link };
};

const list = (invites: ReadonlyArray<Invite>, emailEnabled = true) => ({
  _tag: "InviteList",
  invites,
  emailEnabled,
});

// ---------------------------------------------------------------------------
// The model.

describe("invites model", () => {
  it("lets the owner and admins in, and gives admin links to the owner alone", () => {
    expect([canOpenInvites("owner"), canOpenInvites("admin")]).toEqual([true, true]);
    expect([canOpenInvites("member"), canOpenInvites("guest"), canOpenInvites(null)]).toEqual([
      false,
      false,
      false,
    ]);
    expect(inviteRoleChoices("owner")).toEqual(["member", "guest", "admin"]);
    expect(inviteRoleChoices("admin")).toEqual(["member", "guest"]);
    expect(inviteRoleChoices("member")).toEqual([]);
  });

  it("ends a guest's access at the end of their last local day, and only for a guest", () => {
    expect(guestAccessEndsAtFor("none", now)).toBeUndefined();
    const end = guestAccessEndsAtFor("7", now) ?? "";
    const local = new Date(end);
    const today = new Date(now);
    expect([local.getHours(), local.getMinutes(), local.getSeconds()]).toEqual([23, 59, 59]);
    expect(
      new Date(local.getFullYear(), local.getMonth(), local.getDate()).getTime() -
        new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime(),
    ).toBeGreaterThanOrEqual(7 * 24 * 60 * 60 * 1000 - 60 * 60 * 1000);
    expect(inviteChoiceOf("guest", "30", now)).toEqual({
      role: "guest",
      guestAccessEndsAt: guestAccessEndsAtFor("30", now),
    });
    expect(inviteChoiceOf("member", "30", now)).toEqual({ role: "member" });
    expect(inviteChoiceOf("guest", "none", now)).toEqual({ role: "guest" });
  });

  it("reads an invite as the desktop Invite page does", () => {
    expect(inviteUsageWord(memberLink)).toBe("Multi-use");
    expect([
      inviteUsageWord(adminLink),
      inviteUsageWord(guestEmail),
      inviteUsageWord(slackLink),
    ]).toEqual(["Single-use", "Single-use", "Single-use"]);
    expect(inviteUsageWord({ ...memberLink, email: "a@acme.example" })).toBe("Single-use");
    expect(expiresInWords(memberLink.expiresAt, now)).toBe("Expires in 6 days");
    expect(expiresInWords("2026-12-10T13:00:00.000Z", now)).toBe("Expires in 1 day");
    expect(expiresInWords("2026-12-10T11:00:00.000Z", now)).toBe("Expired");
    expect(madeByLine(memberLink)).toBe("Made by Ada");
    expect(madeByLine(guestEmail)).toBe("Made by someone no longer here");
    expect(splitInvites([memberLink, guestEmail, slackLink])).toEqual({
      links: [memberLink, slackLink],
      emails: [guestEmail],
    });
  });

  it("regenerates copyable links only, resends email invites only, each for whoever may give the role", () => {
    expect(canRegenerateInvite(memberLink, "admin", now)).toBe(true);
    expect(canRegenerateInvite(adminLink, "admin", now)).toBe(false);
    expect(canRegenerateInvite(adminLink, "owner", now)).toBe(true);
    expect(canRegenerateInvite(guestEmail, "owner", now)).toBe(false);
    expect(canRegenerateInvite(slackLink, "owner", now)).toBe(false);
    const ended = {
      ...memberLink,
      role: "guest",
      guestAccessEndsAt: "2026-12-01T00:00:00.000Z",
    } as const;
    expect(canRegenerateInvite(ended, "owner", now)).toBe(false);
    expect(canResendInvite(guestEmail, "admin", true)).toBe(true);
    expect(canResendInvite(guestEmail, "admin", false)).toBe(false);
    expect(canResendInvite(memberLink, "admin", true)).toBe(false);
    expect(canRevokeInvite(adminLink, "admin")).toBe(false);
    expect(canRevokeInvite(memberLink, "admin")).toBe(true);
  });

  it("splits typed addresses, each once, and says which are not addresses", () => {
    expect(emailBatchOf(" Lin@Globex.example, a@acme.example;\nlin@globex.example ")).toEqual({
      ok: true,
      emails: ["lin@globex.example", "a@acme.example"],
    });
    expect(emailBatchOf("a@acme.example nope")).toEqual({
      ok: false,
      problem: `"nope" isn't an email address.`,
    });
    expect(emailBatchOf("x y@z")).toEqual({
      ok: false,
      problem: "These aren't email addresses: x, y@z.",
    });
    expect(emailBatchOf("  ")).toEqual({ ok: false, problem: "Enter at least one email address." });
    const many = Array.from(
      { length: maxEmailInvitesPerBatch + 1 },
      (_, n) => `p${n}@acme.example`,
    );
    expect(emailBatchOf(many.join(" "))).toEqual({
      ok: false,
      problem: `Send at most ${maxEmailInvitesPerBatch} invites at a time.`,
    });
    expect(emailCountLine("")).toBeNull();
    expect(emailCountLine("a@acme.example")).toBe("1 address");
    expect(emailCountLine("a@acme.example b@acme.example")).toBe("2 addresses");
  });

  it("says what a batch did, address by address", () => {
    expect(
      emailOutcomeLines({
        _tag: "EmailInvitesSent",
        sent: [guestEmail],
        alreadyMembers: ["bram@acme.example"],
        failed: [{ email: "x@globex.example", message: emailInviteTryLaterMessage }],
        invites: [],
      }),
    ).toEqual([
      { tone: "success", text: "Sent 1 invite." },
      { tone: "info", text: "Already in the workspace: bram@acme.example." },
      { tone: "problem", text: `x@globex.example: ${emailInviteTryLaterMessage}` },
    ]);
    expect(
      emailOutcomeLines({
        _tag: "EmailInvitesSent",
        sent: [],
        alreadyMembers: [],
        failed: [],
        invites: [],
      }),
    ).toEqual([{ tone: "info", text: "Nobody new to invite." }]);
  });
});

// ---------------------------------------------------------------------------
// The controller.

const invitesSetup = (role: "owner" | "admin" | "member" = "admin", emailEnabled = true) => {
  const setup = managementSetup({ role, now });
  setup.answer(
    `GET ${setup.path("/invites")}`,
    list([memberLink, guestEmail, adminLink], emailEnabled),
  );
  const invites = createInvitesController(setup.services);
  setup.hub.bind(adaInAcme);
  invites.start();
  return { ...setup, invites };
};

describe("invites controller", () => {
  it("loads nothing for a member, whom the server refuses", async () => {
    const { invites, requests } = invitesSetup("member");
    await settle();
    expect(requests).toHaveLength(0);
    expect(invites.getSnapshot().status).toBe("idle");
    expect(await invites.create("member", "none")).toEqual({
      ok: false,
      problem: notAllowedProblem,
    });
  });

  it("loads once the person's role arrives, or becomes one that manages invites", async () => {
    const setup = managementSetup({ role: null, now });
    setup.answer(`GET ${setup.path("/invites")}`, list([memberLink], true));
    const invites = createInvitesController(setup.services);
    setup.hub.bind(adaInAcme);
    invites.start();
    await settle();
    expect(invites.getSnapshot().status).toBe("idle");
    setup.setRole("member");
    invites.roleChanged("member");
    await settle();
    expect(invites.getSnapshot().status).toBe("idle");
    expect(setup.requests).toHaveLength(0);
    setup.setRole("admin");
    invites.roleChanged("admin");
    await settle();
    expect(invites.getSnapshot()).toMatchObject({ status: "ready", problem: null });
  });

  it("loads the live invites and whether this server sends email", async () => {
    const { invites } = invitesSetup();
    await settle();
    expect(invites.getSnapshot()).toMatchObject({
      status: "ready",
      emailEnabled: true,
      problem: null,
    });
    expect(invites.getSnapshot().invites.map(({ id }) => id)).toEqual([
      memberLink.id,
      guestEmail.id,
      adminLink.id,
    ]);
  });

  it("makes a link for a role it may give, shows it once, and forgets it on Done", async () => {
    const { invites, answer, path, requests } = invitesSetup();
    await settle();
    expect(await invites.create("admin", "none")).toEqual({
      ok: false,
      problem: notAllowedProblem,
    });
    const guest = created({
      ...memberLink,
      id: "7b2c3d4e-5f6a-4b7c-8d9e-1f2a3b4c5d6e",
      role: "guest",
    });
    answer(`POST ${path("/invites")}`, guest);
    const made = await invites.create("guest", "7");
    expect(made).toEqual({ ok: true, value: guest });
    expect(JSON.parse(requests.at(-1)?.body ?? "{}")).toEqual({
      role: "guest",
      guestAccessEndsAt: guestAccessEndsAtFor("7", now),
    });
    expect(invites.getSnapshot().created).toEqual(guest);
    expect(invites.getSnapshot().invites[0]).toMatchObject({ _tag: "Invite", id: guest.id });
    expect(invites.getSnapshot().invites[0]).not.toHaveProperty("link");
    invites.dismissCreated();
    expect(invites.getSnapshot().created).toBeNull();
  });

  it("regenerates a link in place, never while a new one waits to be copied", async () => {
    const { invites, answer, path } = invitesSetup();
    await settle();
    const fresh = created({ ...memberLink, id: "8c3d4e5f-6a7b-4c8d-9e0f-2a3b4c5d6e7f" });
    answer(`POST ${path(`/invites/${memberLink.id}/regenerate`)}`, fresh);
    expect(await invites.regenerate(memberLink.id)).toEqual({ ok: true, value: fresh });
    expect(invites.getSnapshot().invites.map(({ id }) => id)).toEqual([
      fresh.id,
      guestEmail.id,
      adminLink.id,
    ]);
    expect(await invites.regenerate(fresh.id)).toEqual({
      ok: false,
      problem: "Finish copying the new link first.",
    });
    // An email invite is resent, an admin link is the owner's.
    invites.dismissCreated();
    expect(await invites.regenerate(guestEmail.id)).toEqual({
      ok: false,
      problem: notAllowedProblem,
    });
    expect(await invites.regenerate(adminLink.id)).toEqual({
      ok: false,
      problem: notAllowedProblem,
    });
  });

  it("sends email invites checked first, and shows each address's outcome", async () => {
    const { invites, answer, path, requests } = invitesSetup();
    await settle();
    const before = requests.length;
    expect(await invites.sendEmails("not-an-address", "member", "none")).toEqual({
      ok: false,
      problem: `"not-an-address" isn't an email address.`,
    });
    expect(requests).toHaveLength(before);
    const sent = {
      _tag: "EmailInvitesSent",
      sent: [guestEmail],
      alreadyMembers: [],
      failed: [{ email: "x@globex.example", message: emailInviteTryLaterMessage }],
      invites: [guestEmail, memberLink],
    };
    answer(`POST ${path("/invites/email")}`, sent);
    const result = await invites.sendEmails("lin@globex.example x@globex.example", "guest", "none");
    expect(result.ok).toBe(true);
    expect(JSON.parse(requests.at(-1)?.body ?? "{}")).toEqual({
      emails: ["lin@globex.example", "x@globex.example"],
      role: "guest",
    });
    expect(invites.getSnapshot().emailOutcome).toEqual(sent);
    expect(invites.getSnapshot().invites.map(({ id }) => id)).toEqual([
      guestEmail.id,
      memberLink.id,
    ]);

    answer(
      `POST ${path("/invites/email")}`,
      { _tag: "TooManyEmailInvites", message: "Slow." },
      429,
    );
    expect(await invites.sendEmails("a@acme.example", "member", "none")).toEqual({
      ok: false,
      problem: emailInviteTryLaterMessage,
    });
  });

  it("sends no email invites on a server that does not send email", async () => {
    const { invites, requests } = invitesSetup("admin", false);
    await settle();
    const before = requests.length;
    expect(await invites.sendEmails("a@acme.example", "member", "none")).toEqual({
      ok: false,
      problem: "Email invites are not set up on this server.",
    });
    expect(await invites.resend(guestEmail.id)).toEqual({ ok: false, problem: notAllowedProblem });
    expect(requests).toHaveLength(before);
  });

  it("resends an email invite and revokes one, taking the server's list after each", async () => {
    const { invites, answer, path, requests } = invitesSetup();
    await settle();
    const fresh = { ...guestEmail, id: "9d4e5f6a-7b8c-4d9e-8f0a-3b4c5d6e7f8a" };
    answer(`POST ${path(`/invites/${guestEmail.id}/resend`)}`, {
      _tag: "InviteResent",
      invite: fresh,
      invites: [fresh, memberLink, adminLink],
    });
    expect((await invites.resend(guestEmail.id)).ok).toBe(true);
    expect(invites.getSnapshot().invites.map(({ id }) => id)).toEqual([
      fresh.id,
      memberLink.id,
      adminLink.id,
    ]);
    answer(`DELETE ${path(`/invites/${memberLink.id}`)}`, list([fresh, adminLink]));
    expect((await invites.revoke(memberLink.id)).ok).toBe(true);
    expect(requests.at(-1)?.headers["content-type"]).toBe("application/json");
    expect(invites.getSnapshot().invites.map(({ id }) => id)).toEqual([fresh.id, adminLink.id]);
    expect(await invites.revoke(adminLink.id)).toEqual({ ok: false, problem: notAllowedProblem });
  });

  it("revokes the link just made, and loads the list again when an invite is no longer live", async () => {
    const { invites, answer, path, asked } = invitesSetup("owner");
    await settle();
    const made = created({ ...adminLink, id: "0e5f6a7b-8c9d-4e0f-9a1b-4c5d6e7f8a9b" });
    answer(`POST ${path("/invites")}`, made);
    await invites.create("admin", "none");
    answer(`DELETE ${path(`/invites/${made.id}`)}`, list([memberLink]));
    expect((await invites.revoke(made.id)).ok).toBe(true);
    expect(invites.getSnapshot().created).toBeNull();

    answer(
      `POST ${path(`/invites/${memberLink.id}/regenerate`)}`,
      { _tag: "InviteNotFound", message: "Gone." },
      404,
    );
    answer(`GET ${path("/invites")}`, list([]));
    expect(await invites.regenerate(memberLink.id)).toEqual({
      ok: false,
      problem: "That invite isn't live any more.",
    });
    await settle();
    expect(asked().filter((key) => key === `GET ${path("/invites")}`)).toHaveLength(2);
    expect(invites.getSnapshot().invites).toEqual([]);
  });

  it("forgets everything after another workspace, the link just made included, and drops late answers", async () => {
    const { invites, answer, path, hold, release, hub } = invitesSetup();
    await settle();
    answer(`POST ${path("/invites")}`, created(memberLink));
    await invites.create("member", "none");
    expect(invites.getSnapshot().created).not.toBeNull();
    answer(`DELETE ${path(`/invites/${memberLink.id}`)}`, list([]));
    hold(`DELETE ${path(`/invites/${memberLink.id}`)}`);
    const revoking = invites.revoke(memberLink.id);
    await settle();
    hub.bind(adaInDesign);
    expect(invites.getSnapshot()).toMatchObject({ created: null, invites: [], busy: null });
    release(`DELETE ${path(`/invites/${memberLink.id}`)}`);
    expect(await revoking).toEqual({ ok: false, problem: switchedProblem });
    expect(invites.getSnapshot().invites).toEqual([]);
  });

  it("keeps a newer list over an older load answered after a write", async () => {
    const { invites, answer, path, hold, release } = invitesSetup();
    await settle();
    hold(`GET ${path("/invites")}`);
    const reloading = invites.reload();
    answer(`DELETE ${path(`/invites/${memberLink.id}`)}`, list([guestEmail]));
    await invites.revoke(memberLink.id);
    release(`GET ${path("/invites")}`);
    await reloading;
    expect(invites.getSnapshot().invites.map(({ id }) => id)).toEqual([guestEmail.id]);
  });

  it("finishes loading existing invites and emailEnabled when a link is created before the first load answers", async () => {
    const setup = managementSetup({ role: "admin" });
    const listKey = `GET ${setup.path("/invites")}`;
    setup.answer(listKey, list([memberLink, guestEmail], true));
    setup.hold(listKey);
    const invites = createInvitesController(setup.services);
    setup.hub.bind(adaInAcme);
    invites.start();
    expect(invites.getSnapshot().status).toBe("loading");

    const madeInvite = { ...memberLink, id: "0e5f6a7b-8c9d-4e0f-9a1b-4c5d6e7f8a9b" };
    const made = created(madeInvite);
    setup.answer(`POST ${setup.path("/invites")}`, made);
    const createdResult = await invites.create("member", "none");
    expect(createdResult.ok).toBe(true);
    // Releasing the original held load and the follow-up reload settles status to ready with emailEnabled.
    setup.answer(listKey, list([madeInvite, memberLink, guestEmail], true));
    setup.release(listKey);
    await settle();
    expect(invites.getSnapshot()).toMatchObject({
      status: "ready",
      emailEnabled: true,
      created: made,
    });
    expect(invites.getSnapshot().invites.map(({ id }) => id)).toEqual([
      madeInvite.id,
      memberLink.id,
      guestEmail.id,
    ]);
  });

  it("tells the session a dead token was seen", async () => {
    const setup = managementSetup({ role: "owner" });
    setup.answer(`GET ${setup.path("/invites")}`, {}, 401);
    const invites = createInvitesController(setup.services);
    setup.hub.bind(adaInAcme);
    invites.start();
    await settle();
    expect(setup.ended).toEqual([ada.id]);
    expect(invites.getSnapshot()).toMatchObject({
      status: "error",
      problem: "Your session ended. Sign in again to continue.",
    });
  });
});
