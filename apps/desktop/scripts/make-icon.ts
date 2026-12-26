/**
 * Makes the app's icon, `build/icon.icns`, from `build/icon.svg`. The
 * `dist` and `dist:dir` scripts run it before electron-builder, so the
 * icon is never committed and always matches its source:
 *
 *   node scripts/make-icon.ts
 *
 * It needs macOS: for each size `sips` draws the SVG as a 1024 PNG and
 * scales it, with the tile's edge as wide as one pixel of that size, and
 * `iconutil` packs the sizes into an `.icns`. It first deletes any old
 * `build/icon.icns`, then checks each 1024 PNG before using it (its size
 * and its alpha channel, as `sips` reports them), because a build that
 * shipped a wrong or missing icon would carry Electron's own instead. Every step works in a temporary folder and the
 * finished `.icns` moves into `build/` last, so a failure leaves no icon
 * at all, and `packaged-app-check.ts` then fails too. Each failure exits
 * non-zero with one sentence.
 */
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const buildFolder = path.join(import.meta.dirname, "..", "build");
const svgFile = path.join(buildFolder, "icon.svg");
const icnsFile = path.join(buildFolder, "icon.icns");

/** The sizes of a macOS `.iconset`; each also comes at twice the size (`@2x`). */
const iconSizes = [16, 32, 128, 256, 512];

/** The edge's width in `icon.svg`, on its 1024 canvas; a small icon needs a wider one to show. */
const leastEdge = 2.5;

/** `svg` with the tile's inner edge one pixel wide once it is `pixels` across. */
const withEdgeFor = (svg: string, pixels: number): string => {
  const width = Math.max(leastEdge, 1024 / pixels);
  const inset = 100 + width / 2;
  const side = 824 - width;
  const edge =
    `<rect id="edge" x="${inset}" y="${inset}" width="${side}" height="${side}" ` +
    `rx="${185.4 - width / 2}" fill="none" stroke="#5F636E" stroke-width="${width}"/>`;
  const drawn = svg.replace(/<rect id="edge"[^>]*\/>/, edge);
  if (!drawn.includes(edge)) throw new IconFailed("build/icon.svg has no edge to draw.");
  return drawn;
};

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

/**
 * Refuses a drawn icon that is not 1024 by 1024 with an alpha channel, as
 * `sips` itself reports it. Without the alpha channel the canvas around
 * the tile would be opaque, and the Dock would show a square.
 */
const checkDrawnIcon = (pngFile: string) => {
  const result = spawnSync(
    "/usr/bin/sips",
    ["-g", "pixelWidth", "-g", "pixelHeight", "-g", "hasAlpha", pngFile],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
  );
  const report = result.status === 0 ? result.stdout : "";
  if (!/^\s*pixelWidth: 1024$/m.test(report) || !/^\s*pixelHeight: 1024$/m.test(report)) {
    throw new IconFailed("The drawn icon is not 1024 by 1024 pixels.");
  }
  if (!/^\s*hasAlpha: yes$/m.test(report)) {
    throw new IconFailed("The drawn icon has no alpha channel.");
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
    const svg = readFileSync(svgFile, "utf8");
    /** The 1024 PNG to scale down to `pixels`, drawn once for each size. */
    const drawnFor = (pixels: number): string => {
      const png = path.join(workFolder, `icon-for-${pixels}.png`);
      if (existsSync(png)) return png;
      const source = path.join(workFolder, `icon-for-${pixels}.svg`);
      writeFileSync(source, withEdgeFor(svg, pixels));
      runTool(
        "/usr/bin/sips",
        ["-s", "format", "png", source, "--out", png],
        png,
        "sips could not draw build/icon.svg as a PNG.",
      );
      checkDrawnIcon(png);
      return png;
    };

    const iconset = path.join(workFolder, "Zeke.iconset");
    mkdirSync(iconset);
    for (const size of iconSizes) {
      for (const [scale, suffix] of [
        [1, ""],
        [2, "@2x"],
      ] as const) {
        const pixels = size * scale;
        const out = path.join(iconset, `icon_${size}x${size}${suffix}.png`);
        runTool(
          "/usr/bin/sips",
          ["-z", String(pixels), String(pixels), drawnFor(pixels), "--out", out],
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
