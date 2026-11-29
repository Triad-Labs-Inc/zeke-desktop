import { macUpdateFeedUrl } from "@zeke/shared/desktopDownloads";
import { describe, expect, it } from "vitest";
import {
  checkAnswered200,
  checkMarkerServed,
  checkServedAsListed,
  checkServedResponse,
  responseHeadOf,
  servedDownloadsOf,
} from "../scripts/release-served.ts";
import { arm64Zip, feedOf, refusal } from "./releaseFixtures.ts";

describe("checkServedAsListed", () => {
  const url = `${macUpdateFeedUrl}/${arm64Zip.url}`;

  it("accepts a file served with the SHA-512 and size the feed states", () => {
    expect(() =>
      checkServedAsListed(arm64Zip, { sha512: arm64Zip.sha512, size: arm64Zip.size }, url),
    ).not.toThrow();
  });

  // A copy of the feed whose archives are not served as it states must not
  // be put back: installed apps would reject or fail to download them.
  it("refuses a file served with another SHA-512 or size", () => {
    for (const served of [
      { sha512: "b3RoZXI=", size: arm64Zip.size },
      { sha512: arm64Zip.sha512, size: arm64Zip.size + 1 },
    ]) {
      expect(refusal(() => checkServedAsListed(arm64Zip, served, url))).toContain(
        `${url} does not serve the file the feed names`,
      );
    }
  });
});

const feedUrl = `${macUpdateFeedUrl}/latest-mac.yml`;
const archiveUrl = `${macUpdateFeedUrl}/${arm64Zip.url}`;
const feed = feedOf("1.2.0");

/** A `GET`'s answer to `url`, as `curl --dump-header` writes it, status line first. */
const answerOf = (url: string, statusLine: string, ...lines: ReadonlyArray<string>) =>
  responseHeadOf(url, "GET", [statusLine, ...lines, "", ""].join("\r\n"));

describe("responseHeadOf", () => {
  it("reads the last response's status and headers, names in lower case, every value kept", () => {
    const dumped =
      "HTTP/1.1 100 Continue\r\n\r\n" +
      "HTTP/1.1 200 OK\r\nContent-Length: 12\r\nVary: a\r\nvary: b\r\n\r\n";
    expect(responseHeadOf(archiveUrl, "GET", dumped)).toEqual({
      url: archiveUrl,
      method: "GET",
      statusCode: 200,
      headers: { "content-length": ["12"], vary: ["a", "b"] },
    });
  });

  // curl writes a chunked answer's trailers as a block after its headers.
  it("reads the last block with a status line and ignores the trailers after it", () => {
    const dumped =
      "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nTrailer: Digest\r\n\r\n" +
      "Digest: sha-256=abc\r\n\r\n";
    expect(responseHeadOf(archiveUrl, "GET", dumped)).toEqual({
      url: archiveUrl,
      method: "GET",
      statusCode: 200,
      headers: { "transfer-encoding": ["chunked"], trailer: ["Digest"] },
    });
    expect(() =>
      checkAnswered200(
        responseHeadOf(feedUrl, "GET", "HTTP/2 200\r\ncontent-length: 12\r\n\r\nx-t: 1\r\n\r\n"),
      ),
    ).not.toThrow();
  });

  it("reads headers named like an object's properties as ordinary headers", () => {
    const head = answerOf(
      archiveUrl,
      "HTTP/2 200",
      `content-length: ${arm64Zip.size}`,
      "Constructor: x",
      "__proto__: y",
      "toString: z",
    );
    expect(Object.entries(head.headers)).toEqual([
      ["content-length", [String(arm64Zip.size)]],
      ["constructor", ["x"]],
      ["__proto__", ["y"]],
      ["tostring", ["z"]],
    ]);
    expect(() => checkServedResponse(head, feed)).not.toThrow();
    expect(
      refusal(() =>
        checkServedResponse(
          answerOf(archiveUrl, "HTTP/2 200", "Constructor: x", "content-encoding: gzip"),
          feed,
        ),
      ),
    ).toContain("arrives in a form every installed app cancels");
  });

  it("refuses a dump without a status line", () => {
    for (const dumped of ["content-length: 12\r\n\r\n", "", "x: 1\r\n\r\ny: 2\r\n\r\n"]) {
      expect(refusal(() => responseHeadOf(archiveUrl, "GET", dumped))).toContain(
        "answered with no status line",
      );
    }
  });
});

describe("checkServedResponse", () => {
  it("accepts the feed and an archive served unencoded with a length they may hold", () => {
    for (const url of [feedUrl, archiveUrl]) {
      for (const head of [
        answerOf(url, "HTTP/2 200", `content-length: ${arm64Zip.size}`),
        answerOf(
          url,
          "HTTP/2 200",
          `content-length: ${arm64Zip.size}`,
          "content-encoding: identity",
        ),
      ]) {
        expect(() => checkServedResponse(head, feed)).not.toThrow();
      }
    }
  });

  it("accepts a 200 after a 100 Continue", () => {
    const head = responseHeadOf(
      archiveUrl,
      "GET",
      `HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\ncontent-length: ${arm64Zip.size}\r\n\r\n`,
    );
    expect(() => checkServedResponse(head, feed)).not.toThrow();
  });

  // Every installed app cancels such an answer (rule 2) and would never update.
  it("refuses a compressed answer, a missing or doubled length, and one longer than announced", () => {
    for (const url of [feedUrl, archiveUrl]) {
      for (const lines of [
        ["content-length: 80", "content-encoding: gzip"],
        ["transfer-encoding: chunked"],
        ["content-length: 100", "content-length: 100"],
      ]) {
        expect(
          refusal(() => checkServedResponse(answerOf(url, "HTTP/2 200", ...lines), feed)),
        ).toContain("arrives in a form every installed app cancels");
      }
    }
    expect(
      refusal(() =>
        checkServedResponse(
          answerOf(archiveUrl, "HTTP/2 200", `content-length: ${arm64Zip.size + 1}`),
          feed,
        ),
      ),
    ).toContain("arrives in a form every installed app cancels");
  });

  // An installed app downloads only an archive the feed announces.
  it("refuses an archive the announcing feed does not name", () => {
    const head = answerOf(
      `${macUpdateFeedUrl}/Zeke-1.3.0-arm64-mac.zip`,
      "HTTP/2 200",
      "content-length: 100",
    );
    expect(refusal(() => checkServedResponse(head, feed))).toContain(
      "arrives in a form every installed app cancels",
    );
  });

  // Installed apps follow no redirect, so a 302 carrying the file's bytes
  // and length still never reaches them.
  it("refuses any final status but 200, for every file", () => {
    for (const name of [
      "latest-mac.yml",
      arm64Zip.url,
      "Zeke-1.2.0-arm64.dmg",
      "Zeke-1.1.0-mac.yml",
    ]) {
      const url = `${macUpdateFeedUrl}/${name}`;
      const head = answerOf(
        url,
        "HTTP/1.1 302 Found",
        "location: https://example.com/",
        "content-length: 100",
      );
      expect(refusal(() => checkServedResponse(head, feed))).toContain(
        `${url} answered 302, not 200`,
      );
    }
  });

  // Installed apps never fetch them: the scripts need only the 200.
  it("leaves the other files' framing alone", () => {
    for (const name of ["Zeke-1.2.0-arm64.dmg", "Zeke-1.2.0-mac.yml"]) {
      const head = answerOf(`${macUpdateFeedUrl}/${name}`, "HTTP/2 200", "content-encoding: gzip");
      expect(() => checkServedResponse(head, feed)).not.toThrow();
    }
  });
});

describe("checkAnswered200", () => {
  // go-back reads the current feed only to learn its version: a feed whose
  // framing a release's read-back refused must still be withdrawable.
  it("accepts a feed answered 200 without a length, which checkServedResponse refuses", () => {
    const head = answerOf(feedUrl, "HTTP/2 200", "transfer-encoding: chunked");
    expect(() => checkAnswered200(head)).not.toThrow();
    expect(refusal(() => checkServedResponse(head, feed))).toContain("every installed app cancels");
  });

  it("refuses any other final status", () => {
    expect(
      refusal(() => checkAnswered200(answerOf(feedUrl, "HTTP/2 302", "location: /"))),
    ).toContain("answered 302, not 200");
  });
});

describe("checkMarkerServed", () => {
  const markerUrl = `${macUpdateFeedUrl}/Zeke-1.2.0-withdrawn`;
  const headOf = (statusLine: string) =>
    responseHeadOf(markerUrl, "HEAD", `${statusLine}\r\ncontent-length: 60\r\n\r\n`);

  it("accepts the 200 that tells installed apps the marker exists", () => {
    expect(() => checkMarkerServed(headOf("HTTP/2 200"))).not.toThrow();
  });

  // Only a 200 says "withdrawn" (rule 6); a 404 says the marker is absent.
  it("refuses any other answer", () => {
    for (const statusLine of ["HTTP/2 404", "HTTP/2 302", "HTTP/2 503"]) {
      expect(refusal(() => checkMarkerServed(headOf(statusLine)))).toContain(
        "does not tell installed apps that the version is withdrawn",
      );
    }
  });
});

describe("servedDownloadsOf", () => {
  it("fetches each archive of the feed into the folder, its headers beside it", () => {
    expect(
      servedDownloadsOf(feed, "work").map(({ url, body, headers }) => [url, body, headers]),
    ).toEqual([
      [
        `${macUpdateFeedUrl}/Zeke-1.2.0-arm64-mac.zip`,
        "work/Zeke-1.2.0-arm64-mac.zip",
        "work/Zeke-1.2.0-arm64-mac.zip.headers",
      ],
      [
        `${macUpdateFeedUrl}/Zeke-1.2.0-x64-mac.zip`,
        "work/Zeke-1.2.0-x64-mac.zip",
        "work/Zeke-1.2.0-x64-mac.zip.headers",
      ],
    ]);
  });
});
