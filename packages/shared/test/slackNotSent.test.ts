import { describe, expect, it } from "vitest";
import {
  slackNotSentCode,
  slackNotSentOfCode,
  slackNotSentReasons,
  slackNotSentSentence,
  slackRetryHelps,
} from "../src/slackNotSent.ts";

describe("why something did not reach Slack", () => {
  it("has a sentence for every reason, and the general one for a reason it does not know", () => {
    for (const reason of slackNotSentReasons) {
      expect(slackNotSentSentence(reason)).toMatch(/\.$/);
    }
    expect(slackNotSentSentence("account")).toBe("Connect your Slack again.");
    expect(slackNotSentSentence("not-in-channel")).toBe("You're not in this channel in Slack.");
    expect(slackNotSentSentence("too-long")).toBe("It's too long for Slack.");
    expect(slackNotSentSentence("unavailable")).toBe("Slack is busy, try again later.");
    expect(slackNotSentSentence("bot")).toBe(
      "Zeke Sync can't post here now. Connect your Slack, or ask an admin to add Zeke Sync.",
    );
    expect(slackNotSentSentence("from-a-newer-server")).toBe("Slack refused it.");
    expect(slackNotSentSentence(null)).toBe("Slack refused it.");
  });

  it("offers Try again only where it can help", () => {
    expect(slackRetryHelps("unavailable")).toBe(true);
    expect(slackRetryHelps("account")).toBe(true);
    expect(slackRetryHelps("not-in-channel")).toBe(true);
    expect(slackRetryHelps("no-thread")).toBe(true);
    expect(slackRetryHelps("too-long")).toBe(false);
    expect(slackRetryHelps("link-off")).toBe(false);
    expect(slackRetryHelps("files-only")).toBe(true);
    expect(slackRetryHelps("file-refused")).toBe(false);
    expect(slackRetryHelps("other-account")).toBe(false);
    expect(slackRetryHelps("restricted")).toBe(false);
    // Try again decides again who posts a message that never went.
    expect(slackRetryHelps("bot")).toBe(true);
    expect(slackRetryHelps("from-a-newer-server")).toBe(true);
  });

  it("keeps each reason as a number for the cache, and reads it back", () => {
    expect(slackNotSentCode(false, "account")).toBe(0);
    expect(slackNotSentCode(true, null)).toBe(1);
    expect(slackNotSentCode(true, "from-a-newer-server")).toBe(1);
    // The numbers are stored: the first reasons keep their places.
    expect(slackNotSentCode(true, "account")).toBe(2);
    expect(slackNotSentCode(true, "unavailable")).toBe(9);
    expect(slackNotSentCode(true, "file-refused")).toBe(14);
    // Appended last: an app that knows no `bot` keeps it as "not sent, no reason known".
    expect(slackNotSentCode(true, "bot")).toBe(15);
    for (const reason of slackNotSentReasons) {
      expect(slackNotSentOfCode(slackNotSentCode(true, reason))).toEqual({ reason });
    }
    expect(slackNotSentOfCode(1)).toEqual({ reason: null });
    expect(slackNotSentOfCode(0)).toBeUndefined();
    expect(slackNotSentOfCode(null)).toBeUndefined();
    expect(slackNotSentOfCode(999)).toEqual({ reason: null });
  });
});
