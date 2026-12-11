import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { docLiveCheckPath, docLiveSocketPath, docLiveSocketUrl } from "../src/Docs.ts";
import {
  decodeDocSyncFrame,
  type DocSyncFrame,
  docSyncCloseCodes,
  encodeDocSyncFrame,
} from "../src/docSyncProtocol.ts";

const bytes = (...values: ReadonlyArray<number>) => new Uint8Array(values);

const json = (kind: number, value: unknown) =>
  new Uint8Array([kind, ...new TextEncoder().encode(JSON.stringify(value))]);

const roundTrip = (frame: DocSyncFrame) => decodeDocSyncFrame(encodeDocSyncFrame(frame));

describe("doc sync frames", () => {
  it("round-trip every kind", () => {
    const frames: ReadonlyArray<DocSyncFrame> = [
      { kind: "SyncStep1", stateVector: bytes(0) },
      { kind: "SyncStep1", stateVector: bytes(1, 200, 3, 4) },
      { kind: "SyncStep2", update: bytes(0, 0) },
      { kind: "Update", clientSeq: 0, update: bytes(5, 6, 7) },
      { kind: "Update", clientSeq: 4_294_967_295, update: bytes(9) },
      { kind: "Hello", protocolVersion: 1, role: "edit", formatVersion: 1, maxDocBytes: 1_500_000 },
      { kind: "Hello", protocolVersion: 1, role: "view", formatVersion: 2, maxDocBytes: 10 },
      { kind: "Error", code: "read_only", message: "No." },
      { kind: "Error", code: "doc_too_large", message: "Too big.", clientSeq: 12 },
      { kind: "Error", code: "invalid_frame", message: "Huh." },
      { kind: "Ack", clientSeq: 1 },
      { kind: "Ack", clientSeq: 0 },
    ];
    for (const frame of frames) {
      expect(roundTrip(frame)).toEqual(frame);
    }
  });

  it("lay out the binary frames byte for byte", () => {
    expect(encodeDocSyncFrame({ kind: "SyncStep1", stateVector: bytes(7, 8) })).toEqual(
      bytes(0x01, 7, 8),
    );
    expect(encodeDocSyncFrame({ kind: "SyncStep2", update: bytes(0, 0) })).toEqual(
      bytes(0x02, 0, 0),
    );
    expect(encodeDocSyncFrame({ kind: "Update", clientSeq: 258, update: bytes(9) })).toEqual(
      bytes(0x03, 0, 0, 1, 2, 9),
    );
    expect(encodeDocSyncFrame({ kind: "Ack", clientSeq: 0x01020304 })).toEqual(
      bytes(0x06, 1, 2, 3, 4),
    );
  });

  it("copy payloads rather than viewing the received bytes", () => {
    const received = bytes(0x02, 1, 2, 3);
    const frame = decodeDocSyncFrame(received);
    received[1] = 99;
    expect(frame).toEqual({ kind: "SyncStep2", update: bytes(1, 2, 3) });
  });

  it("refuse a clientSeq out of range when encoding", () => {
    expect(() => encodeDocSyncFrame({ kind: "Ack", clientSeq: -1 })).toThrow(RangeError);
    expect(() =>
      encodeDocSyncFrame({ kind: "Update", clientSeq: 2 ** 32, update: bytes(1) }),
    ).toThrow(RangeError);
    expect(() => encodeDocSyncFrame({ kind: "Ack", clientSeq: 1.5 })).toThrow(RangeError);
  });

  it("read truncated, unknown and malformed frames as null", () => {
    const invalid: ReadonlyArray<Uint8Array> = [
      bytes(),
      bytes(0x00),
      bytes(0x07, 1),
      bytes(0xff, 1, 2),
      bytes(0x01),
      bytes(0x02),
      bytes(0x03, 0, 0, 0, 1),
      bytes(0x03, 0, 0),
      bytes(0x06, 0, 0, 1),
      bytes(0x06, 0, 0, 0, 1, 2),
      bytes(0x04),
      bytes(0x04, 0xff, 0xfe),
      json(0x04, []),
      json(0x04, null),
      json(0x04, { protocolVersion: 1, role: "owner", formatVersion: 1, maxDocBytes: 1 }),
      json(0x04, { protocolVersion: -1, role: "edit", formatVersion: 1, maxDocBytes: 1 }),
      json(0x04, { protocolVersion: 1, role: "edit", formatVersion: 1.5, maxDocBytes: 1 }),
      json(0x04, { protocolVersion: 1, role: "edit", formatVersion: 1 }),
      json(0x05, { code: "nope", message: "x" }),
      json(0x05, { code: "read_only" }),
      json(0x05, { code: "read_only", message: "x", clientSeq: -1 }),
      json(0x05, { code: "read_only", message: "x", clientSeq: "1" }),
      bytes(0x05, ...new TextEncoder().encode("{not json")),
    ];
    for (const frame of invalid) {
      expect(decodeDocSyncFrame(frame)).toBeNull();
    }
  });

  it("never throw on random bytes", () => {
    let seed = 42;
    const next = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed;
    };
    for (let round = 0; round < 5_000; round += 1) {
      const frame = new Uint8Array(next() % 40);
      for (let index = 0; index < frame.length; index += 1) {
        frame[index] = next() % 256;
      }
      if (frame.length > 0 && round % 3 === 0) {
        frame[0] = (next() % 6) + 1;
      }
      expect(() => decodeDocSyncFrame(frame)).not.toThrow();
    }
  });

  it("keep their close codes in the application range", () => {
    for (const code of Object.values(docSyncCloseCodes)) {
      expect(code).toBeGreaterThanOrEqual(4000);
      expect(code).toBeLessThanOrEqual(4999);
    }
  });

  it("are readable without Effect", () => {
    const source = readFileSync(new URL("../src/docSyncProtocol.ts", import.meta.url), "utf8");
    const imports = [...source.matchAll(/from "([^"]+)"/g)].map((match) => match[1]);
    expect(imports).toEqual(["./docRules.ts"]);
  });
});

describe("doc live paths", () => {
  it("sit under the doc's path", () => {
    expect(docLiveSocketPath("w 1", "d/2")).toBe("/api/workspaces/w%201/docs/d%2F2/live");
    expect(docLiveCheckPath("w", "d")).toBe("/api/workspaces/w/docs/d/live/check");
  });

  it("use ws: for http: and wss: for https:", () => {
    expect(docLiveSocketUrl("http://localhost:1337", "w", "d")).toBe(
      "ws://localhost:1337/api/workspaces/w/docs/d/live",
    );
    expect(docLiveSocketUrl("https://example.com", "w", "d")).toBe(
      "wss://example.com/api/workspaces/w/docs/d/live",
    );
  });
});
