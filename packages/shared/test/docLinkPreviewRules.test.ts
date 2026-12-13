import { describe, expect, it } from "vitest";
import {
  docLinkPreviewPictureUrl,
  readDocLinkPreviewPictureUrl,
} from "../src/docLinkPreviewRules.ts";

const place = {
  accountId: "account_1",
  workspaceId: "00000000-0000-4000-8000-000000000001",
  docId: "20000000-0000-4000-8000-000000000001",
  pageId: "30000000-0000-4000-8000-000000000001",
  picture: "image",
} as const;

describe("doc link preview picture addresses", () => {
  it("are ids only, and read back exactly, a Try again query ignored", () => {
    const address = docLinkPreviewPictureUrl(place);
    expect(address).toBe(
      "zeke-file://doc-link-preview/account_1/00000000-0000-4000-8000-000000000001/20000000-0000-4000-8000-000000000001/30000000-0000-4000-8000-000000000001/image",
    );
    expect(readDocLinkPreviewPictureUrl(address)).toEqual(place);
    expect(readDocLinkPreviewPictureUrl(`${address}?attempt=3`)).toEqual(place);
    expect(
      readDocLinkPreviewPictureUrl(docLinkPreviewPictureUrl({ ...place, picture: "icon" })),
    ).toEqual({ ...place, picture: "icon" });
  });

  it("refuse anything else", () => {
    const address = docLinkPreviewPictureUrl(place);
    for (const other of [
      "not an address",
      address.replace("zeke-file:", "https:"),
      address.replace("doc-link-preview", "link-preview"),
      address.replace("/image", "/poster"),
      address.replace("/image", ""),
      `${address}/extra`,
      address.replace(place.pageId, "page"),
      address.replace("account_1", "account%201"),
      `${address}?attempt=0`,
      `${address}?attempt=2&x=1`,
      `${address}?other=1`,
      `${address}?`,
      `${address}#attempt=2`,
      `${address}?attempt=2#x`,
    ]) {
      expect(readDocLinkPreviewPictureUrl(other)).toBeUndefined();
    }
  });
});
