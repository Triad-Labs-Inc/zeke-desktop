import { describe, expect, it } from "vitest";
import {
  readWorkspaceIconPictureUrl,
  workspaceIconMaxBytes,
  workspaceIconOf,
  workspaceIconPath,
  workspaceIconPictureUrl,
} from "../src/workspaceIcons.ts";

const ascii = (text: string) => Array.from(text, (character) => character.charCodeAt(0));
const u32 = (value: number) => [
  value >>> 24,
  (value >>> 16) & 255,
  (value >>> 8) & 255,
  value & 255,
];
const chunk = (type: string, data: ReadonlyArray<number>) => [
  ...u32(data.length),
  ...ascii(type),
  ...data,
  0,
  0,
  0,
  0,
];
const png = (width: number, height: number) =>
  new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...chunk("IHDR", [...u32(width), ...u32(height), 8, 6, 0, 0, 0]),
    ...chunk("IEND", []),
  ]);
const jpeg = (width: number, height: number) =>
  new Uint8Array([
    0xff,
    0xd8,
    0xff,
    0xc0,
    0x00,
    0x11,
    0x08,
    height >>> 8,
    height & 255,
    width >>> 8,
    width & 255,
    0x03,
    ...Array.from({ length: 9 }, () => 0),
  ]);
const webp = new Uint8Array([
  ...ascii("RIFF"),
  ...u32(30),
  ...ascii("WEBP"),
  ...ascii("VP8X"),
  10,
  0,
  0,
  0,
  0,
  0,
  0,
  0,
  63,
  0,
  0,
  63,
  0,
  0,
]);

describe("A workspace picture's bytes", () => {
  it("are a PNG, JPEG or WebP by their magic bytes alone", () => {
    expect(workspaceIconOf(png(64, 64))).toEqual({ kind: "png" });
    expect(workspaceIconOf(jpeg(320, 200))).toEqual({ kind: "jpeg" });
    expect(workspaceIconOf(webp)).toEqual({ kind: "webp" });
  });

  it("refuses SVG, GIF, HTML, executables, nothing and too much", () => {
    for (const other of [
      new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
      new TextEncoder().encode("<!doctype html><script></script>"),
      new Uint8Array([...ascii("GIF89a"), 1, 0, 1, 0, 0, 0, 0, 0x3b]),
      new Uint8Array([0x4d, 0x5a, 0x90, 0x00]),
    ]) {
      expect(workspaceIconOf(other)).toEqual({ problem: "not-an-image" });
    }
    expect(workspaceIconOf(new Uint8Array())).toEqual({ problem: "too-large" });
    const large = new Uint8Array(workspaceIconMaxBytes + 1);
    large.set(png(16, 16));
    expect(workspaceIconOf(large)).toEqual({ problem: "too-large" });
    expect(workspaceIconOf(png(4097, 16))).toEqual({ problem: "too-many-pixels" });
    // A PNG signature with no header says no size.
    expect(workspaceIconOf(png(0, 0).slice(0, 8))).toEqual({ problem: "not-an-image" });
  });
});

describe("A workspace picture's addresses", () => {
  const place = {
    accountId: "adaUserId00000000000000000000a",
    workspaceId: "00000000-0000-4000-8000-000000000001",
    version: 3,
  };

  it("has a server path, versioned when asked", () => {
    expect(workspaceIconPath(place.workspaceId)).toBe(`/api/workspaces/${place.workspaceId}/icon`);
    expect(workspaceIconPath(place.workspaceId, 7)).toBe(
      `/api/workspaces/${place.workspaceId}/icon?v=7`,
    );
    expect(workspaceIconPath("a/b")).toBe("/api/workspaces/a%2Fb/icon");
  });

  it("is ids only in the app's scheme, and reads back exactly", () => {
    const address = workspaceIconPictureUrl(place);
    expect(address).toBe(`zeke-file://workspace-icon/${place.accountId}/${place.workspaceId}/3`);
    expect(readWorkspaceIconPictureUrl(address)).toEqual(place);
    expect(readWorkspaceIconPictureUrl(`${address}?attempt=2`)).toEqual(place);
  });

  it("refuses anything else", () => {
    const address = workspaceIconPictureUrl(place);
    for (const other of [
      address.replace("zeke-file:", "https:"),
      address.replace("workspace-icon", "custom-emoji"),
      address.replace("zeke-file://", "zeke-file://user@"),
      address.replace("workspace-icon", "workspace-icon:8080"),
      `${address}/extra`,
      address.replace(/\/3$/, "/0"),
      address.replace(/\/3$/, "/03"),
      address.replace(/\/3$/, "/-1"),
      address.replace(/\/3$/, "/1.5"),
      address.replace(place.workspaceId, "not-a-uuid"),
      address.replace(place.accountId, "ada%2Fx"),
      "not a url",
    ]) {
      expect(readWorkspaceIconPictureUrl(other)).toBeUndefined();
    }
  });
});
