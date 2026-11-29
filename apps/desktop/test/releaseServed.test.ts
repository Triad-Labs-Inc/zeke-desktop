import { macUpdateFeedUrl } from "@zeke/shared/desktopDownloads";
import { describe, expect, it } from "vitest";
import {
  checkServedAsListed,
  checkServedDownload,
  checkServedResponse,
  lastResponseOf,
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

describe("lastResponseOf", () => {
  it("reads the last response's status and headers, names in lower case, every value kept", () => {
    const dumped =
      "HTTP/1.1 100 Continue\r\n\r\n" +
      "HTTP/1.1 200 OK\r\nContent-Length: 12\r\nVary: a\r\nvary: b\r\n\r\n";
    const { status, headers } = lastResponseOf(dumped);
    expect(status).toBe(200);
    expect(headers.get("content-length")).toEqual(["12"]);
    expect(headers.get("vary")).toEqual(["a", "b"]);
    expect(headers.has("http/1.1 100 continue")).toBe(false);
  });

  it("reads no status from a block without a status line", () => {
    expect(lastResponseOf("content-length: 12\r\n\r\n").status).toBeUndefined();
    expect(lastResponseOf("").status).toBeUndefined();
  });
});

/** A response as `curl --dump-header` writes it, status line first. */
const responseOf = (statusLine: string, ...lines: ReadonlyArray<string>) =>
  lastResponseOf([statusLine, ...lines, "", ""].join("\r\n"));

/** A response as `curl --dump-header` writes it for one HTTP/2 200. */
const headersOf = (...lines: ReadonlyArray<string>) => responseOf("HTTP/2 200", ...lines);

describe("checkServedResponse", () => {
  const feedUrl = `${macUpdateFeedUrl}/latest-mac.yml`;
  const archiveUrl = `${macUpdateFeedUrl}/${arm64Zip.url}`;

  it("accepts the feed and an archive served unencoded with their exact length", () => {
    for (const url of [feedUrl, archiveUrl]) {
      expect(() => checkServedResponse(url, headersOf("content-length: 100"), 100)).not.toThrow();
      expect(() =>
        checkServedResponse(
          url,
          headersOf("content-length: 100", "content-encoding: identity"),
          100,
        ),
      ).not.toThrow();
    }
  });

  // Every installed app cancels such an answer (rule 2) and would never update.
  it("refuses a compressed answer, a missing or wrong length, and a chunked one", () => {
    for (const url of [feedUrl, archiveUrl]) {
      expect(
        refusal(() =>
          checkServedResponse(url, headersOf("content-length: 80", "content-encoding: gzip"), 100),
        ),
      ).toContain("content-encoding gzip");
      expect(
        refusal(() => checkServedResponse(url, headersOf("transfer-encoding: chunked"), 100)),
      ).toContain("content-length missing");
      expect(
        refusal(() => checkServedResponse(url, headersOf("content-length: 99"), 100)),
      ).toContain("content-length 99, not its size, 100");
      expect(
        refusal(() =>
          checkServedResponse(url, headersOf("content-length: 100", "content-length: 100"), 100),
        ),
      ).toContain("every installed app cancels");
    }
  });

  // Installed apps follow no redirect, so a 302 carrying the file's bytes
  // and length still never reaches them; for a marker, only a 200 says it exists.
  it("refuses any final status but 200, for every file", () => {
    for (const name of [
      "latest-mac.yml",
      arm64Zip.url,
      "Zeke-1.2.0-arm64.dmg",
      "Zeke-1.2.0-withdrawn",
    ]) {
      const url = `${macUpdateFeedUrl}/${name}`;
      expect(
        refusal(() =>
          checkServedResponse(
            url,
            responseOf(
              "HTTP/1.1 302 Found",
              "location: https://example.com/",
              "content-length: 100",
            ),
            100,
          ),
        ),
      ).toContain(`${url} answered 302, not 200`);
      expect(
        refusal(() => checkServedResponse(url, lastResponseOf("content-length: 100\r\n\r\n"), 100)),
      ).toContain("with no status line");
    }
  });

  it("accepts a 200 after a 100 Continue", () => {
    const response = lastResponseOf(
      "HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\n",
    );
    expect(() => checkServedResponse(archiveUrl, response, 100)).not.toThrow();
  });

  it("leaves the other files' framing alone", () => {
    for (const name of ["Zeke-1.2.0-arm64.dmg", "Zeke-1.2.0-mac.yml", "other.txt"]) {
      expect(() =>
        checkServedResponse(
          `${macUpdateFeedUrl}/${name}`,
          headersOf("content-encoding: gzip"),
          100,
        ),
      ).not.toThrow();
    }
  });
});

describe("servedDownloadsOf and checkServedDownload", () => {
  const [download] = servedDownloadsOf(feedOf("1.2.0"), "work");
  const served = { sha512: arm64Zip.sha512, size: arm64Zip.size };

  it("fetches each archive of the feed into the folder, its headers beside it", () => {
    expect(
      servedDownloadsOf(feedOf("1.2.0"), "work").map(({ url, body, headers }) => [
        url,
        body,
        headers,
      ]),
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

  it("accepts an archive served as listed, unencoded, with its exact length", () => {
    if (download === undefined) throw new Error("Expected a download.");
    expect(() =>
      checkServedDownload(download, served, headersOf(`content-length: ${arm64Zip.size}`)),
    ).not.toThrow();
  });

  // A go-back must not put back a feed whose archives every app would cancel.
  it("refuses an archive served with other bytes, or without its exact length", () => {
    if (download === undefined) throw new Error("Expected a download.");
    expect(
      refusal(() =>
        checkServedDownload(
          download,
          { ...served, sha512: "b3RoZXI=" },
          headersOf(`content-length: ${arm64Zip.size}`),
        ),
      ),
    ).toContain("does not serve the file the feed names");
    expect(
      refusal(() => checkServedDownload(download, served, headersOf("transfer-encoding: chunked"))),
    ).toContain("content-length missing");
    expect(
      refusal(() =>
        checkServedDownload(
          download,
          served,
          headersOf(`content-length: ${arm64Zip.size}`, "content-encoding: br"),
        ),
      ),
    ).toContain("content-encoding br");
  });

  // A go-back must not put back a feed whose archives installed apps cannot download.
  it("refuses an archive answered with a redirect, even with its bytes and length", () => {
    if (download === undefined) throw new Error("Expected a download.");
    expect(
      refusal(() =>
        checkServedDownload(
          download,
          served,
          responseOf("HTTP/2 302", `content-length: ${arm64Zip.size}`, "location: /elsewhere"),
        ),
      ),
    ).toContain("answered 302, not 200");
  });
});
