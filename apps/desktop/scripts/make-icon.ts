/**
 * Makes the app's icon, `build/icon.icns`, from `build/icon.svg`. The
 * `dist` and `dist:dir` scripts run it before electron-builder, so the
 * icon is never committed and always matches its source:
 *
 *   node scripts/make-icon.ts
 *
 * It needs macOS: `sips` draws the SVG as a 1024 PNG and scales it, and
 * `iconutil` packs the sizes into an `.icns`. It first deletes any old
 * `build/icon.icns`, then checks the 1024 PNG before using it (its size,
 * its alpha channel, a transparent corner and the ink colour on the tile),
 * because a build that shipped a wrong or missing icon would carry
 * Electron's own instead. Every step works in a temporary folder and the
 * finished `.icns` moves into `build/` last, so a failure leaves no icon
 * at all, and `packaged-app-check.ts` then fails too. Each failure exits
 * non-zero with one sentence.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { inflateSync } from "node:zlib";

const buildFolder = path.join(import.meta.dirname, "..", "build");
const svgFile = path.join(buildFolder, "icon.svg");
const icnsFile = path.join(buildFolder, "icon.icns");

/** The sizes of a macOS `.iconset`; each also comes at twice the size (`@2x`). */
const iconSizes = [16, 32, 128, 256, 512];

/** The tile's colour in `icon.svg`, and how far each channel may drift in drawing. */
const inkColour = { red: 0x37, green: 0x35, blue: 0x2f };
const inkTolerance = 3;

/** Whether a drawn channel is the expected one, within `inkTolerance`. */
const near = (value: number, expected: number) => Math.abs(value - expected) <= inkTolerance;

/** A step that failed, with the one sentence the script prints. */
class IconFailed extends Error {}

/**
 * Runs a macOS tool without a shell and checks that it wrote `outputFile`.
 * `sips` prints the paths it reads and writes, so its standard output is
 * dropped; error messages still show. `sips` can exit 0 without writing
 * anything, so the file must exist as well.
 */
const runTool = (command: string, args: Array<string>, outputFile: string, sentence: string) => {
  const result = spawnSync(command, args, { stdio: ["ignore", "ignore", "inherit"] });
  if (result.status !== 0 || !existsSync(outputFile)) throw new IconFailed(sentence);
};

/** One pixel's red, green, blue and alpha, each 0 to 255. */
type Pixel = { red: number; green: number; blue: number; alpha: number };

/**
 * Reads an 8-bit RGBA PNG, the only kind `sips` writes for this SVG, and
 * returns its size and a way to read one pixel. Anything else (another bit
 * depth, no alpha channel, interlacing) is refused, which also proves the
 * image has an alpha channel. See the PNG specification, sections 11
 * (chunks) and 9 (filters).
 */
const readRgbaPng = (file: string) => {
  const bytes = readFileSync(file);
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!bytes.subarray(0, 8).equals(signature)) {
    throw new IconFailed("sips did not write a PNG.");
  }
  // After the signature, chunks: a 4-byte length, a 4-byte type, the data
  // and a 4-byte checksum. IHDR describes the image; IDAT chunks hold the
  // compressed pixels, in order.
  let width = 0;
  let height = 0;
  const compressed: Array<Buffer> = [];
  let offset = 8;
  while (offset + 8 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      const bitDepth = data[8];
      const colourType = data[9];
      const interlace = data[12];
      // Colour type 6 is red, green, blue and alpha.
      if (bitDepth !== 8 || colourType !== 6 || interlace !== 0) {
        throw new IconFailed("The drawn icon is not an 8-bit PNG with an alpha channel.");
      }
    } else if (type === "IDAT") {
      compressed.push(data);
    } else if (type === "IEND") {
      break;
    }
    offset += 12 + length;
  }
  if (width === 0 || compressed.length === 0) {
    throw new IconFailed("The drawn icon is not a complete PNG.");
  }

  // Each row is one filter byte, then 4 bytes a pixel. A filter stores each
  // byte as its difference from a neighbour: undo it row by row.
  const bytesPerPixel = 4;
  const rowLength = width * bytesPerPixel;
  const filtered = inflateSync(Buffer.concat(compressed));
  if (filtered.length !== height * (rowLength + 1)) {
    throw new IconFailed("The drawn icon's pixels do not match its size.");
  }
  const pixels = Buffer.alloc(height * rowLength);
  for (let row = 0; row < height; row++) {
    const filter = filtered[row * (rowLength + 1)];
    const source = row * (rowLength + 1) + 1;
    const start = row * rowLength;
    for (let i = 0; i < rowLength; i++) {
      const left = i >= bytesPerPixel ? pixels[start + i - bytesPerPixel]! : 0;
      const up = row > 0 ? pixels[start + i - rowLength]! : 0;
      const upLeft =
        row > 0 && i >= bytesPerPixel ? pixels[start + i - rowLength - bytesPerPixel]! : 0;
      let predicted: number;
      if (filter === 0) predicted = 0;
      else if (filter === 1) predicted = left;
      else if (filter === 2) predicted = up;
      else if (filter === 3) predicted = Math.floor((left + up) / 2);
      else if (filter === 4) {
        // Paeth: whichever neighbour is closest to left + up - upLeft.
        const estimate = left + up - upLeft;
        const toLeft = Math.abs(estimate - left);
        const toUp = Math.abs(estimate - up);
        const toUpLeft = Math.abs(estimate - upLeft);
        predicted = toLeft <= toUp && toLeft <= toUpLeft ? left : toUp <= toUpLeft ? up : upLeft;
      } else {
        throw new IconFailed("The drawn icon uses an unknown PNG filter.");
      }
      pixels[start + i] = (filtered[source + i]! + predicted) % 256;
    }
  }

  const pixelAt = (x: number, y: number): Pixel => {
    const at = (y * width + x) * bytesPerPixel;
    return {
      red: pixels[at]!,
      green: pixels[at + 1]!,
      blue: pixels[at + 2]!,
      alpha: pixels[at + 3]!,
    };
  };
  return { width, height, pixelAt };
};

/** Refuses a drawn icon that is not the 1024 ink tile on a transparent canvas. */
const checkDrawnIcon = (pngFile: string) => {
  const png = readRgbaPng(pngFile);
  if (png.width !== 1024 || png.height !== 1024) {
    throw new IconFailed("The drawn icon is not 1024 by 1024 pixels.");
  }
  // The canvas outside the tile (inset 100) must stay transparent, or the
  // Dock would show a square.
  if (png.pixelAt(0, 0).alpha !== 0) {
    throw new IconFailed("The drawn icon's corner is not transparent.");
  }
  // Left of the person, inside the tile: only the tile's ink is drawn here.
  const tile = png.pixelAt(200, 512);
  if (
    tile.alpha !== 255 ||
    !near(tile.red, inkColour.red) ||
    !near(tile.green, inkColour.green) ||
    !near(tile.blue, inkColour.blue)
  ) {
    throw new IconFailed("The drawn icon's tile is not the ink colour #37352F.");
  }
};

const makeIcon = () => {
  // Never leave an old icon behind for electron-builder to pick up.
  rmSync(icnsFile, { force: true });
  if (process.platform !== "darwin") {
    throw new IconFailed("Making the app icon needs macOS (sips and iconutil).");
  }
  const workFolder = mkdtempSync(path.join(tmpdir(), "zeke-icon-"));
  try {
    const png = path.join(workFolder, "icon-1024.png");
    runTool(
      "/usr/bin/sips",
      ["-s", "format", "png", svgFile, "--out", png],
      png,
      "sips could not draw build/icon.svg as a PNG.",
    );
    checkDrawnIcon(png);

    const iconset = path.join(workFolder, "Zeke.iconset");
    mkdirSync(iconset);
    for (const size of iconSizes) {
      for (const [scale, suffix] of [
        [1, ""],
        [2, "@2x"],
      ] as const) {
        const pixels = String(size * scale);
        const out = path.join(iconset, `icon_${size}x${size}${suffix}.png`);
        runTool(
          "/usr/bin/sips",
          ["-z", pixels, pixels, png, "--out", out],
          out,
          "sips could not scale the drawn icon.",
        );
      }
    }

    const icns = path.join(workFolder, "icon.icns");
    runTool(
      "/usr/bin/iconutil",
      ["-c", "icns", iconset, "-o", icns],
      icns,
      "iconutil could not make icon.icns.",
    );
    copyFileSync(icns, icnsFile);
  } finally {
    rmSync(workFolder, { recursive: true, force: true });
  }
};

try {
  makeIcon();
  console.log("Made build/icon.icns from build/icon.svg.");
} catch (error) {
  // Whatever happened, no half-made icon stays in build/.
  rmSync(icnsFile, { force: true });
  console.error(
    error instanceof IconFailed ? error.message : `Making the app icon failed: ${String(error)}`,
  );
  process.exit(1);
}
