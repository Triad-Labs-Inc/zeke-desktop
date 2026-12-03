/**
 * Small images made in code for the custom emoji tests: only the bytes the
 * server reads (a kind's signature, its header's size, and the chunks or
 * frames that say whether it moves). No image is stored in the repository.
 */

const ascii = (text: string) => Array.from(text, (character) => character.charCodeAt(0));

const u32 = (value: number) => [
  (value >>> 24) & 0xff,
  (value >>> 16) & 0xff,
  (value >>> 8) & 0xff,
  value & 0xff,
];

const u16le = (value: number) => [value & 0xff, (value >>> 8) & 0xff];

/** A PNG chunk: its length, its type, its data and a CRC the server never checks. */
const chunk = (type: string, data: ReadonlyArray<number>) => [
  ...u32(data.length),
  ...ascii(type),
  ...data,
  0,
  0,
  0,
  0,
];

/** A PNG of `width` by `height`, animated (APNG) when asked, padded to exactly `size` bytes when given. */
export const pngOf = (
  width: number,
  height: number,
  options: { readonly animated?: boolean; readonly size?: number } = {},
) => {
  const header = [...u32(width), ...u32(height), 8, 6, 0, 0, 0];
  const bytes = [
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...chunk("IHDR", header),
    ...(options.animated === true ? chunk("acTL", [...u32(2), ...u32(0)]) : []),
    ...chunk("IDAT", [0x78, 0x9c, 0, 0]),
  ];
  // The padding's chunk and IEND each take 12 bytes besides their data.
  const padding = Math.max((options.size ?? 0) - bytes.length - 24, 0);
  return new Uint8Array([
    ...bytes,
    ...(padding > 0
      ? chunk(
          "tEXt",
          Array.from({ length: padding }, () => 0x61),
        )
      : []),
    ...chunk("IEND", []),
  ]);
};

/** A GIF of `width` by `height` with `frames` frames, each filling the screen. */
export const gifOf = (width: number, height: number, frames = 1) => {
  const frame = [0x2c, ...u16le(0), ...u16le(0), ...u16le(width), ...u16le(height), 0, 2, 1, 0, 0];
  return new Uint8Array([
    ...ascii("GIF89a"),
    ...u16le(width),
    ...u16le(height),
    0,
    0,
    0,
    ...Array.from({ length: frames }, () => frame).flat(),
    0x3b,
  ]);
};

/** An SVG, which no emoji may be. */
export const svgBytes = new TextEncoder().encode(
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><script>alert(1)</script></svg>',
);

/** An answer with `bytes` as its body. */
export const imageAnswer = (bytes: Uint8Array, contentType = "image/png") =>
  new Response(new Blob([bytes.slice()]), {
    status: 200,
    headers: { "content-type": contentType },
  });
