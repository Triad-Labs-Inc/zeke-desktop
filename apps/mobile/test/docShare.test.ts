import type { DocSessionState } from "@zeke/doc-sync";
import { describe, expect, it } from "vitest";
import {
  candidateKey,
  docShareEntryOf,
  entryName,
  entryRoleLabel,
  isEmptyPicker,
  peopleCount,
  pickerSectionsOf,
  publicLinkRowOf,
  shareADocDefaultRole,
  shareADocTarget,
  shareADocTitle,
  type ShareCandidate,
  shareChannelsOf,
  sharePeopleOf,
  shareRoles,
  togglePicked,
} from "../src/lib/docShareModel.ts";
import { docFailureSentence, docShareFailureSentence } from "../src/lib/failureCopy.ts";
import type {
  Channel,
  DocAccessEntry,
  DocDetails,
  DocRole,
  DocShareTarget,
} from "../src/lib/wire.ts";
import type { DocDetailsResult } from "../src/state/docServices.ts";
import {
  copiedForMs,
  createDocShareController,
  slackSearchDelayMs,
} from "../src/state/docShareController.ts";
import { switchedProblem } from "../src/state/workspaceController.ts";
import { docIdOf, docOf } from "./docsSamples.ts";
import { ada, bram, fakeClock, settle } from "./fakes.ts";

const noop = () => undefined;

const docId = docIdOf(1);
const now = Date.UTC(2026, 11, 12, 12, 0);

const priya: DocAccessEntry = {
  kind: "user",
  userId: "priyaUser03",
  name: "Priya Raman",
  image: null,
  role: "edit",
};
const launchEntry: DocAccessEntry = {
  kind: "channel",
  channelId: "launch",
  name: "launch",
  role: "view",
};

const detailsOf = (change: Partial<DocDetails> = {}): DocDetails => ({
  ...docOf(1, { title: "January board update" }),
  _tag: "DocDetails",
  kind: "doc",
  spaceId: null,
  ownerImage: null,
  entries: [],
  publicLink: null,
  ...change,
});

const publicLink = {
  url: "https://work.zeke.so/p/public-token-1",
  enabledByUserId: ada.id,
  enabledByName: ada.name,
  enabledAt: "2026-12-12T11:00:00.000Z",
};

const channelOf = (id: string, name: string, change: Partial<Channel> = {}): Channel => ({
  _tag: "Channel",
  id,
  name,
  visibility: "public",
  isGeneral: false,
  memberCount: 9,
  ...change,
});

const liveState = (changes: Partial<DocSessionState> = {}): DocSessionState => ({
  sessionId: "session-1",
  accountId: "ada",
  workspaceId: "acme",
  docId,
  status: "live",
  role: "edit",
  canEdit: true,
  unsupportedFormat: false,
  synced: true,
  unsentCount: 0,
  unsentConflict: null,
  hasUnsentRescue: false,
  problem: null,
  sizeLimit: "under",
  ...changes,
});

describe("who may share, and from where", () => {
  it("offers Share to editors only, and the access list to the owner only", () => {
    expect(docShareEntryOf(liveState(), docOf(1))).toEqual({ isOwner: true });
    expect(docShareEntryOf(liveState(), docOf(1, { isOwner: false }))).toEqual({ isOwner: false });
    expect(docShareEntryOf(liveState({ role: "comment" }), docOf(1))).toBeNull();
    expect(docShareEntryOf(liveState({ role: "view" }), docOf(1))).toBeNull();
    // A doc in a Space is shared by the Space; a deck has no access list either.
    expect(docShareEntryOf(liveState(), docOf(1, { spaceId: "space-1" }))).toBeNull();
    expect(docShareEntryOf(liveState(), docOf(1, { kind: "slides" }))).toBeNull();
    // Before the room says, the list's role decides.
    expect(docShareEntryOf(null, docOf(1, { role: "view" }))).toBeNull();
    expect(docShareEntryOf(null, docOf(1))).toEqual({ isOwner: true });
    expect(docShareEntryOf(null, undefined)).toBeNull();
  });

  it("hides Share while offline (M20) and once the doc ended", () => {
    for (const status of ["offline", "access-ended", "deleted", "closed"] as const) {
      expect(docShareEntryOf(liveState({ status }), docOf(1))).toBeNull();
    }
    expect(docShareEntryOf(liveState({ status: "connecting" }), docOf(1))).toEqual({
      isOwner: true,
    });
  });
});

describe("the picker's rows", () => {
  const people = sharePeopleOf(
    [
      { userId: ada.id, name: ada.name, accessEndsAt: null },
      { userId: "devon", name: "Devon Brooks", accessEndsAt: null },
      { userId: "deepa", name: "Deepa Iyer", accessEndsAt: "2027-01-31T00:00:00.000Z" },
      { userId: "dean", name: "Dean Ended", accessEndsAt: "2026-12-01T00:00:00.000Z" },
      {
        userId: priya.kind === "user" ? priya.userId : "",
        name: "Priya Raman",
        accessEndsAt: null,
      },
    ],
    ada.id,
    now,
  );
  const channels = shareChannelsOf([
    channelOf("design", "design", { memberCount: 12 }),
    channelOf("deliveries", "deliveries", { memberCount: 5, visibility: "private" }),
    channelOf("launch", "launch"),
    channelOf("dept-old", "dept-old", { archivedAt: "2026-11-01T00:00:00.000Z" }),
    channelOf("devrel", "devrel", { isInChannel: false }),
  ]);

  it("marks the viewer and guests whose access ended, and keeps only active channels", () => {
    expect(people.map((person) => [person.userId, person.isYou, person.accessEnded])).toEqual([
      [ada.id, true, false],
      ["devon", false, false],
      ["deepa", false, false],
      ["dean", false, true],
      ["priyaUser03", false, false],
    ]);
    expect(channels.map((channel) => [channel.id, channel.isInChannel])).toEqual([
      ["design", true],
      ["deliveries", true],
      ["launch", true],
      ["devrel", false],
    ]);
  });

  it("lists matching people, then people only on Slack, and the channels the viewer is in (M13)", () => {
    const sections = pickerSectionsOf({
      query: " De ",
      people,
      channels,
      slackPeople: [
        { id: "U1", name: "Dele Okafor" },
        { id: "U2", name: "Zara Quill" },
      ],
      entries: [priya, launchEntry],
    });
    expect(sections.people).toEqual([
      { kind: "user", userId: "deepa", name: "Deepa Iyer" },
      { kind: "user", userId: "devon", name: "Devon Brooks" },
      { kind: "slack", id: "U1", name: "Dele Okafor" },
    ]);
    expect(sections.channels).toEqual([
      {
        kind: "channel",
        channelId: "deliveries",
        name: "deliveries",
        visibility: "private",
        memberCount: 5,
      },
      {
        kind: "channel",
        channelId: "design",
        name: "design",
        visibility: "public",
        memberCount: 12,
      },
    ]);
  });

  it("leaves out whoever is on the doc already, the viewer, ended guests and other channels", () => {
    const sections = pickerSectionsOf({
      query: "",
      people,
      channels,
      slackPeople: [{ id: "U1", name: "Dele Okafor" }],
      entries: [priya, launchEntry],
    });
    expect(sections.people.map(candidateKey)).toEqual(["user deepa", "user devon"]);
    expect(sections.channels.map(candidateKey)).toEqual(["channel deliveries", "channel design"]);
    // People only on Slack wait for something typed.
    expect(sections.people.some((candidate) => candidate.kind === "slack")).toBe(false);
  });

  it("says when nothing matches, and shows at most a page of each", () => {
    expect(
      isEmptyPicker(
        pickerSectionsOf({ query: "zz", people, channels, slackPeople: [], entries: [] }),
      ),
    ).toBe(true);
    const many = Array.from({ length: 55 }, (_, index) => ({
      userId: `person${index}`,
      name: `Person ${index}`,
      isYou: false,
      accessEnded: false,
    }));
    expect(
      pickerSectionsOf({ query: "", people: many, channels: [], slackPeople: [], entries: [] })
        .people,
    ).toHaveLength(50);
  });

  it("picks and lets go of people and channels, never someone only on Slack", () => {
    const devon: ShareCandidate = { kind: "user", userId: "devon", name: "Devon Brooks" };
    const design: ShareCandidate = {
      kind: "channel",
      channelId: "design",
      name: "design",
      visibility: "public",
      memberCount: 12,
    };
    const dele: ShareCandidate = { kind: "slack", id: "U1", name: "Dele Okafor" };
    const picked = togglePicked(togglePicked([], devon), design);
    expect(picked.map(candidateKey)).toEqual(["user devon", "channel design"]);
    expect(togglePicked(picked, dele)).toBe(picked);
    expect(togglePicked(picked, devon).map(candidateKey)).toEqual(["channel design"]);
  });
});

describe("the access list and the public link", () => {
  it("names entries and roles as the menus say them", () => {
    expect(shareRoles).toEqual(["edit", "comment", "view"]);
    expect(entryName(launchEntry)).toBe("#launch");
    expect(entryRoleLabel(priya)).toBe("Priya Raman, Can edit");
    expect(entryRoleLabel(launchEntry)).toBe("#launch, Can view");
    expect(peopleCount(1)).toBe("1 person");
    expect(peopleCount(9)).toBe("9 people");
  });

  it("shows the link's address without its scheme once it is on (M14)", () => {
    expect(publicLinkRowOf({ details: detailsOf({ publicLink }), workspaceAllows: true })).toEqual({
      kind: "on",
      url: publicLink.url,
      shown: "work.zeke.so/p/public-token-1",
    });
    // A link already on can still be turned off while the workspace allows none.
    expect(
      publicLinkRowOf({ details: detailsOf({ publicLink }), workspaceAllows: false }).kind,
    ).toBe("on");
  });

  it("offers Turn on to the owner, tells another editor the owner hears of it, and none when the workspace allows none", () => {
    expect(publicLinkRowOf({ details: detailsOf(), workspaceAllows: undefined })).toEqual({
      kind: "off",
      note: null,
    });
    expect(
      publicLinkRowOf({ details: detailsOf({ isOwner: false }), workspaceAllows: true }),
    ).toEqual({ kind: "off", note: "Turning this on notifies the doc owner." });
    expect(publicLinkRowOf({ details: detailsOf(), workspaceAllows: false })).toEqual({
      kind: "disabled",
      note: "Public links are turned off for this workspace.",
    });
  });
});

describe("share failures", () => {
  it("says a refused share target plainly, and keeps the typed-input copy for names", () => {
    const invalid = { kind: "refused", tag: "InvalidWorkspaceRequest", status: 400 } as const;
    expect(docShareFailureSentence(invalid)).toBe(
      "This doc cannot be shared with that person or channel.",
    );
    expect(docFailureSentence(invalid)).toBe(
      "That didn't work. Check what you entered and try again.",
    );
    // Every other failure reads as any doc action's.
    const gone = { kind: "refused", tag: "DocNotFound", status: 404 } as const;
    expect(docShareFailureSentence(gone)).toBe(docFailureSentence(gone));
  });
});

describe("Share a doc (M16)", () => {
  it("shares with the channel to read and with a person to edit, to start", () => {
    const channel = { kind: "channel", channelId: "launch", name: "launch" } as const;
    const person = { kind: "person", userId: bram.id, name: bram.name } as const;
    expect(shareADocTitle(channel)).toBe("Share with #launch");
    expect(shareADocTitle(person)).toBe("Share with Bram");
    expect(shareADocDefaultRole(channel)).toBe("view");
    expect(shareADocDefaultRole(person)).toBe("edit");
    expect(shareADocTarget(channel)).toEqual({ kind: "channel", channelId: "launch" });
    expect(shareADocTarget(person)).toEqual({ kind: "user", userId: bram.id });
  });
});

/* ------------------------------------------------------------------ */
/* The controller.                                                     */
/* ------------------------------------------------------------------ */

type Answer = DocDetailsResult | Promise<DocDetailsResult>;

/** A doc services fake: every call is recorded, and answered with the next answer set. */
const setup = () => {
  const clock = fakeClock();
  const calls: Array<unknown> = [];
  let details: Answer = { ok: true, value: detailsOf() };
  let writes: Array<Answer> = [];
  const slack = new Map<string, Promise<ReadonlyArray<{ id: string; name: string }>>>();
  let placeChanged: () => void = noop;
  let placeListeners = 0;
  const copied: Array<string> = [];
  let copyFails = false;
  const write = (call: unknown): Promise<DocDetailsResult> => {
    calls.push(call);
    const [next, ...rest] = writes;
    writes = rest;
    return Promise.resolve(next ?? { ok: false, problem: "No answer set." });
  };
  const controller = createDocShareController(docId, {
    docs: {
      docDetails: (asked) => {
        calls.push(["details", asked]);
        return Promise.resolve(details);
      },
      shareDoc: (asked, target: DocShareTarget, role: DocRole) =>
        write(["share", asked, target, role]),
      unshareDoc: (asked, target) => write(["unshare", asked, target]),
      setDocPublicLink: (asked, enabled) => write(["publicLink", asked, enabled]),
      searchDocShareSlackPeople: (query) => {
        calls.push(["slack", query]);
        return slack.get(query) ?? Promise.resolve([]);
      },
      onPlaceChanged: (listener) => {
        placeChanged = listener;
        placeListeners += 1;
        return () => {
          placeListeners -= 1;
        };
      },
    },
    copy: (text) => {
      if (copyFails) return Promise.reject(new Error("No clipboard."));
      copied.push(text);
      return Promise.resolve();
    },
    setTimer: clock.setTimer,
  });
  return {
    clock,
    calls,
    controller,
    copied,
    answerDetails: (answer: Answer) => {
      details = answer;
    },
    answerWrites: (...answers: Array<Answer>) => {
      writes = answers;
    },
    answerSlack: (query: string, people: Promise<ReadonlyArray<{ id: string; name: string }>>) => {
      slack.set(query, people);
    },
    movePlace: () => placeChanged(),
    placeListeners: () => placeListeners,
    failCopies: () => {
      copyFails = true;
    },
  };
};

/** A promise the test resolves when it chooses. */
const later = <A>() => {
  let give: (value: A) => void = noop;
  const promise = new Promise<A>((resolve) => {
    give = resolve;
  });
  return { promise, give };
};

describe("the share controller", () => {
  it("reads the doc's details when it starts, and stops listening when it stops", async () => {
    const context = setup();
    expect(context.controller.getSnapshot().status).toBe("loading");
    const stop = context.controller.start();
    await settle();
    expect(context.controller.getSnapshot()).toMatchObject({
      status: "ready",
      details: detailsOf(),
      problem: null,
    });
    expect(context.placeListeners()).toBe(1);
    stop();
    expect(context.placeListeners()).toBe(0);
  });

  it("says why the details could not be read, and reads them again on Try again", async () => {
    const context = setup();
    context.answerDetails({ ok: false, problem: "You're offline." });
    context.controller.start();
    await settle();
    expect(context.controller.getSnapshot()).toMatchObject({
      status: "failed",
      problem: "You're offline.",
    });
    context.answerDetails({ ok: true, value: detailsOf() });
    await context.controller.refresh();
    expect(context.controller.getSnapshot()).toMatchObject({ status: "ready", problem: null });
  });

  it("ends, offering nothing, once the doc is gone for the person", async () => {
    const context = setup();
    context.answerDetails({
      ok: false,
      problem: "This doc isn't available any more.",
      accessLost: true,
    });
    context.controller.start();
    await settle();
    expect(context.controller.getSnapshot()).toMatchObject({
      status: "ended",
      problem: "This doc isn't available any more.",
    });
    context.controller.openPicker();
    expect(await context.controller.setPublicLink(true)).toBe(false);
    expect(context.controller.getSnapshot().picker).toBeNull();
  });

  it("ends when the person moves workspace or account, dropping a read still on its way", async () => {
    const context = setup();
    const read = later<DocDetailsResult>();
    context.answerDetails(read.promise);
    context.controller.start();
    context.movePlace();
    read.give({ ok: true, value: detailsOf() });
    await settle();
    expect(context.controller.getSnapshot()).toMatchObject({
      status: "ended",
      problem: switchedProblem,
      details: null,
    });
  });

  it("changes a role and removes an entry, keeping each answer (M12)", async () => {
    const context = setup();
    context.answerDetails({ ok: true, value: detailsOf({ entries: [priya, launchEntry] }) });
    context.controller.start();
    await settle();
    const commenting = detailsOf({ entries: [{ ...priya, role: "comment" }, launchEntry] });
    context.answerWrites({ ok: true, value: commenting });
    expect(await context.controller.changeRole(priya, "comment")).toBe(true);
    expect(context.controller.getSnapshot().details).toEqual(commenting);
    // The same role sends nothing.
    expect(await context.controller.changeRole(launchEntry, "view")).toBe(false);
    context.answerWrites({
      ok: true,
      value: detailsOf({ entries: [{ ...priya, role: "comment" }] }),
    });
    expect(await context.controller.remove(launchEntry)).toBe(true);
    expect(context.calls.slice(1)).toEqual([
      ["share", docId, { kind: "user", userId: "priyaUser03" }, "comment"],
      ["unshare", docId, { kind: "channel", channelId: "launch" }],
    ]);
    expect(context.controller.getSnapshot().details?.entries).toHaveLength(1);
  });

  it("lets only the owner change the access list", async () => {
    const context = setup();
    context.answerDetails({ ok: true, value: detailsOf({ isOwner: false, entries: [priya] }) });
    context.controller.start();
    await settle();
    expect(await context.controller.changeRole(priya, "view")).toBe(false);
    expect(await context.controller.remove(priya)).toBe(false);
    context.controller.openPicker();
    expect(context.controller.getSnapshot().picker).toBeNull();
    expect(context.calls).toEqual([["details", docId]]);
  });

  it("keeps the list as it was and says why when a change fails", async () => {
    const context = setup();
    context.answerDetails({ ok: true, value: detailsOf({ entries: [priya] }) });
    context.controller.start();
    await settle();
    context.answerWrites({ ok: false, problem: "Your access to this doc can't do that." });
    expect(await context.controller.changeRole(priya, "view")).toBe(false);
    expect(context.controller.getSnapshot()).toMatchObject({
      status: "ready",
      busy: false,
      problem: "Your access to this doc can't do that.",
      details: detailsOf({ entries: [priya] }),
    });
    context.controller.dismissProblem();
    expect(context.controller.getSnapshot().problem).toBeNull();
  });

  it("sends one change at a time, and never lets an older read paint over it", async () => {
    const context = setup();
    context.controller.start();
    await settle();
    const write = later<DocDetailsResult>();
    context.answerWrites(write.promise);
    const read = later<DocDetailsResult>();
    context.answerDetails(read.promise);
    const reading = context.controller.refresh();
    const turning = context.controller.setPublicLink(true);
    expect(context.controller.getSnapshot().busy).toBe(true);
    // A second change while the first is on its way is not sent.
    expect(await context.controller.setPublicLink(true)).toBe(false);
    write.give({ ok: true, value: detailsOf({ publicLink, hasPublicLink: true }) });
    expect(await turning).toBe(true);
    read.give({ ok: true, value: detailsOf() });
    await reading;
    expect(context.controller.getSnapshot().details?.publicLink).toEqual(publicLink);
    expect(context.calls.filter((call) => Array.isArray(call) && call[0] === "publicLink")).toEqual(
      [["publicLink", docId, true]],
    );
  });

  it("turns the public link on and off, and copies its whole address with a moment of Copied (M14)", async () => {
    const context = setup();
    context.controller.start();
    await settle();
    // Nothing to copy while the link is off.
    await context.controller.copyLink();
    expect(context.copied).toEqual([]);
    context.answerWrites({ ok: true, value: detailsOf({ publicLink, hasPublicLink: true }) });
    expect(await context.controller.setPublicLink(true)).toBe(true);
    // Already on: nothing is sent.
    expect(await context.controller.setPublicLink(true)).toBe(false);
    await context.controller.copyLink();
    expect(context.copied).toEqual([publicLink.url]);
    expect(context.controller.getSnapshot().copy).toBe("copied");
    await context.clock.advance(copiedForMs);
    expect(context.controller.getSnapshot().copy).toBe("idle");
    context.answerWrites({ ok: true, value: detailsOf() });
    expect(await context.controller.setPublicLink(false)).toBe(true);
    expect(context.controller.getSnapshot().details?.publicLink).toBeNull();
  });

  it("keeps the switch as turned while the server answers, and turns it back on a failure", async () => {
    const context = setup();
    context.controller.start();
    await settle();
    expect(context.controller.getSnapshot().pendingPublicLink).toBeNull();
    const refused = later<DocDetailsResult>();
    context.answerWrites(refused.promise);
    const turning = context.controller.setPublicLink(true);
    expect(context.controller.getSnapshot()).toMatchObject({ busy: true, pendingPublicLink: true });
    refused.give({ ok: false, problem: "Public links are turned off for this workspace." });
    expect(await turning).toBe(false);
    expect(context.controller.getSnapshot()).toMatchObject({
      busy: false,
      pendingPublicLink: null,
      problem: "Public links are turned off for this workspace.",
    });
    expect(context.controller.getSnapshot().details?.publicLink).toBeNull();
    // Turned again, it holds on until the server takes it.
    const accepted = later<DocDetailsResult>();
    context.answerWrites(accepted.promise);
    const on = context.controller.setPublicLink(true);
    expect(context.controller.getSnapshot().pendingPublicLink).toBe(true);
    accepted.give({ ok: true, value: detailsOf({ publicLink }) });
    expect(await on).toBe(true);
    expect(context.controller.getSnapshot().pendingPublicLink).toBeNull();
    expect(context.controller.getSnapshot().details?.publicLink).toEqual(publicLink);
  });

  it("says Could not copy when the clipboard refuses", async () => {
    const context = setup();
    context.answerDetails({ ok: true, value: detailsOf({ publicLink }) });
    context.controller.start();
    await settle();
    context.failCopies();
    await context.controller.copyLink();
    expect(context.controller.getSnapshot().copy).toBe("failed");
  });

  it("asks for people only on Slack once typing settles, keeping only the newest words' answer", async () => {
    const context = setup();
    context.controller.start();
    await settle();
    context.controller.openPicker();
    const slow = later<ReadonlyArray<{ id: string; name: string }>>();
    context.answerSlack("d", slow.promise);
    context.answerSlack("de", Promise.resolve([{ id: "U1", name: "Dele Okafor" }]));
    context.controller.setQuery("d");
    await context.clock.advance(slackSearchDelayMs);
    context.controller.setQuery("de");
    await context.clock.advance(slackSearchDelayMs - 1);
    // Still typing: only the first search went out.
    expect(context.calls.filter((call) => Array.isArray(call) && call[0] === "slack")).toEqual([
      ["slack", "d"],
    ]);
    await context.clock.advance(1);
    expect(context.controller.getSnapshot().picker?.slackPeople).toEqual([
      { id: "U1", name: "Dele Okafor" },
    ]);
    // The older search answers late: it is dropped.
    slow.give([{ id: "U9", name: "Dana Late" }]);
    await settle();
    expect(context.controller.getSnapshot().picker?.slackPeople).toEqual([
      { id: "U1", name: "Dele Okafor" },
    ]);
    // Clearing the words clears them, and asks nothing.
    context.controller.setQuery("  ");
    await context.clock.advance(slackSearchDelayMs);
    expect(context.controller.getSnapshot().picker?.slackPeople).toEqual([]);
    expect(context.calls.filter((call) => Array.isArray(call) && call[0] === "slack")).toHaveLength(
      2,
    );
  });

  it("drops a search still on its way when the picker closes", async () => {
    const context = setup();
    context.controller.start();
    await settle();
    context.controller.openPicker();
    context.controller.setQuery("de");
    context.controller.closePicker();
    await context.clock.advance(slackSearchDelayMs);
    expect(context.calls.some((call) => Array.isArray(call) && call[0] === "slack")).toBe(false);
    expect(context.controller.getSnapshot().picker).toBeNull();
  });

  it("adds every picked person and channel with the chosen role, then shows the list (M13)", async () => {
    const context = setup();
    context.controller.start();
    await settle();
    context.controller.openPicker();
    expect(context.controller.getSnapshot().picker).toEqual({
      query: "",
      role: "edit",
      picked: [],
      slackPeople: [],
    });
    const devon: ShareCandidate = { kind: "user", userId: "devon", name: "Devon Brooks" };
    const design: ShareCandidate = {
      kind: "channel",
      channelId: "design",
      name: "design",
      visibility: "public",
      memberCount: 12,
    };
    context.controller.togglePick(devon);
    context.controller.togglePick(design);
    context.controller.togglePick({ kind: "slack", id: "U1", name: "Dele Okafor" });
    context.controller.setPickerRole("comment");
    const withDevon = detailsOf({
      entries: [{ ...priya, userId: "devon", name: "Devon Brooks", role: "comment" }],
    });
    const withBoth = detailsOf({
      entries: [
        ...withDevon.entries,
        { ...launchEntry, channelId: "design", name: "design", role: "comment" },
      ],
    });
    context.answerWrites({ ok: true, value: withDevon }, { ok: true, value: withBoth });
    expect(await context.controller.addPicked()).toBe(true);
    expect(context.calls.slice(1)).toEqual([
      ["share", docId, { kind: "user", userId: "devon" }, "comment"],
      ["share", docId, { kind: "channel", channelId: "design" }, "comment"],
    ]);
    expect(context.controller.getSnapshot()).toMatchObject({ picker: null, details: withBoth });
  });

  it("stops adding once the picker closes, and never closes one opened after it", async () => {
    const context = setup();
    context.controller.start();
    await settle();
    context.controller.openPicker();
    const devon: ShareCandidate = { kind: "user", userId: "devon", name: "Devon Brooks" };
    const deepa: ShareCandidate = { kind: "user", userId: "deepa", name: "Deepa Iyer" };
    context.controller.togglePick(devon);
    context.controller.togglePick(deepa);
    const first = later<DocDetailsResult>();
    context.answerWrites(first.promise, { ok: true, value: detailsOf() });
    const adding = context.controller.addPicked();
    context.controller.closePicker();
    context.controller.openPicker();
    first.give({ ok: true, value: detailsOf() });
    expect(await adding).toBe(false);
    expect(context.controller.getSnapshot().busy).toBe(false);
    context.controller.togglePick(deepa);
    // Deepa was never sent, and the new picker keeps her picked.
    expect(context.calls.filter((call) => Array.isArray(call) && call[0] === "share")).toEqual([
      ["share", docId, { kind: "user", userId: "devon" }, "edit"],
    ]);
    expect(context.controller.getSnapshot().picker).toMatchObject({ picked: [deepa] });
  });

  it("holds the picks, role and words still for the whole add", async () => {
    const context = setup();
    context.controller.start();
    await settle();
    context.controller.openPicker();
    const devon: ShareCandidate = { kind: "user", userId: "devon", name: "Devon Brooks" };
    const deepa: ShareCandidate = { kind: "user", userId: "deepa", name: "Deepa Iyer" };
    const dean: ShareCandidate = { kind: "user", userId: "dean", name: "Dean Ross" };
    context.controller.togglePick(devon);
    context.controller.togglePick(deepa);
    const first = later<DocDetailsResult>();
    const second = later<DocDetailsResult>();
    context.answerWrites(first.promise, second.promise);
    const adding = context.controller.addPicked();
    const during = context.controller.getSnapshot();
    expect(during.busy).toBe(true);
    // Unchecking Deepa, checking Dean, another role or other words: none is kept.
    context.controller.togglePick(deepa);
    context.controller.togglePick(dean);
    context.controller.setPickerRole("view");
    context.controller.setQuery("de");
    expect(context.controller.getSnapshot().picker).toBe(during.picker);
    first.give({ ok: true, value: detailsOf() });
    await settle();
    // Still busy between one send and the next.
    expect(context.controller.getSnapshot().busy).toBe(true);
    context.controller.togglePick(dean);
    second.give({ ok: true, value: detailsOf() });
    expect(await adding).toBe(true);
    await context.clock.advance(slackSearchDelayMs);
    expect(context.calls.slice(1)).toEqual([
      ["share", docId, { kind: "user", userId: "devon" }, "edit"],
      ["share", docId, { kind: "user", userId: "deepa" }, "edit"],
    ]);
    expect(context.controller.getSnapshot()).toMatchObject({ busy: false, picker: null });
  });

  it("stops at the first failure, keeping what was not added picked", async () => {
    const context = setup();
    context.controller.start();
    await settle();
    context.controller.openPicker();
    const devon: ShareCandidate = { kind: "user", userId: "devon", name: "Devon Brooks" };
    const deepa: ShareCandidate = { kind: "user", userId: "deepa", name: "Deepa Iyer" };
    context.controller.togglePick(devon);
    context.controller.togglePick(deepa);
    context.answerWrites(
      { ok: true, value: detailsOf() },
      { ok: false, problem: "That person is no longer in this workspace." },
    );
    expect(await context.controller.addPicked()).toBe(false);
    expect(context.controller.getSnapshot()).toMatchObject({
      problem: "That person is no longer in this workspace.",
      picker: { picked: [deepa] },
    });
    // Nothing picked, nothing sent.
    context.controller.togglePick(deepa);
    expect(await context.controller.addPicked()).toBe(false);
  });

  it("ends mid-add when the doc is gone, sending nothing more", async () => {
    const context = setup();
    context.controller.start();
    await settle();
    context.controller.openPicker();
    context.controller.togglePick({ kind: "user", userId: "devon", name: "Devon Brooks" });
    context.controller.togglePick({ kind: "user", userId: "deepa", name: "Deepa Iyer" });
    context.answerWrites({
      ok: false,
      problem: "This doc isn't available any more.",
      accessLost: true,
    });
    expect(await context.controller.addPicked()).toBe(false);
    expect(context.controller.getSnapshot()).toMatchObject({ status: "ended", picker: null });
    expect(context.calls.filter((call) => Array.isArray(call) && call[0] === "share")).toHaveLength(
      1,
    );
  });

  it("opens again afresh: the last details show while they are read again, and a change from before is dropped", async () => {
    const context = setup();
    const stop = context.controller.start();
    await settle();
    context.controller.openPicker();
    const write = later<DocDetailsResult>();
    context.answerWrites(write.promise);
    const turning = context.controller.setPublicLink(true);
    stop();
    // Closing leaves nothing passing behind.
    expect(context.controller.getSnapshot()).toMatchObject({
      busy: false,
      picker: null,
      pendingPublicLink: null,
    });
    const reread = later<DocDetailsResult>();
    context.answerDetails(reread.promise);
    context.controller.start();
    expect(context.controller.getSnapshot()).toMatchObject({
      status: "ready",
      details: detailsOf(),
      busy: false,
      picker: null,
      problem: null,
    });
    write.give({ ok: true, value: detailsOf({ publicLink }) });
    expect(await turning).toBe(false);
    expect(context.controller.getSnapshot().details?.publicLink).toBeNull();
    reread.give({ ok: true, value: detailsOf({ entries: [priya] }) });
    await settle();
    expect(context.controller.getSnapshot().details?.entries).toEqual([priya]);
  });

  it("keeps nothing that answers after it stopped", async () => {
    const context = setup();
    const read = later<DocDetailsResult>();
    context.answerDetails(read.promise);
    const stop = context.controller.start();
    stop();
    read.give({ ok: true, value: detailsOf() });
    await settle();
    expect(context.controller.getSnapshot()).toMatchObject({ status: "loading", details: null });
  });
});
