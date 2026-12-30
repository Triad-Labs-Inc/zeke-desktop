import { docLinkOf } from "@zeke/shared/docPermalinks";
import { describe, expect, it } from "vitest";
import { openMessageLink } from "../src/lib/messageLinkOpen.ts";
import { uuidOf } from "./chatSamples.ts";

const origin = "https://work.example.com";
const target = { workspaceId: uuidOf(1), docId: uuidOf(2) };

const press = (url: string, isMember: boolean) => {
  const done: Array<unknown> = [];
  openMessageLink(url, origin, {
    openDoc: (doc) => {
      done.push(doc);
      return isMember;
    },
    notOpened: () => done.push("not opened"),
    openLink: (link) => done.push(link),
  });
  return done;
};

describe("a link pressed in a message", () => {
  const link = docLinkOf(origin, target) ?? "";

  it("opens a doc of this server in the app, and never in a browser", () => {
    expect(press(link, true)).toEqual([target]);
    expect(press(link, false)).toEqual([target, "not opened"]);
  });

  it("leaves every other link, look-alikes among them, to the browser", () => {
    for (const url of [
      link.replace(origin, "https://work.example.com.evil.test"),
      link.replace("https://", "https://ada@"),
      link.replace("https:", "http:"),
      `${link}/more`,
      `${link}?next=1`,
      "https://example.com/plan",
    ]) {
      expect(press(url, true)).toEqual([url]);
    }
  });
});
