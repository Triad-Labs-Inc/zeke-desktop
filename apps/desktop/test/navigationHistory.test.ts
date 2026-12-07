import { describe, expect, it } from "vitest";
import {
  back,
  canGoBack,
  canGoForward,
  currentLocation,
  emptyHistory,
  forward,
  goTo,
  historyLimit,
  type Location,
  type Navigation,
  type NavigationHistory,
  open,
  reconcile,
  recentsLimit,
  type Screen,
  settle,
  startNavigation,
  traverse,
  visit,
} from "../src/renderer/lib/navigationHistory.ts";

const home = (channelId: string | null): Location => ({ place: "home", channelId });
const dms = (channelId: string | null): Location => ({ place: "dms", channelId });
const inbox: Location = { place: "inbox", channelId: null };
const members: Location = { place: "members", channelId: null };
const browseChannels: Location = { place: "browse-channels", channelId: null };

const visitAll = (locations: ReadonlyArray<Location>, from: NavigationHistory = emptyHistory) =>
  locations.reduce(visit, from);

describe("visit", () => {
  it("records each new stop, and the same stop again changes nothing", () => {
    const history = visitAll([home("c-general"), home("c-design"), inbox]);
    expect(history.entries).toEqual([home("c-general"), home("c-design"), inbox]);
    expect(history.index).toBe(2);
    expect(visit(history, inbox)).toBe(history);
  });

  it("replaces a place with nothing picked by the first pick in it", () => {
    // Home while its channels load, then general.
    expect(visitAll([home(null), home("c-general")]).entries).toEqual([home("c-general")]);
    // DMs before a conversation is picked, then Grace.
    const history = visitAll([home("c-general"), dms(null), dms("d-grace")]);
    expect(history.entries).toEqual([home("c-general"), dms("d-grace")]);
    // Another place after nothing picked is a new stop.
    expect(visitAll([dms(null), inbox]).entries).toEqual([dms(null), inbox]);
  });

  it("drops what was ahead once a new stop follows Back", () => {
    const walked = back(back(visitAll([home("c-general"), home("c-design"), inbox])));
    expect(currentLocation(walked)).toEqual(home("c-general"));
    const branched = visit(walked, members);
    expect(branched.entries).toEqual([home("c-general"), members]);
    expect(canGoForward(branched)).toBe(false);
  });

  it("keeps the newest stops past the limit", () => {
    const many = Array.from({ length: historyLimit + 10 }, (_, index) => home(`c-${index}`));
    const history = visitAll(many);
    expect(history.entries).toHaveLength(historyLimit);
    expect(history.entries[0]).toEqual(home("c-10"));
    expect(currentLocation(history)).toEqual(home(`c-${historyLimit + 9}`));
  });
});

describe("Browse channels", () => {
  it("is a stop of its own, which Back leaves and Forward returns to", () => {
    const history = visitAll([home("c-general"), browseChannels, home("c-design")]);
    expect(history.entries).toEqual([home("c-general"), browseChannels, home("c-design")]);
    expect(currentLocation(back(history))).toEqual(browseChannels);
    expect(currentLocation(forward(back(back(history))))).toEqual(browseChannels);
    expect(history.recents).toContainEqual(browseChannels);
  });
});

describe("back and forward", () => {
  it("walk the stops, and stop at either end", () => {
    let history = visitAll([home("c-general"), home("c-design"), inbox]);
    expect(canGoBack(history)).toBe(true);
    expect(canGoForward(history)).toBe(false);
    expect(forward(history)).toBe(history);

    history = back(history);
    expect(currentLocation(history)).toEqual(home("c-design"));
    history = back(history);
    expect(currentLocation(history)).toEqual(home("c-general"));
    expect(canGoBack(history)).toBe(false);
    expect(back(history)).toBe(history);

    history = forward(history);
    expect(currentLocation(history)).toEqual(home("c-design"));
    expect(canGoForward(history)).toBe(true);
  });

  it("go nowhere in an empty history", () => {
    expect(canGoBack(emptyHistory)).toBe(false);
    expect(canGoForward(emptyHistory)).toBe(false);
    expect(back(emptyHistory)).toBe(emptyHistory);
  });
});

describe("recents", () => {
  it("lists one entry per channel or place, newest first, Back's stop included", () => {
    const history = visitAll([home("c-general"), home("c-design"), inbox, dms("c-design")]);
    expect(history.recents).toEqual([dms("c-design"), inbox, home("c-general")]);
    expect(back(history).recents[0]).toEqual(inbox);
  });

  it("never lists Home while its channels load, and keeps the newest past the limit", () => {
    expect(visitAll([home(null)]).recents).toEqual([]);
    const many = Array.from({ length: recentsLimit + 3 }, (_, index) => home(`c-${index}`));
    const recents = visitAll(many).recents;
    expect(recents).toHaveLength(recentsLimit);
    expect(recents[0]).toEqual(home(`c-${recentsLimit + 2}`));
  });
});

describe("visit, after a place with nothing picked", () => {
  it("returns to the stop before rather than repeating it", () => {
    // A workspace returned to: Home before its channels load, then design again.
    const history = visitAll([home("c-general"), home("c-design"), home(null), home("c-design")]);
    expect(history.entries).toEqual([home("c-general"), home("c-design")]);
    expect(history.index).toBe(1);
  });
});

/** The screen with `selected` on it, of the channels listed (all of these by default). */
const screenOf = (
  selected: string | null,
  listed: ReadonlyArray<string> | null = ["c-general", "c-design", "c-ideas", "d-grace"],
): Screen => ({
  channels: {
    selectedChannelId: selected,
    selectedIsConversation: selected?.startsWith("d-") ?? false,
    listed: listed === null ? null : new Set(listed),
  },
});
const loading: Screen = { channels: null };

/** Reconciles until the navigation agrees with each screen in turn, as renders do. */
const settleOn = (navigation: Navigation, ...screens: ReadonlyArray<Screen>) =>
  screens.reduce((current, screen) => reconcile(current, screen), navigation);

/** A navigation that visited `channels` in Home, the last one on screen. */
const visited = (...channels: ReadonlyArray<string>) =>
  channels.reduce(
    (navigation, channelId) => reconcile(navigation, screenOf(channelId)),
    startNavigation(),
  );

describe("reconcile", () => {
  it("records what is on screen, then changes nothing while they agree", () => {
    const navigation = visited("c-general", "c-design");
    expect(navigation.history.entries).toEqual([home("c-general"), home("c-design")]);
    expect(reconcile(navigation, screenOf("c-design"))).toBe(navigation);
  });

  it("records nothing for Home while the workspace's channels are not known", () => {
    // Returning to a workspace: the workspaces arrive before its channels.
    const returned = startNavigation(visited("c-general", "c-design").history);
    const loadingNow = reconcile(returned, loading);
    expect(loadingNow).toBe(returned);
    const shown = reconcile(loadingNow, screenOf("c-design"));
    expect(shown).toBe(returned);
    expect(canGoBack(shown.history)).toBe(true);
    expect(currentLocation(back(shown.history))).toEqual(home("c-general"));
  });

  it("records a pushed stop once its channel is on screen, and nothing on the way", () => {
    const moved = open(visited("c-general"), home("c-ideas"), screenOf("c-general"));
    expect(moved.select).toBe("c-ideas");
    // The screen before the channel arrives is not a stop.
    const waiting = reconcile(moved.navigation, screenOf("c-general"));
    expect(waiting).toBe(moved.navigation);
    const arrived = reconcile(waiting, screenOf("c-ideas"));
    expect(arrived.pending).toBeNull();
    expect(arrived.history.entries).toEqual([home("c-general"), home("c-ideas")]);
  });

  it("gives way to the screen once the main process has answered without the pushed channel", () => {
    const moved = open(visited("c-general"), home("c-ideas"), screenOf("c-general"));
    const pending = moved.navigation.pending!;
    const answered = reconcile(settle(moved.navigation, pending), screenOf("c-general"));
    expect(answered.pending).toBeNull();
    expect(answered.history.entries).toEqual([home("c-general")]);
  });

  it("drops the stops and recents of channels that have gone, merging what ends up alike", () => {
    const navigation = settleOn(
      visited("c-general", "c-design", "c-general", "c-ideas"),
      screenOf("c-ideas", ["c-general", "c-ideas"]),
    );
    expect(navigation.history.entries).toEqual([home("c-general"), home("c-ideas")]);
    expect(navigation.history.index).toBe(1);
    expect(navigation.history.recents).toEqual([home("c-ideas"), home("c-general")]);
  });

  it("keeps a previewed channel while it is on screen, and drops it once left", () => {
    const listed = ["c-general", "c-design"];
    const previewing = settleOn(visited("c-general"), screenOf("c-preview", listed));
    expect(currentLocation(previewing.history)).toEqual(home("c-preview"));
    const left = settleOn(previewing, screenOf("c-design", listed));
    expect(left.history.entries).toEqual([home("c-general"), home("c-design")]);
  });
});

describe("traverse", () => {
  it("moves the history at once, records nothing on the way, and arrives in place", () => {
    const navigation = visited("c-general", "c-design", "c-ideas");
    const moved = traverse(navigation, back, screenOf("c-ideas"))!;
    expect(moved.select).toBe("c-design");
    expect(currentLocation(moved.navigation.history)).toEqual(home("c-design"));
    expect(reconcile(moved.navigation, screenOf("c-ideas"))).toBe(moved.navigation);
    const arrived = reconcile(moved.navigation, screenOf("c-design"));
    expect(arrived.pending).toBeNull();
    expect(arrived.history.entries).toHaveLength(3);
    expect(canGoForward(arrived.history)).toBe(true);
  });

  it("steps twice on two quick presses, and keeps Forward", () => {
    const navigation = visited("c-general", "c-design", "c-ideas");
    const first = traverse(navigation, back, screenOf("c-ideas"))!;
    const second = traverse(first.navigation, back, screenOf("c-ideas"))!;
    expect(second.select).toBe("c-general");
    // The first press's channel arrives first: not a stop, and not the end of the move.
    const between = reconcile(second.navigation, screenOf("c-design"));
    expect(between).toBe(second.navigation);
    const arrived = reconcile(between, screenOf("c-general"));
    expect(arrived.pending).toBeNull();
    expect(arrived.history.index).toBe(0);
    expect(arrived.history.entries).toEqual([home("c-general"), home("c-design"), home("c-ideas")]);
  });

  it("skips the stops of channels that have gone", () => {
    const navigation = visited("c-general", "c-design", "c-ideas");
    const screen = screenOf("c-ideas", ["c-general", "c-ideas"]);
    const moved = traverse(navigation, back, screen)!;
    expect(moved.select).toBe("c-general");
    const arrived = reconcile(moved.navigation, screenOf("c-general", ["c-general", "c-ideas"]));
    expect(arrived.history.entries).toEqual([home("c-general"), home("c-ideas")]);
    expect(canGoForward(arrived.history)).toBe(true);
    expect(traverse(arrived, back, screen)).toBeUndefined();
  });

  it("drops a stop whose channel never came, stays on screen, and keeps Forward", () => {
    const navigation = visited("c-general", "c-design", "c-ideas", "c-general");
    const twoBack = traverse(
      traverse(navigation, back, screenOf("c-general"))!.navigation,
      back,
      screenOf("c-general"),
    )!;
    const onIdeas = reconcile(
      reconcile(twoBack.navigation, screenOf("c-ideas")),
      screenOf("c-design"),
    );
    expect(currentLocation(onIdeas.history)).toEqual(home("c-design"));
    // Back again: the main process refuses general this time (not yet listed for it).
    const refused = traverse(onIdeas, back, screenOf("c-design"))!;
    const answered = reconcile(
      settle(refused.navigation, refused.navigation.pending!),
      screenOf("c-design"),
    );
    expect(answered.pending).toBeNull();
    expect(answered.history.entries).toEqual([
      home("c-design"),
      home("c-ideas"),
      home("c-general"),
    ]);
    expect(currentLocation(answered.history)).toEqual(home("c-design"));
    expect(canGoForward(answered.history)).toBe(true);
  });

  it("takes what DMs shows at a stop with nothing picked, without dropping Forward", () => {
    const navigation = [home("c-general"), dms(null), inbox, dms(null), dms("d-grace")].reduce(
      (current, location) =>
        reconcile(
          goTo(current, location.place, screenOf(location.channelId ?? "c-general")),
          screenOf(location.channelId ?? (location.place === "dms" ? "c-general" : "d-grace")),
        ),
      startNavigation(),
    );
    expect(navigation.history.entries).toEqual([
      home("c-general"),
      dms(null),
      inbox,
      dms("d-grace"),
    ]);
    const toInbox = reconcile(
      traverse(navigation, back, screenOf("d-grace"))!.navigation,
      screenOf("d-grace"),
    );
    expect(currentLocation(toInbox.history)).toEqual(inbox);
    const moved = traverse(toInbox, back, screenOf("d-grace"))!;
    expect(moved.select).toBeNull();
    const arrived = reconcile(moved.navigation, screenOf("d-grace"));
    expect(arrived.pending).toBeNull();
    expect(arrived.history.entries).toEqual([
      home("c-general"),
      dms("d-grace"),
      inbox,
      dms("d-grace"),
    ]);
    expect(arrived.history.index).toBe(1);
    expect(canGoForward(arrived.history)).toBe(true);
  });

  it("is left for a new move: the index returns to the stop on screen first", () => {
    const navigation = visited("c-general", "c-design", "c-ideas");
    const moved = traverse(navigation, back, screenOf("c-ideas"))!;
    const branched = goTo(moved.navigation, "members", screenOf("c-ideas"));
    expect(branched.pending).toBeNull();
    expect(currentLocation(branched.history)).toEqual(home("c-ideas"));
    const shown = reconcile(branched, screenOf("c-ideas"));
    expect(shown.history.entries).toEqual([
      home("c-general"),
      home("c-design"),
      home("c-ideas"),
      members,
    ]);
  });

  it("moves straight to Home when a channel is selected while viewing a live conversation in DMs", () => {
    const listed = ["c-general", "c-design", "d-grace"];
    const onGeneral = reconcile(startNavigation(), screenOf("c-general", listed));
    const inDms = reconcile(
      goTo(onGeneral, "dms", screenOf("d-grace", listed)),
      screenOf("d-grace", listed),
    );
    const moved = reconcile(inDms, screenOf("c-design", listed));
    expect(moved.place).toBe("home");
    expect(moved.history.entries).toEqual([home("c-general"), dms("d-grace"), home("c-design")]);
  });

  it("stays in DMs when hiding a conversation after visiting another conversation", () => {
    const allListed = ["c-general", "d-alice", "d-bob"];
    const onGeneral = reconcile(startNavigation(), screenOf("c-general", allListed));
    const onAlice = reconcile(
      goTo(onGeneral, "dms", screenOf("d-alice", allListed)),
      screenOf("d-alice", allListed),
    );
    const onBob = reconcile(onAlice, screenOf("d-bob", allListed));
    expect(onBob.history.entries).toEqual([home("c-general"), dms("d-alice"), dms("d-bob")]);

    // Hiding Bob drops d-bob from the list and the main process falls back to #general.
    const afterHide = reconcile(onBob, screenOf("c-general", ["c-general", "d-alice"]));
    expect(afterHide.place).toBe("dms");
    expect(currentLocation(afterHide.history)).toEqual(dms(null));
  });

  it("supersedes an in-flight Back when Forward returns to the channel still on screen", () => {
    const navigation = visited("c-general", "c-design", "c-ideas");
    const backStep = traverse(navigation, back, screenOf("c-ideas"))!;
    expect(backStep.select).toBe("c-design");

    // Forward before c-design arrives: c-ideas is still selected, so it asks
    // for c-ideas again and waits for that answer before clearing.
    const forwardStep = traverse(backStep.navigation, forward, screenOf("c-ideas"))!;
    expect(forwardStep.select).toBe("c-ideas");

    // Next render while c-ideas is still on screen keeps the move pending.
    const stillWaiting = reconcile(forwardStep.navigation, screenOf("c-ideas"));
    expect(stillWaiting.pending).not.toBeNull();

    // A late push from the superseded Back is ignored instead of recording a visit.
    const stalePush = reconcile(stillWaiting, screenOf("c-design"));
    expect(stalePush.pending).not.toBeNull();
    expect(stalePush.history.entries).toEqual([
      home("c-general"),
      home("c-design"),
      home("c-ideas"),
    ]);
    expect(stalePush.history.index).toBe(2);

    // Once Forward settles with c-ideas on screen, the pending move clears.
    const settled = reconcile(
      settle(stalePush, forwardStep.navigation.pending!),
      screenOf("c-ideas"),
    );
    expect(settled.pending).toBeNull();
    expect(settled.history.entries).toEqual([home("c-general"), home("c-design"), home("c-ideas")]);
    expect(settled.history.index).toBe(2);
  });

  it("supersedes an in-flight Back when open picks the channel still on screen", () => {
    const navigation = visited("c-general", "c-design", "c-ideas");
    const backStep = traverse(navigation, back, screenOf("c-ideas"))!;
    const reopened = open(backStep.navigation, home("c-ideas"), screenOf("c-ideas"));
    expect(reopened.select).toBe("c-ideas");

    const stillWaiting = reconcile(reopened.navigation, screenOf("c-ideas"));
    expect(stillWaiting.pending).not.toBeNull();
    const stalePush = reconcile(stillWaiting, screenOf("c-design"));
    expect(stalePush.pending).not.toBeNull();

    const settled = reconcile(settle(stalePush, reopened.navigation.pending!), screenOf("c-ideas"));
    expect(settled.pending).toBeNull();
    expect(currentLocation(settled.history)).toEqual(home("c-ideas"));
  });

  it("keeps prior stops when abandoning multiple quick Back presses for a new place", () => {
    const navigation = visited("c-general", "c-design", "c-ideas", "c-random");
    const first = traverse(navigation, back, screenOf("c-random"))!;
    const second = traverse(first.navigation, back, screenOf("c-random"))!;
    expect(currentLocation(second.navigation.history)).toEqual(home("c-design"));

    // Open Inbox while c-random is still on screen: index returns to c-random, not c-design.
    const branched = goTo(second.navigation, "inbox", screenOf("c-random"));
    expect(currentLocation(branched.history)).toEqual(home("c-random"));
    const shown = reconcile(branched, screenOf("c-random"));
    expect(shown.history.entries).toEqual([
      home("c-general"),
      home("c-design"),
      home("c-ideas"),
      home("c-random"),
      inbox,
    ]);
    expect(shown.history.index).toBe(4);
  });

  it("keeps the channel on screen when abandoning a Back that crossed Inbox", () => {
    const listed = ["c-a2", "c-a", "c-b"];
    const onA2 = reconcile(startNavigation(), screenOf("c-a2", listed));
    const onA = reconcile(onA2, screenOf("c-a", listed));
    const onInbox = reconcile(goTo(onA, "inbox", screenOf("c-a", listed)), screenOf("c-a", listed));
    const onB = reconcile(
      open(onInbox, home("c-b"), screenOf("c-a", listed)).navigation,
      screenOf("c-b", listed),
    );

    const step1 = traverse(onB, back, screenOf("c-b", listed))!;
    const step2 = traverse(step1.navigation, back, screenOf("c-b", listed))!;
    const step3 = traverse(step2.navigation, back, screenOf("c-b", listed))!;
    // c-a arrives while step3 is still waiting for c-a2, then the person opens Members.
    const branched = goTo(step3.navigation, "members", screenOf("c-a", listed));
    const shown = reconcile(branched, screenOf("c-a", listed));
    expect(shown.history.entries).toEqual([home("c-a2"), home("c-a"), members]);
  });

  it("stays anchored after a channel disappears during an in-flight Back", () => {
    const listed = ["c-design", "c-ideas", "c-random"];
    const onDesign = reconcile(startNavigation(), screenOf("c-design", listed));
    const onIdeas = reconcile(onDesign, screenOf("c-ideas", listed));
    const onRandom = reconcile(onIdeas, screenOf("c-random", listed));
    // Go Back from c-random toward c-ideas so a channel select is genuinely in flight.
    const step1 = traverse(onRandom, back, screenOf("c-random", listed))!;
    expect(step1.select).toBe("c-ideas");
    // c-design disappears while Back is still pending; then Inbox is opened while c-random is shown.
    const afterDrop = reconcile(step1.navigation, screenOf("c-random", ["c-ideas", "c-random"]));
    expect(afterDrop.pending).not.toBeNull();
    const branched = goTo(afterDrop, "inbox", screenOf("c-random", ["c-ideas", "c-random"]));
    const shown = reconcile(branched, screenOf("c-random", ["c-ideas", "c-random"]));
    expect(shown.history.entries).toEqual([home("c-ideas"), home("c-random"), inbox]);
    expect(shown.history.index).toBe(2);
  });
});
