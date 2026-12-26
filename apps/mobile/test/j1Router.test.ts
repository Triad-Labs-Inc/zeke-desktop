import { describe, expect, it } from "vitest";
import {
  currentWorkspaceId,
  guardRedirect,
  type J1State,
  j1Destination,
  type PendingPush,
  pushNavigationAction,
  screenOfSegments,
  screenPaths,
} from "../src/state/j1Router.ts";

const signedIn = (
  workspaceIds: ReadonlyArray<string>,
  overrides: Partial<J1State> = {},
): J1State => ({
  session: "signed-in",
  workspaces: { status: "loaded", workspaceIds },
  hasPendingInvite: false,
  enteredWorkspaceId: null,
  ...overrides,
});

const signedOut: J1State = {
  session: "signed-out",
  workspaces: { status: "loading" },
  hasPendingInvite: false,
  enteredWorkspaceId: null,
};

describe("j1Destination", () => {
  it("waits on the splash while the session is checked or workspaces load", () => {
    expect(j1Destination({ ...signedOut, session: "checking" })).toEqual({ screen: "splash" });
    expect(j1Destination({ ...signedIn([]), workspaces: { status: "loading" } })).toEqual({
      screen: "splash",
    });
  });

  it("sends a signed-out person to sign in", () => {
    expect(j1Destination(signedOut)).toEqual({ screen: "sign-in" });
  });

  it("sends 0 workspaces to create, 1 straight in, 2 or more to the picker", () => {
    expect(j1Destination(signedIn([]))).toEqual({ screen: "create-workspace" });
    expect(j1Destination(signedIn(["w1"]))).toEqual({ screen: "workspace", workspaceId: "w1" });
    expect(j1Destination(signedIn(["w1", "w2"]))).toEqual({ screen: "workspace-picker" });
  });

  it("opens the workspace entered last while it is still in the list", () => {
    expect(j1Destination(signedIn(["w1", "w2"], { enteredWorkspaceId: "w2" }))).toEqual({
      screen: "workspace",
      workspaceId: "w2",
    });
    expect(j1Destination(signedIn(["w1", "w2"], { enteredWorkspaceId: "gone" }))).toEqual({
      screen: "workspace-picker",
    });
    expect(currentWorkspaceId(signedIn(["w1"], { enteredWorkspaceId: "gone" }))).toBe("w1");
  });

  it("shows the picker, with its retry, when workspaces could not be fetched", () => {
    expect(j1Destination({ ...signedIn([]), workspaces: { status: "failed" } })).toEqual({
      screen: "workspace-picker",
    });
  });

  it("puts a waiting invite first, before and after sign-in", () => {
    expect(j1Destination({ ...signedOut, hasPendingInvite: true })).toEqual({ screen: "invite" });
    expect(j1Destination(signedIn(["w1"], { hasPendingInvite: true }))).toEqual({
      screen: "invite",
    });
    expect(j1Destination(signedIn([], { hasPendingInvite: true }))).toEqual({ screen: "invite" });
  });
});

describe("guardRedirect", () => {
  it("leaves every screen alone while the session is checked", () => {
    for (const screen of ["splash", "invite", "sign-in"] as const) {
      expect(guardRedirect({ ...signedOut, session: "checking" }, screen)).toBeNull();
    }
  });

  it("keeps a signed-out person on sign-in, or on the invite while one waits", () => {
    expect(guardRedirect(signedOut, "sign-in")).toBeNull();
    expect(guardRedirect(signedOut, "workspace")).toEqual({ screen: "sign-in" });
    expect(guardRedirect(signedOut, "invite")).toEqual({ screen: "sign-in" });
    const withInvite = { ...signedOut, hasPendingInvite: true };
    expect(guardRedirect(withInvite, "invite")).toBeNull();
    expect(guardRedirect(withInvite, "sign-in")).toEqual({ screen: "invite" });
  });

  it("keeps the invite through sign-in, then moves on once it is dealt with", () => {
    const afterSignIn = signedIn(["w1", "w2"], { hasPendingInvite: true });
    expect(guardRedirect(afterSignIn, "invite")).toBeNull();
    expect(guardRedirect(afterSignIn, "workspace-picker")).toEqual({ screen: "invite" });
    const accepted = signedIn(["w1", "w2", "w3"], { enteredWorkspaceId: "w3" });
    expect(guardRedirect(accepted, "invite")).toEqual({ screen: "workspace", workspaceId: "w3" });
  });

  it("moves a person who just signed in off the sign-in screen", () => {
    expect(guardRedirect(signedIn(["w1"]), "sign-in")).toEqual({
      screen: "workspace",
      workspaceId: "w1",
    });
    expect(guardRedirect(signedIn([]), "splash")).toEqual({ screen: "create-workspace" });
    expect(
      guardRedirect({ ...signedIn([]), workspaces: { status: "loading" } }, "sign-in"),
    ).toEqual({
      screen: "splash",
    });
  });

  it("lets a signed-in person open the picker or create a workspace themselves", () => {
    expect(guardRedirect(signedIn(["w1"]), "workspace-picker")).toBeNull();
    expect(guardRedirect(signedIn(["w1"]), "create-workspace")).toBeNull();
  });

  it("takes a person out of a workspace they are no longer in", () => {
    expect(guardRedirect(signedIn(["w1", "w2"]), "workspace")).toEqual({
      screen: "workspace-picker",
    });
    expect(guardRedirect(signedIn([]), "workspace")).toEqual({ screen: "create-workspace" });
  });

  it("guards Search as a workspace screen: open in a workspace, closed once signed out", () => {
    const search = screenOfSegments(["search"]);
    expect(search).toBe("workspace");
    if (search === undefined) {
      throw new Error("Search must be guarded.");
    }
    expect(guardRedirect(signedIn(["w1"]), search)).toBeNull();
    expect(guardRedirect(signedOut, search)).toEqual({ screen: "sign-in" });
    expect(guardRedirect(signedIn(["w1", "w2"]), search)).toEqual({ screen: "workspace-picker" });
  });
});

describe("a link to the Saved list", () => {
  it("still opens at /later, from a cold start too, for someone who was in a workspace", () => {
    const saved = screenOfSegments(["later"]);
    expect(saved).toBe("workspace");
    if (saved === undefined) {
      throw new Error("The Saved list must be guarded.");
    }
    const starting = signedIn([], { session: "checking", enteredWorkspaceId: "w1" });
    expect(guardRedirect(starting, saved)).toBeNull();
    const loading = {
      ...starting,
      session: "signed-in",
      workspaces: { status: "loading" },
    } as const;
    expect(guardRedirect(loading, saved)).toBeNull();
    expect(guardRedirect(signedIn(["w1", "w2"], { enteredWorkspaceId: "w1" }), saved)).toBeNull();
    expect(guardRedirect(signedOut, saved)).toEqual({ screen: "sign-in" });
  });
});

describe("screenOfSegments", () => {
  it("names the screen of a route and leaves unknown ones unguarded", () => {
    expect(screenOfSegments([])).toBe("splash");
    expect(screenOfSegments(["invite", "[code]"])).toBe("invite");
    expect(screenOfSegments(["(tabs)", "home"])).toBe("workspace");
    expect(screenOfSegments(["(tabs)", "docs"])).toBe("workspace");
    expect(screenOfSegments(["doc", "[docId]"])).toBe("workspace");
    expect(screenOfSegments(["space", "[spaceId]"])).toBe("workspace");
    expect(screenOfSegments(["channel", "[channelId]"])).toBe("workspace");
    expect(screenOfSegments(["notification-settings"])).toBe("workspace");
    expect(screenOfSegments(["search"])).toBe("workspace");
    expect(screenOfSegments(["share"])).toBe("workspace");
    expect(screenOfSegments(["+not-found"])).toBeUndefined();
  });

  it("guards Threads, Browse channels, a channel's details, a doc, Invite people, Zeke Sync, Members, Workspace settings and Account & Workspace as the workspace", () => {
    const routes = [
      ["you"],
      ["(tabs)", "docs"],
      ["threads"],
      ["doc", "[docId]"],
      ["space", "[spaceId]"],
      ["channels"],
      ["channel", "[channelId]", "details"],
      ["invites"],
      ["slack-settings"],
      ["members"],
      ["workspace-settings"],
    ] as const;
    for (const segments of routes) {
      const screen = screenOfSegments(segments);
      expect({ segments, screen }).toEqual({ segments, screen: "workspace" });
      if (screen === undefined) {
        throw new Error("These screens must be guarded.");
      }
      expect(guardRedirect(signedIn(["w1"]), screen)).toBeNull();
      expect(guardRedirect(signedOut, screen)).toEqual({ screen: "sign-in" });
      expect(guardRedirect(signedIn(["w1", "w2"]), screen)).toEqual({
        screen: "workspace-picker",
      });
      expect(guardRedirect(signedIn([]), screen)).toEqual({ screen: "create-workspace" });
    }
    // Accepting an invite link stays its own screen, apart from Invite people.
    expect(screenOfSegments(["invite"])).toBe("invite");
  });
});

describe("pushNavigationAction", () => {
  const pending: PendingPush = { id: 3, workspaceId: "w2", path: "/channel/c1/thread/m1" };

  it("goes into the workspace first from the picker or from creating one", () => {
    expect(pushNavigationAction("workspace-picker", pending)).toEqual({ kind: "enter-workspace" });
    expect(pushNavigationAction("create-workspace", pending)).toEqual({ kind: "enter-workspace" });
    // The session entered the tap's workspace, so the guard keeps the person there.
    expect(
      guardRedirect(signedIn(["w1", "w2"], { enteredWorkspaceId: "w2" }), "workspace"),
    ).toBeNull();
    expect(screenPaths.workspace).toBe("/home");
  });

  it("opens the channel or thread once in the workspace, and waits anywhere else", () => {
    expect(pushNavigationAction("workspace", pending)).toEqual({
      kind: "open",
      id: 3,
      path: "/channel/c1/thread/m1",
    });
    for (const screen of ["splash", "sign-in", "invite", undefined] as const) {
      expect(pushNavigationAction(screen, pending)).toBeNull();
    }
    expect(pushNavigationAction("workspace", null)).toBeNull();
    expect(pushNavigationAction("workspace-picker", null)).toBeNull();
  });
});
