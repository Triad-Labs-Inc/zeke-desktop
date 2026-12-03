import { assert, describe, it } from "@effect/vitest";
import { Schema } from "effect";
import {
  detectFileKind,
  detectMediaKind,
  fileKindSniffLength,
  isMediaKind,
  mediaFamilyOf,
} from "../src/messageFileRules.ts";
import { MessageFile } from "../src/MessageFiles.ts";

const bytes = (...values: Array<number | string>) =>
  new Uint8Array(
    values.flatMap((value) =>
      typeof value === "number" ? [value] : Array.from(value, (c) => c.charCodeAt(0)),
    ),
  );

/** An `ftyp` box of `size` bytes with this major brand, its version and two compatible brands. */
const ftyp = (brand: string, size = 24) =>
  bytes(0, 0, 0, size, "ftyp", brand, 0, 0, 2, 0, "isom", "mp41");

/** An EBML header with this DocType, as mkvmerge and ffmpeg write it. */
const ebml = (docType: string) =>
  bytes(
    0x1a,
    0x45,
    0xdf,
    0xa3,
    0x9f, // EBML, size 31
    0x42,
    0x86,
    0x81,
    0x01, // EBMLVersion 1
    0x42,
    0xf7,
    0x81,
    0x01, // EBMLReadVersion 1
    0x42,
    0xf2,
    0x81,
    0x04, // EBMLMaxIDLength 4
    0x42,
    0xf3,
    0x81,
    0x08, // EBMLMaxSizeLength 8
    0x42,
    0x82,
    0x80 | docType.length,
    docType,
    0x42,
    0x87,
    0x81,
    0x04,
    0x42,
    0x85,
    0x81,
    0x02,
  );

/** An Ogg page with one segment whose packet starts with `packet`. */
const ogg = (packet: string) =>
  bytes("OggS", 0, 2, ...Array.from({ length: 20 }, () => 0), 1, 19, packet, 1, 2, 0, 0);

describe("detectMediaKind", () => {
  it("reads videos from their ftyp brand or EBML DocType", () => {
    assert.strictEqual(detectMediaKind(ftyp("isom")), "mp4");
    assert.strictEqual(detectMediaKind(ftyp("mp42")), "mp4");
    assert.strictEqual(detectMediaKind(ftyp("M4V ")), "mp4");
    assert.strictEqual(detectMediaKind(ftyp("qt  ", 20)), "mov");
    assert.strictEqual(detectMediaKind(ebml("webm")), "webm");
  });

  it("reads sounds", () => {
    assert.strictEqual(detectMediaKind(ftyp("M4A ", 32)), "m4a");
    assert.strictEqual(detectMediaKind(bytes("ID3", 4, 0, 0, 0, 0, 0x21)), "mp3");
    // An MPEG-1 layer III frame at 128 kbit/s and 44.1 kHz, as LAME writes it.
    assert.strictEqual(detectMediaKind(bytes(0xff, 0xfb, 0x90, 0x64)), "mp3");
    // MPEG-2 layer III.
    assert.strictEqual(detectMediaKind(bytes(0xff, 0xf3, 0x84, 0xc4)), "mp3");
    assert.strictEqual(detectMediaKind(bytes("RIFF", 0x24, 8, 0, 0, "WAVE", "fmt ")), "wav");
    assert.strictEqual(detectMediaKind(ogg("OpusHead")), "ogg");
    assert.strictEqual(detectMediaKind(ogg("\x01vorbis")), "ogg");
    assert.strictEqual(detectMediaKind(bytes("fLaC", 0, 0, 0, 0x22)), "flac");
  });

  it("reads a PDF", () => {
    assert.strictEqual(detectMediaKind(bytes("%PDF-1.7\n%", 0xe2, 0xe3)), "pdf");
    assert.strictEqual(detectMediaKind(bytes("%PDF-2.0\n")), "pdf");
  });

  it("refuses the near misses", () => {
    // Pictures in ISO boxes, other brands, and an ftyp box of no sane size.
    assert.isNull(detectMediaKind(ftyp("heic")));
    assert.isNull(detectMediaKind(ftyp("avif")));
    assert.isNull(detectMediaKind(ftyp("3gp4")));
    assert.isNull(detectMediaKind(ftyp("M4P ")));
    assert.isNull(detectMediaKind(ftyp("isom", 8)));
    assert.isNull(detectMediaKind(bytes(0x7f, 0, 0, 0, "ftyp", "isom")));
    assert.isNull(detectMediaKind(bytes(0, 0, 0, 24, "moov", "isom")));
    // Matroska, and an EBML header with no DocType in reach.
    assert.isNull(detectMediaKind(ebml("matroska")));
    assert.isNull(detectMediaKind(bytes(0x1a, 0x45, 0xdf, 0xa3, 0x80)));
    // AAC in ADTS (layer 0), a reserved MPEG version, a bad bit rate, a JPEG.
    assert.isNull(detectMediaKind(bytes(0xff, 0xf1, 0x50, 0x80)));
    assert.isNull(detectMediaKind(bytes(0xff, 0xeb, 0x90, 0x64)));
    assert.isNull(detectMediaKind(bytes(0xff, 0xfb, 0xf0, 0x64)));
    assert.isNull(detectMediaKind(bytes(0xff, 0xfb, 0x9c, 0x64)));
    assert.isNull(detectMediaKind(bytes("ID3", 0xff, 0, 0)));
    assert.isNull(detectMediaKind(bytes("ID3", 4, 0xff, 0)));
    // RIFF that is not WAVE (AVI, WebP), Ogg with Theora, "%PDF" alone.
    assert.isNull(detectMediaKind(bytes("RIFF", 0, 0, 0, 0, "AVI LIST")));
    assert.isNull(detectMediaKind(bytes("RIFF", 0, 0, 0, 0, "WEBPVP8 ")));
    assert.isNull(detectMediaKind(ogg("\x80theora")));
    assert.isNull(detectMediaKind(bytes("%PDF")));
    assert.isNull(detectMediaKind(bytes("%PDF-x")));
    assert.isNull(detectMediaKind(bytes("fLa")));
    // Text that says it is a video by its name only.
    assert.isNull(detectMediaKind(bytes("<!DOCTYPE html><title>movie.mp4")));
    assert.isNull(detectMediaKind(new Uint8Array()));
  });

  it("never calls an image media, nor media an image", () => {
    const png = bytes(0x89, "PNG", 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0);
    assert.strictEqual(detectFileKind(png), "png");
    assert.isNull(detectMediaKind(png));
    assert.isNull(detectMediaKind(bytes(0xff, 0xd8, 0xff, 0xe0)));
    for (const media of [ftyp("isom"), ebml("webm"), bytes("RIFF", 0, 0, 0, 0, "WAVE")]) {
      assert.isNull(detectFileKind(media));
    }
  });

  it("needs no more than its sniff length", () => {
    const long = new Uint8Array(4096);
    long.set(ebml("webm"));
    assert.strictEqual(detectMediaKind(long.subarray(0, fileKindSniffLength)), "webm");
  });

  it("names each family, and reads a kind loosely", () => {
    assert.strictEqual(mediaFamilyOf("mov"), "video");
    assert.strictEqual(mediaFamilyOf("flac"), "audio");
    assert.strictEqual(mediaFamilyOf("pdf"), "pdf");
    assert.isNull(mediaFamilyOf(null));
    assert.isTrue(isMediaKind("webm"));
    assert.isFalse(isMediaKind("mkv"));
    assert.isFalse(isMediaKind(1));
  });
});

/**
 * `MessageFile` as the desktop 0.1.13 decodes it: no `media`, and `kind`
 * one of the four image kinds or null.
 */
const OldMessageFile = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  size: Schema.Int,
  kind: Schema.NullOr(Schema.Literals(["png", "jpeg", "gif", "webp"])),
  width: Schema.NullOr(Schema.Int),
  height: Schema.NullOr(Schema.Int),
  hasPreview: Schema.Boolean,
});

describe("MessageFile's media on the wire", () => {
  const video = {
    id: "8e9b1e6a-3c55-4f0a-9d2b-2f6c1b7a9e10",
    name: "clip.mp4",
    size: 1234,
    kind: null,
    width: 1920,
    height: 1080,
    hasPreview: true,
    media: { kind: "mp4", durationMillis: 4200 },
  } as const;

  it("is ignored by an app from before media, which sees a file to download", () => {
    const encoded = Schema.encodeSync(MessageFile)(video);
    const old = Schema.decodeUnknownSync(OldMessageFile)(JSON.parse(JSON.stringify(encoded)));
    assert.isNull(old.kind);
    assert.notProperty(old, "media");
  });

  it("is read loosely, so a kind added later never breaks a page", () => {
    const later = Schema.decodeUnknownSync(MessageFile)({
      ...video,
      media: { kind: "mkv", somethingNew: true },
    });
    assert.strictEqual(later.media?.kind, "mkv");
    assert.isFalse(isMediaKind(later.media?.kind));
  });

  it("may be missing, as from a server from before media", () => {
    const { media: _, ...before } = video;
    assert.isUndefined(Schema.decodeUnknownSync(MessageFile)(before).media);
  });
});
