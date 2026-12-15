import { describe, expect, it } from "vitest";
import type { Location, Place } from "../src/renderer/lib/navigationHistory.ts";
import { pageFor } from "../src/renderer/lib/workspacePage.ts";

const at = (place: Place, channelId: string | null = null): Location => ({ place, channelId });
const plain = { searching: false, inThreads: false, canInvite: true };

describe("pageFor", () => {
  it("shows the search results over every place", () => {
    for (const place of [
      "home",
      "dms",
      "inbox",
      "docs",
      "studio",
      "members",
      "invite",
      "browse-channels",
    ] as const) {
      expect(pageFor(place, at(place), { ...plain, searching: true, inThreads: true })).toBe(
        "search",
      );
    }
  });

  it("shows Invite to someone who may invite, and Members to anyone else", () => {
    expect(pageFor("invite", at("invite"), plain)).toBe("invite");
    expect(pageFor("invite", at("invite"), { ...plain, canInvite: false })).toBe("members");
  });

  it("shows the pages that have no channel as themselves", () => {
    for (const place of ["members", "browse-channels", "inbox", "docs", "studio"] as const) {
      expect(pageFor(place, at(place), plain)).toBe(place);
      expect(pageFor(place, at(place), { ...plain, canInvite: false })).toBe(place);
    }
  });

  it("shows Home's Threads view, else the channel", () => {
    expect(pageFor("home", at("home", "c1"), { ...plain, inThreads: true })).toBe("threads");
    expect(pageFor("home", at("home", "c1"), plain)).toBe("channel");
    expect(pageFor("home", at("home"), plain)).toBe("channel");
  });

  it("shows a quiet line in DMs until a conversation is picked", () => {
    expect(pageFor("dms", at("dms"), plain)).toBe("pick-conversation");
    expect(pageFor("dms", at("dms", "d1"), plain)).toBe("channel");
  });
});
