/**
 * Pure zero-dependency natural pixel-dimension prober for PNG, JPEG, GIF, and
 * WebP buffers, so PPTX `contain` and `cover` layouts preserve exact aspect
 * ratios and the Slides editor places, crops and resets pictures at their size.
 */
export const probeRasterDimensions = (
  bytes: Uint8Array,
): { readonly width: number; readonly height: number } | null => {
  const len = bytes.byteLength;
  if (len < 10) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, len);

  // PNG: 89 50 4E 47 0D 0A 1A 0A + IHDR width/height at offsets 16..23
  if (
    len >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    const w = view.getUint32(16, false);
    const h = view.getUint32(20, false);
    return w > 0 && h > 0 ? { width: w, height: h } : null;
  }

  // GIF87a / GIF89a: logical screen width/height LE at offsets 6..9
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    const w = view.getUint16(6, true);
    const h = view.getUint16(8, true);
    return w > 0 && h > 0 ? { width: w, height: h } : null;
  }

  // WebP: RIFF....WEBP + VP8 / VP8L / VP8X
  if (
    len >= 30 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    const chunk = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
    if (chunk === "VP8X") {
      const w = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
      const h = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
      return w > 0 && h > 0 ? { width: w, height: h } : null;
    }
    if (chunk === "VP8 " && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      const w = view.getUint16(26, true) & 0x3fff;
      const h = view.getUint16(28, true) & 0x3fff;
      return w > 0 && h > 0 ? { width: w, height: h } : null;
    }
    if (chunk === "VP8L" && bytes[20] === 0x2f) {
      const b0 = bytes[21]!;
      const b1 = bytes[22]!;
      const b2 = bytes[23]!;
      const b3 = bytes[24]!;
      const w = 1 + (b0 | ((b1 & 0x3f) << 8));
      const h = 1 + (((b1 & 0xc0) >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10));
      return w > 0 && h > 0 ? { width: w, height: h } : null;
    }
    return null;
  }

  // JPEG: SOI (FF D8) -> scan markers for SOF0..SOF3/SOF5..SOF7/SOF9..SOF11/SOF13..SOF15
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 < len) {
      if (bytes[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      while (offset < len && bytes[offset] === 0xff) {
        offset += 1;
      }
      if (offset >= len) break;
      const marker = bytes[offset]!;
      offset += 1;
      if (
        marker === 0xd8 ||
        marker === 0xd9 ||
        marker === 0x01 ||
        (marker >= 0xd0 && marker <= 0xd7)
      ) {
        continue;
      }
      if (offset + 2 > len) break;
      const segLen = view.getUint16(offset, false);
      if (segLen < 2 || offset + segLen > len) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && segLen >= 7) {
        const h = view.getUint16(offset + 3, false);
        const w = view.getUint16(offset + 5, false);
        return w > 0 && h > 0 ? { width: w, height: h } : null;
      }
      offset += segLen;
    }
  }
  return null;
};

/** The size of the picture in a `data:image/...;base64,` URL, or null if it is not one. */
export const probeDataUrlDimensions = (
  dataUrl: string,
): { readonly width: number; readonly height: number } | null => {
  const comma = dataUrl.indexOf(",");
  if (!dataUrl.startsWith("data:image/") || comma < 0) {
    return null;
  }
  try {
    const binary = atob(dataUrl.slice(comma + 1));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return probeRasterDimensions(bytes);
  } catch {
    return null;
  }
};
