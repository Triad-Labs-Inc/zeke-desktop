import { describe, expect, it } from "vitest";
import {
  isSlackFileAddress,
  slackFileLinkOf,
  slackFileStateWords,
  slackFileTryLaterWords,
} from "../src/slackFiles.ts";

describe("Slack's file hosts", () => {
  it("takes only https on files.slack.com, with no port or credentials", () => {
    expect(isSlackFileAddress("https://files.slack.com/files-pri/T0000TEST1-F0000/a.png")).toBe(
      true,
    );
    for (const address of [
      "http://files.slack.com/files-pri/x",
      "https://files.slack.com:8443/files-pri/x",
      "https://user:pass@files.slack.com/files-pri/x",
      "https://files.slack.com.example.invalid/x",
      "https://example.invalid/files.slack.com/x",
      "https://evil-files.slack.com/x",
      "https://slack.com/x",
      "not an address",
    ]) {
      expect(isSlackFileAddress(address)).toBe(false);
    }
  });
});

describe("a file's Slack address for Open in Slack", () => {
  it("keeps https on slack.com or a subdomain, and nothing else", () => {
    expect(slackFileLinkOf("https://example-team.slack.com/files/U0000ADA01/F0000/a.png")).toBe(
      "https://example-team.slack.com/files/U0000ADA01/F0000/a.png",
    );
    expect(slackFileLinkOf("https://slack.com/x")).toBe("https://slack.com/x");
    for (const address of [
      "http://example-team.slack.com/files/x",
      "https://slack.com.example.invalid/x",
      "https://example.invalid/?slack.com",
      "javascript:alert(1)",
      "https://user@example-team.slack.com/x",
      `https://example-team.slack.com/${"a".repeat(2000)}`,
    ]) {
      expect(slackFileLinkOf(address)).toBeNull();
    }
  });
});

describe("the words of Slack files", () => {
  it("says where a card's file is", () => {
    expect(slackFileStateWords("copying")).toBe("Copying from Slack…");
    expect(slackFileStateWords("in-slack")).toBe("In Slack");
  });

  it("says why a file stays in Slack for the reasons the card words, else only where it is", () => {
    expect(slackFileStateWords("in-slack", "too-large")).toBe("in Slack, over 1 GB");
    expect(slackFileStateWords("in-slack", "blocked")).toBe("in Slack, programs aren't copied");
    for (const other of ["not-hosted", "unreadable", "unlinked", "later", "toString", ""]) {
      expect(slackFileStateWords("in-slack", other)).toBe("In Slack");
    }
    expect(slackFileStateWords("copying", "too-large")).toBe("Copying from Slack…");
  });
});

describe("Slack asking to wait", () => {
  it("says the wait the server answered, in whole minutes or hours", () => {
    const wait = "Slack asked Zeke to wait.";
    expect(slackFileTryLaterWords(5)).toBe(`${wait} Try again in a minute.`);
    expect(slackFileTryLaterWords(60)).toBe(`${wait} Try again in a minute.`);
    expect(slackFileTryLaterWords(61)).toBe(`${wait} Try again in 2 minutes.`);
    expect(slackFileTryLaterWords(180)).toBe(`${wait} Try again in 3 minutes.`);
    expect(slackFileTryLaterWords(3600)).toBe(`${wait} Try again in an hour.`);
    expect(slackFileTryLaterWords(3601)).toBe(`${wait} Try again in 2 hours.`);
    expect(slackFileTryLaterWords(undefined)).toBe(`${wait} Try again later.`);
  });
});
