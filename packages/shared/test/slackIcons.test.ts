import { describe, expect, it } from "vitest";
import {
  isMemberPictureAddress,
  memberPictureAddressMaxLength,
  slackIconPath,
  slackIconTokenOf,
} from "../src/slackIcons.ts";

describe("Slack icons", () => {
  it("reads a token back from its path, and nothing else", () => {
    const token = "AAAAAAAAAAAAAAAAAAAA_-";
    expect(slackIconTokenOf(slackIconPath(token))).toBe(token);
    for (const pathname of [
      "/api/slack/icons/",
      "/api/slack/icons/AAAAAAAAAAAAAAAAAAAAA",
      "/api/slack/icons/AAAAAAAAAAAAAAAAAAAAAAA",
      `/api/slack/icons/${token}/`,
      `/api/slack/icons/${token}/more`,
      "/api/slack/icons/AAAAAAAAAAAAAAAAAAAA%0d",
      "/api/slack/icons/AAAAAAAAAAAAAAAAAAAA+/",
      "/api/slack/icons/AAAAAAAAAAAAAAAAAAAA==",
      `/api/slack/iconsx/${token}`,
      `/api/slack/${token}`,
    ]) {
      expect(slackIconTokenOf(pathname)).toBeUndefined();
    }
  });

  it("serves a picture only from Google's picture hosts, over https", () => {
    for (const address of [
      "https://lh3.googleusercontent.com/a/abc=s96-c",
      "https://lh6.googleusercontent.com/-abc/photo.jpg",
    ]) {
      expect(isMemberPictureAddress(address)).toBe(true);
    }
    for (const address of [
      "http://lh3.googleusercontent.com/a/abc=s96-c",
      "https://lh3.googleusercontent.com:8443/a/abc",
      "https://user:pass@lh3.googleusercontent.com/a/abc",
      "https://lh3.googleusercontent.com.example.com/a/abc",
      "https://evil.lh3.googleusercontent.com/a/abc",
      "https://googleusercontent.com/a/abc",
      "https://127.0.0.1/a/abc",
      "https://[::1]/a/abc",
      "https://169.254.169.254/latest/meta-data",
      "https://localhost/a",
      "data:image/png;base64,AAAA",
      "file:///etc/passwd",
      "not an address",
      "",
      `https://lh3.googleusercontent.com/${"a".repeat(memberPictureAddressMaxLength)}`,
    ]) {
      expect(isMemberPictureAddress(address)).toBe(false);
    }
  });
});
