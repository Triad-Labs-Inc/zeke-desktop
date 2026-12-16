import {
  defaultZipSecurityLimits,
  OfficeParseError,
  openSafeZip,
  type SafeZipArchive,
  type ZipSecurityLimits,
} from "./ooxmlZip.ts";
import {
  parseSafeXml,
  resolveOoxmlTarget,
  xmlChild,
  xmlChildren,
  xmlCollectText,
  xmlNamespacedAttr,
  type XmlNode,
} from "./safeXml.ts";

/**
 * Pure read-only OOXML `.pptx` slide deck parser for the sandboxed `blob:` Web Worker.
 *
 * Security & fidelity invariants:
 * - Raster-only image decoding: ONLY magic-byte-verified `image/png`,
 *   `image/jpeg`, and `image/webp` media entries are emitted. SVG, EMF, WMF,
 *   HTML, and unknown binary payloads are strictly skipped AND surfaced as
 *   structured fidelity warnings.
 * - Detects unsupported slide elements (charts, SmartArt diagrams, OLE objects,
 *   embedded audio/video media, non-raster images, other complex graphics, and
 *   deeply nested groups) per slide and across the deck so imported `.pptx`
 *   previews clearly explain what isn't rendered while preserving the original.
 * - Enforces slide count, element count, image count, and cumulative image byte
 *   limits so hostile decks degrade safely without crashing the renderer.
 */

export const pptxMaxSlides = 200;
export const pptxMaxElementsPerSlide = 250;
export const pptxMaxImagesTotal = 128;
export const pptxMaxTotalImageBytes = 24 * 1024 * 1024;
const defaultSlideWidthEmu = 12_192_000; // 16:9 (13.333 in)
const defaultSlideHeightEmu = 6_858_000; // 16:9 (7.5 in)
const maxGroupDepth = 8;

export interface SlideBox {
  readonly xPct: number;
  readonly yPct: number;
  readonly wPct: number;
  readonly hPct: number;
}

export interface SlideTextRun {
  readonly text: string;
  readonly bold: boolean;
  readonly italic: boolean;
}

export interface SlideParagraph {
  readonly runs: ReadonlyArray<SlideTextRun>;
  readonly level: number;
  readonly bullet: boolean;
  readonly align: "left" | "center" | "right";
}

export type ParsedSlideElement =
  | {
      readonly kind: "text";
      readonly role: "title" | "subtitle" | "body";
      readonly box: SlideBox | null;
      readonly paragraphs: ReadonlyArray<SlideParagraph>;
    }
  | {
      readonly kind: "table";
      readonly box: SlideBox | null;
      readonly rows: ReadonlyArray<ReadonlyArray<string>>;
    }
  | {
      readonly kind: "image";
      readonly box: SlideBox | null;
      readonly mimeType: "image/png" | "image/jpeg" | "image/webp";
      readonly bytes: Uint8Array;
      readonly alt: string;
    };

export type PptxUnsupportedElementKind =
  | "chart"
  | "smartart"
  | "ole"
  | "media"
  | "unsupported_image"
  | "unsupported_graphic"
  | "group_depth_exceeded";

export interface PptxFidelityWarning {
  readonly slideIndex: number; // 1-based
  readonly kind: PptxUnsupportedElementKind;
  readonly label: string;
  readonly detail: string;
}

export interface ParsedPptxSlide {
  readonly index: number; // 1-based
  readonly title: string;
  readonly elements: ReadonlyArray<ParsedSlideElement>;
  readonly notes: string;
  readonly warnings: ReadonlyArray<PptxFidelityWarning>;
}

export interface ParsedPptxDeck {
  readonly aspectRatio: number;
  readonly slides: ReadonlyArray<ParsedPptxSlide>;
  readonly warnings: ReadonlyArray<PptxFidelityWarning>;
  readonly truncated: boolean;
}

export interface ParsePptxOptions {
  readonly zipLimits?: ZipSecurityLimits;
  readonly maxSlides?: number;
  /** Set `false` for text-only indexing to skip decompressing `ppt/media/*` image bytes. */
  readonly includeMedia?: boolean;
}

const detectSafeRasterMime = (
  bytes: Uint8Array,
): "image/png" | "image/jpeg" | "image/webp" | null => {
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  // JPEG: FF D8 FF
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  // WebP: RIFF....WEBP
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
};

interface RelEntry {
  readonly type: string;
  readonly target: string;
}

const parseRels = (doc: XmlNode): ReadonlyMap<string, RelEntry> => {
  const rels = new Map<string, RelEntry>();
  for (const rel of xmlChildren(doc, "Relationship")) {
    const id = rel.attrs.Id;
    const target = rel.attrs.Target;
    const type = rel.attrs.Type ?? "";
    const targetMode = rel.attrs.TargetMode;
    if (id !== undefined && target !== undefined && targetMode !== "External") {
      rels.set(id, { type, target });
    }
  }
  return rels;
};

const relsPathFor = (entryPath: string): string => {
  const slash = entryPath.lastIndexOf("/");
  if (slash < 0) {
    return `_rels/${entryPath}.rels`;
  }
  return `${entryPath.slice(0, slash)}/_rels/${entryPath.slice(slash + 1)}.rels`;
};

const clampPct = (v: number): number => Math.max(0, Math.min(100, Math.round(v * 100) / 100));

interface GroupTransform {
  readonly scaleX: number;
  readonly scaleY: number;
  readonly offsetX: number;
  readonly offsetY: number;
}

const identityGroupTransform: GroupTransform = {
  scaleX: 1,
  scaleY: 1,
  offsetX: 0,
  offsetY: 0,
};

interface ComposedGroupTransform {
  readonly transform: GroupTransform;
  readonly hasUnsupportedTransform: boolean;
}

const fullCircleRotUnits = 360 * 60_000;

const hasUnsupportedGroupTransform = (xfrm: XmlNode): boolean => {
  if (
    xfrm.attrs.flipH === "1" ||
    xfrm.attrs.flipH === "true" ||
    xfrm.attrs.flipV === "1" ||
    xfrm.attrs.flipV === "true"
  ) {
    return true;
  }
  const rawRot = xfrm.attrs.rot;
  if (rawRot !== undefined) {
    const rot = Number.parseFloat(rawRot);
    if (Number.isFinite(rot)) {
      const normalized = ((rot % fullCircleRotUnits) + fullCircleRotUnits) % fullCircleRotUnits;
      if (normalized !== 0) {
        return true;
      }
    }
  }
  return false;
};

const composeGroupTransform = (parent: GroupTransform, grpSp: XmlNode): ComposedGroupTransform => {
  const grpSpPr = xmlChild(grpSp, "grpSpPr");
  const xfrm = grpSpPr !== undefined ? xmlChild(grpSpPr, "xfrm") : undefined;
  if (xfrm === undefined) {
    return { transform: parent, hasUnsupportedTransform: false };
  }
  const unsupported = hasUnsupportedGroupTransform(xfrm);
  const off = xmlChild(xfrm, "off");
  const ext = xmlChild(xfrm, "ext");
  const chOff = xmlChild(xfrm, "chOff");
  const chExt = xmlChild(xfrm, "chExt");
  if (off === undefined || ext === undefined || chOff === undefined || chExt === undefined) {
    return { transform: parent, hasUnsupportedTransform: unsupported };
  }
  const gx = Number.parseFloat(off.attrs.x ?? "");
  const gy = Number.parseFloat(off.attrs.y ?? "");
  const gcx = Number.parseFloat(ext.attrs.cx ?? "");
  const gcy = Number.parseFloat(ext.attrs.cy ?? "");
  const chx = Number.parseFloat(chOff.attrs.x ?? "");
  const chy = Number.parseFloat(chOff.attrs.y ?? "");
  const chcx = Number.parseFloat(chExt.attrs.cx ?? "");
  const chcy = Number.parseFloat(chExt.attrs.cy ?? "");
  if (
    !Number.isFinite(gx) ||
    !Number.isFinite(gy) ||
    !Number.isFinite(gcx) ||
    !Number.isFinite(gcy) ||
    !Number.isFinite(chx) ||
    !Number.isFinite(chy) ||
    !Number.isFinite(chcx) ||
    !Number.isFinite(chcy) ||
    gcx <= 0 ||
    gcy <= 0 ||
    chcx <= 0 ||
    chcy <= 0
  ) {
    return { transform: parent, hasUnsupportedTransform: unsupported };
  }
  const localScaleX = gcx / chcx;
  const localScaleY = gcy / chcy;
  const localOffsetX = gx - chx * localScaleX;
  const localOffsetY = gy - chy * localScaleY;
  const scaleX = parent.scaleX * localScaleX;
  const scaleY = parent.scaleY * localScaleY;
  const offsetX = parent.scaleX * localOffsetX + parent.offsetX;
  const offsetY = parent.scaleY * localOffsetY + parent.offsetY;
  if (
    !Number.isFinite(scaleX) ||
    !Number.isFinite(scaleY) ||
    !Number.isFinite(offsetX) ||
    !Number.isFinite(offsetY) ||
    scaleX <= 0 ||
    scaleY <= 0
  ) {
    return { transform: parent, hasUnsupportedTransform: unsupported };
  }
  return {
    transform: { scaleX, scaleY, offsetX, offsetY },
    hasUnsupportedTransform: unsupported,
  };
};

const parseTransformBox = (
  node: XmlNode,
  slideWidthEmu: number,
  slideHeightEmu: number,
  groupTransform: GroupTransform = identityGroupTransform,
): SlideBox | null => {
  const spPr = xmlChild(node, "spPr");
  const xfrm = xmlChild(spPr ?? node, "xfrm");
  if (xfrm === undefined) {
    return null;
  }
  const off = xmlChild(xfrm, "off");
  const ext = xmlChild(xfrm, "ext");
  if (off === undefined || ext === undefined) {
    return null;
  }
  const x = Number.parseFloat(off.attrs.x ?? "");
  const y = Number.parseFloat(off.attrs.y ?? "");
  const cx = Number.parseFloat(ext.attrs.cx ?? "");
  const cy = Number.parseFloat(ext.attrs.cy ?? "");
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(cx) || !Number.isFinite(cy)) {
    return null;
  }
  if (cx <= 0 || cy <= 0 || slideWidthEmu <= 0 || slideHeightEmu <= 0) {
    return null;
  }
  const absX = x * groupTransform.scaleX + groupTransform.offsetX;
  const absY = y * groupTransform.scaleY + groupTransform.offsetY;
  const absCx = cx * groupTransform.scaleX;
  const absCy = cy * groupTransform.scaleY;
  if (
    !Number.isFinite(absX) ||
    !Number.isFinite(absY) ||
    !Number.isFinite(absCx) ||
    !Number.isFinite(absCy) ||
    absCx <= 0 ||
    absCy <= 0
  ) {
    return null;
  }
  return {
    xPct: clampPct((absX / slideWidthEmu) * 100),
    yPct: clampPct((absY / slideHeightEmu) * 100),
    wPct: clampPct((absCx / slideWidthEmu) * 100),
    hPct: clampPct((absCy / slideHeightEmu) * 100),
  };
};

const parseTextBody = (txBody: XmlNode): ReadonlyArray<SlideParagraph> => {
  const paragraphs: Array<SlideParagraph> = [];
  for (const pNode of xmlChildren(txBody, "p")) {
    const pPr = xmlChild(pNode, "pPr");
    const lvl = Number.parseInt(pPr?.attrs.lvl ?? "0", 10);
    const level = Number.isInteger(lvl) && lvl >= 0 ? Math.min(lvl, 5) : 0;
    const algn = pPr?.attrs.algn;
    const align: "left" | "center" | "right" =
      algn === "ctr" ? "center" : algn === "r" ? "right" : "left";
    const hasBuNone = pPr !== undefined && xmlChild(pPr, "buNone") !== undefined;
    const hasExplicitBullet =
      pPr !== undefined &&
      (xmlChild(pPr, "buChar") !== undefined || xmlChild(pPr, "buAutoNum") !== undefined);

    const runs: Array<SlideTextRun> = [];
    for (const child of pNode.children) {
      if (child.local === "r" || child.local === "fld") {
        const rPr = xmlChild(child, "rPr");
        const tNode = xmlChild(child, "t");
        const text = tNode !== undefined ? xmlCollectText(tNode) : "";
        if (text.length > 0) {
          runs.push({
            text,
            bold: rPr?.attrs.b === "1" || rPr?.attrs.b === "true",
            italic: rPr?.attrs.i === "1" || rPr?.attrs.i === "true",
          });
        }
      } else if (child.local === "br") {
        runs.push({ text: "\n", bold: false, italic: false });
      }
    }

    const joined = runs
      .map((r) => r.text)
      .join("")
      .trim();
    if (joined.length === 0) {
      continue;
    }
    paragraphs.push({
      runs,
      level,
      bullet: !hasBuNone && (hasExplicitBullet || level > 0),
      align,
    });
  }
  return paragraphs;
};

const detectShapeRole = (spNode: XmlNode): "title" | "subtitle" | "body" => {
  const nvSpPr = xmlChild(spNode, "nvSpPr");
  const nvPr = nvSpPr !== undefined ? xmlChild(nvSpPr, "nvPr") : undefined;
  const ph = nvPr !== undefined ? xmlChild(nvPr, "ph") : undefined;
  const phType = ph?.attrs.type;
  if (phType === "title" || phType === "ctrTitle") {
    return "title";
  }
  if (phType === "subTitle") {
    return "subtitle";
  }
  return "body";
};

const hasDescendantLocal = (node: XmlNode, localNames: ReadonlySet<string>): boolean => {
  if (localNames.has(node.local)) {
    return true;
  }
  for (const child of node.children) {
    if (hasDescendantLocal(child, localNames)) {
      return true;
    }
  }
  return false;
};

const mediaTagLocals = new Set([
  "videoFile",
  "audioFile",
  "wavAudioFile",
  "quickTimeFile",
  "media",
]);
const oleTagLocals = new Set(["oleObj"]);
const chartTagLocals = new Set(["chart"]);
const smartArtTagLocals = new Set(["relIds"]);

const parseTableElement = (
  graphicFrame: XmlNode,
  slideWidthEmu: number,
  slideHeightEmu: number,
  groupTransform: GroupTransform,
): ParsedSlideElement | null => {
  const graphic = xmlChild(graphicFrame, "graphic");
  const graphicData = graphic !== undefined ? xmlChild(graphic, "graphicData") : undefined;
  const tbl = graphicData !== undefined ? xmlChild(graphicData, "tbl") : undefined;
  if (tbl === undefined) {
    return null;
  }
  const rows: Array<ReadonlyArray<string>> = [];
  for (const tr of xmlChildren(tbl, "tr")) {
    const rowCells: Array<string> = [];
    for (const tc of xmlChildren(tr, "tc")) {
      const txBody = xmlChild(tc, "txBody");
      const text =
        txBody !== undefined
          ? parseTextBody(txBody)
              .map((p) => p.runs.map((r) => r.text).join(""))
              .join(" ")
          : "";
      rowCells.push(text.trim());
    }
    if (rowCells.length > 0) {
      rows.push(rowCells);
    }
  }
  if (rows.length === 0) {
    return null;
  }
  return {
    kind: "table",
    box: parseTransformBox(graphicFrame, slideWidthEmu, slideHeightEmu, groupTransform),
    rows,
  };
};

const classifyUnsupportedGraphicFrame = (
  graphicFrame: XmlNode,
  slideIndex: number,
): PptxFidelityWarning => {
  const graphic = xmlChild(graphicFrame, "graphic");
  const graphicData = graphic !== undefined ? xmlChild(graphic, "graphicData") : undefined;
  const uri = (graphicData?.attrs.uri ?? "").toLowerCase();

  if (
    uri.includes("/chart") ||
    (graphicData !== undefined && hasDescendantLocal(graphicData, chartTagLocals))
  ) {
    return {
      slideIndex,
      kind: "chart",
      label: "Chart",
      detail: "Embedded PowerPoint chart is not rendered in inline preview.",
    };
  }
  if (
    uri.includes("/diagram") ||
    (graphicData !== undefined && hasDescendantLocal(graphicData, smartArtTagLocals))
  ) {
    return {
      slideIndex,
      kind: "smartart",
      label: "SmartArt",
      detail: "SmartArt diagram is not rendered in inline preview.",
    };
  }
  if (uri.includes("/ole") || hasDescendantLocal(graphicFrame, oleTagLocals)) {
    return {
      slideIndex,
      kind: "ole",
      label: "Embedded object",
      detail: "Embedded OLE object is not rendered in inline preview.",
    };
  }
  return {
    slideIndex,
    kind: "unsupported_graphic",
    label: "Graphic",
    detail: "Complex PowerPoint graphic is not rendered in inline preview.",
  };
};

interface CachedRasterMedia {
  readonly kind: "raster";
  readonly mimeType: "image/png" | "image/jpeg" | "image/webp";
  readonly bytes: Uint8Array;
}

interface CachedSkippedMedia {
  readonly kind: "non_raster" | "failed";
}

type CachedMediaEntry = CachedRasterMedia | CachedSkippedMedia;

interface ImageBudgetState {
  count: number;
  bytes: number;
  truncated: boolean;
  readonly includeMedia: boolean;
  readonly cache: Map<string, CachedMediaEntry>;
}

const parseSlideTree = async (
  container: XmlNode,
  slideIndex: number,
  slidePath: string,
  slideRels: ReadonlyMap<string, RelEntry>,
  zip: SafeZipArchive,
  slideWidthEmu: number,
  slideHeightEmu: number,
  elements: Array<ParsedSlideElement>,
  warnings: Array<PptxFidelityWarning>,
  imageBudget: ImageBudgetState,
  depth: number,
  groupTransform: GroupTransform = identityGroupTransform,
): Promise<void> => {
  if (depth > maxGroupDepth) {
    if (container.children.length > 0) {
      imageBudget.truncated = true;
      warnings.push({
        slideIndex,
        kind: "group_depth_exceeded",
        label: "Grouped shapes",
        detail: "Deeply nested grouped shapes were truncated in preview.",
      });
    }
    return;
  }

  for (const child of container.children) {
    if (elements.length >= pptxMaxElementsPerSlide) {
      if (
        child.local === "sp" ||
        child.local === "graphicFrame" ||
        child.local === "pic" ||
        child.local === "grpSp" ||
        child.local === "AlternateContent"
      ) {
        imageBudget.truncated = true;
        return;
      }
      continue;
    }

    if (child.local === "AlternateContent") {
      // Inspect `<mc:Choice>` first; if Choice is unsupported (e.g. OLE/media/chart/SmartArt),
      // surface the fidelity warning cleanly without double-counting Choice + Fallback.
      const choice = xmlChild(child, "Choice");
      const fallback = xmlChild(child, "Fallback");
      const target = choice ?? fallback;
      if (target !== undefined) {
        await parseSlideTree(
          target,
          slideIndex,
          slidePath,
          slideRels,
          zip,
          slideWidthEmu,
          slideHeightEmu,
          elements,
          warnings,
          imageBudget,
          depth + 1,
          groupTransform,
        );
      }
      continue;
    }

    if (child.local === "oleObj") {
      warnings.push({
        slideIndex,
        kind: "ole",
        label: "Embedded object",
        detail: "Embedded OLE object is not rendered in inline preview.",
      });
      continue;
    }

    if (child.local === "sp") {
      const txBody = xmlChild(child, "txBody");
      if (txBody === undefined) {
        continue;
      }
      const paragraphs = parseTextBody(txBody);
      if (paragraphs.length === 0) {
        continue;
      }
      elements.push({
        kind: "text",
        role: detectShapeRole(child),
        box: parseTransformBox(child, slideWidthEmu, slideHeightEmu, groupTransform),
        paragraphs,
      });
    } else if (child.local === "graphicFrame") {
      const table = parseTableElement(child, slideWidthEmu, slideHeightEmu, groupTransform);
      if (table !== null) {
        elements.push(table);
      } else {
        warnings.push(classifyUnsupportedGraphicFrame(child, slideIndex));
      }
    } else if (child.local === "pic") {
      const nvPicPr = xmlChild(child, "nvPicPr");
      const nvPr = nvPicPr !== undefined ? xmlChild(nvPicPr, "nvPr") : undefined;
      if (nvPr !== undefined && hasDescendantLocal(nvPr, mediaTagLocals)) {
        warnings.push({
          slideIndex,
          kind: "media",
          label: "Media",
          detail: "Embedded audio or video media is not playable in inline preview.",
        });
      }

      const cNvPr = nvPicPr !== undefined ? xmlChild(nvPicPr, "cNvPr") : undefined;
      const rawAlt = cNvPr?.attrs.descr || cNvPr?.attrs.name || "";
      if (!imageBudget.includeMedia) {
        if (rawAlt.length > 0) {
          elements.push({
            kind: "image",
            box: null,
            mimeType: "image/png",
            bytes: new Uint8Array(0),
            alt: rawAlt.slice(0, 200),
          });
        }
        continue;
      }
      if (imageBudget.count >= pptxMaxImagesTotal || imageBudget.bytes >= pptxMaxTotalImageBytes) {
        imageBudget.truncated = true;
        continue;
      }
      const blipFill = xmlChild(child, "blipFill");
      const blip = blipFill !== undefined ? xmlChild(blipFill, "blip") : undefined;
      const embedId = blip !== undefined ? xmlNamespacedAttr(blip, "embed") : undefined;
      if (embedId === undefined) {
        continue;
      }
      const rel = slideRels.get(embedId);
      if (rel === undefined) {
        continue;
      }
      const mediaPath = resolveOoxmlTarget(slidePath, rel.target);
      if (
        mediaPath === null ||
        !mediaPath.startsWith("ppt/media/") ||
        !zip.entries.has(mediaPath)
      ) {
        continue;
      }
      // Deduplicate media reads per deck: repeated logos reuse cached bytes, and failed
      // or non-raster entries (e.g. zip bombs, SVG/EMF) are never inflated more than once.
      let decodedMedia = imageBudget.cache.get(mediaPath);
      if (decodedMedia === undefined) {
        const remainingImageBytes = pptxMaxTotalImageBytes - imageBudget.bytes;
        let rawMedia: Uint8Array;
        try {
          rawMedia = await zip.readEntryBytes(mediaPath, remainingImageBytes);
        } catch (error) {
          if (error instanceof OfficeParseError && error.code === "uncompressed_cap") {
            imageBudget.truncated = true;
          }
          imageBudget.cache.set(mediaPath, { kind: "failed" });
          continue;
        }
        // Strictly allow magic-byte-verified raster images only (PNG/JPEG/WebP — NEVER SVG/EMF/HTML!).
        const mimeType = detectSafeRasterMime(rawMedia);
        if (mimeType === null) {
          decodedMedia = { kind: "non_raster" };
          imageBudget.cache.set(mediaPath, decodedMedia);
        } else {
          imageBudget.count += 1;
          imageBudget.bytes += rawMedia.byteLength;
          decodedMedia = { kind: "raster", mimeType, bytes: rawMedia };
          imageBudget.cache.set(mediaPath, decodedMedia);
        }
      }
      if (decodedMedia.kind === "non_raster") {
        warnings.push({
          slideIndex,
          kind: "unsupported_image",
          label: "Unsupported image",
          detail: "Non-raster image (such as EMF, WMF, or SVG) was skipped in preview.",
        });
        continue;
      }
      if (decodedMedia.kind !== "raster") {
        continue;
      }

      const alt = (rawAlt || "Slide image").slice(0, 200);

      elements.push({
        kind: "image",
        box: parseTransformBox(child, slideWidthEmu, slideHeightEmu, groupTransform),
        mimeType: decodedMedia.mimeType,
        bytes: decodedMedia.bytes,
        alt,
      });
    } else if (child.local === "grpSp") {
      const { transform: nextTransform, hasUnsupportedTransform } = composeGroupTransform(
        groupTransform,
        child,
      );
      if (
        hasUnsupportedTransform &&
        !warnings.some(
          (w) =>
            w.slideIndex === slideIndex &&
            w.kind === "unsupported_graphic" &&
            w.label === "Transformed group",
        )
      ) {
        warnings.push({
          slideIndex,
          kind: "unsupported_graphic",
          label: "Transformed group",
          detail: "Rotated or flipped grouped shapes may appear shifted in inline preview.",
        });
      }
      await parseSlideTree(
        child,
        slideIndex,
        slidePath,
        slideRels,
        zip,
        slideWidthEmu,
        slideHeightEmu,
        elements,
        warnings,
        imageBudget,
        depth + 1,
        nextTransform,
      );
    }
  }
};

const detectRelationshipWarnings = (
  slideIndex: number,
  slideRels: ReadonlyMap<string, RelEntry>,
  existingWarnings: Array<PptxFidelityWarning>,
): void => {
  const hasKind = (kind: PptxUnsupportedElementKind): boolean =>
    existingWarnings.some((w) => w.kind === kind);

  for (const rel of slideRels.values()) {
    const relType = rel.type.toLowerCase();
    const target = rel.target.toLowerCase();
    if (!hasKind("chart") && (relType.endsWith("/chart") || target.includes("charts/chart"))) {
      existingWarnings.push({
        slideIndex,
        kind: "chart",
        label: "Chart",
        detail: "Embedded PowerPoint chart is not rendered in inline preview.",
      });
    } else if (
      !hasKind("smartart") &&
      (relType.includes("/diagram") || target.includes("diagrams/data"))
    ) {
      existingWarnings.push({
        slideIndex,
        kind: "smartart",
        label: "SmartArt",
        detail: "SmartArt diagram is not rendered in inline preview.",
      });
    } else if (
      !hasKind("ole") &&
      (relType.endsWith("/oleobject") || target.includes("embeddings/"))
    ) {
      existingWarnings.push({
        slideIndex,
        kind: "ole",
        label: "Embedded object",
        detail: "Embedded OLE object is not rendered in inline preview.",
      });
    } else if (
      !hasKind("media") &&
      (relType.endsWith("/video") || relType.endsWith("/audio") || relType.endsWith("/media"))
    ) {
      existingWarnings.push({
        slideIndex,
        kind: "media",
        label: "Media",
        detail: "Embedded audio or video media is not playable in inline preview.",
      });
    }
  }
};

const extractNotesText = async (
  slidePath: string,
  slideRels: ReadonlyMap<string, RelEntry>,
  zip: SafeZipArchive,
): Promise<string> => {
  for (const rel of slideRels.values()) {
    if (!rel.type.endsWith("/notesSlide")) {
      continue;
    }
    const notesPath = resolveOoxmlTarget(slidePath, rel.target);
    if (notesPath === null || !zip.entries.has(notesPath)) {
      continue;
    }
    try {
      const notesDoc = parseSafeXml(await zip.readEntryText(notesPath));
      const cSld = xmlChild(notesDoc, "cSld");
      const spTree = cSld !== undefined ? xmlChild(cSld, "spTree") : undefined;
      if (spTree === undefined) {
        continue;
      }
      const lines: Array<string> = [];
      for (const sp of xmlChildren(spTree, "sp")) {
        const nvSpPr = xmlChild(sp, "nvSpPr");
        const nvPr = nvSpPr !== undefined ? xmlChild(nvSpPr, "nvPr") : undefined;
        const ph = nvPr !== undefined ? xmlChild(nvPr, "ph") : undefined;
        // Skip slide-number placeholders so speaker notes stay clean.
        if (ph?.attrs.type === "sldNum") {
          continue;
        }
        const txBody = xmlChild(sp, "txBody");
        if (txBody === undefined) {
          continue;
        }
        for (const p of parseTextBody(txBody)) {
          const line = p.runs
            .map((r) => r.text)
            .join("")
            .trim();
          if (line.length > 0) {
            lines.push(line);
          }
        }
      }
      return lines.join("\n");
    } catch {
      return "";
    }
  }
  return "";
};

export const parsePptxDeck = async (
  bytes: Uint8Array,
  options: ParsePptxOptions = {},
): Promise<ParsedPptxDeck> => {
  const zip = openSafeZip(bytes, options.zipLimits ?? defaultZipSecurityLimits);
  const presPath = "ppt/presentation.xml";
  if (!zip.entries.has(presPath)) {
    throw new OfficeParseError("unsupported_format", "Not a valid .pptx presentation archive.");
  }

  const presDoc = parseSafeXml(await zip.readEntryText(presPath));
  const sldSz = xmlChild(presDoc, "sldSz");
  const slideWidthEmu = Number.parseFloat(sldSz?.attrs.cx ?? "") || defaultSlideWidthEmu;
  const slideHeightEmu = Number.parseFloat(sldSz?.attrs.cy ?? "") || defaultSlideHeightEmu;
  const rawAspect =
    slideWidthEmu > 0 && slideHeightEmu > 0 ? slideWidthEmu / slideHeightEmu : 16 / 9;
  const aspectRatio = Math.max(0.4, Math.min(4, rawAspect));

  const presRelsPath = relsPathFor(presPath);
  const presRels = zip.entries.has(presRelsPath)
    ? parseRels(parseSafeXml(await zip.readEntryText(presRelsPath)))
    : new Map<string, RelEntry>();

  const sldIdLst = xmlChild(presDoc, "sldIdLst");
  const sldIds = sldIdLst !== undefined ? xmlChildren(sldIdLst, "sldId") : [];
  const maxSlides = options.maxSlides ?? pptxMaxSlides;

  const slides: Array<ParsedPptxSlide> = [];
  const deckWarnings: Array<PptxFidelityWarning> = [];
  const imageBudget: ImageBudgetState = {
    count: 0,
    bytes: 0,
    truncated: sldIds.length > maxSlides,
    includeMedia: options.includeMedia ?? true,
    cache: new Map(),
  };

  for (const sldId of sldIds.slice(0, maxSlides)) {
    const relId = xmlNamespacedAttr(sldId, "id");
    const rel = relId !== undefined ? presRels.get(relId) : undefined;
    const slidePath = rel !== undefined ? resolveOoxmlTarget(presPath, rel.target) : null;
    if (slidePath === null || !zip.entries.has(slidePath)) {
      continue;
    }

    const slideIndex = slides.length + 1;
    const slideDoc = parseSafeXml(await zip.readEntryText(slidePath));
    const slideRelsPath = relsPathFor(slidePath);
    const slideRels = zip.entries.has(slideRelsPath)
      ? parseRels(parseSafeXml(await zip.readEntryText(slideRelsPath)))
      : new Map<string, RelEntry>();

    const elements: Array<ParsedSlideElement> = [];
    const slideWarnings: Array<PptxFidelityWarning> = [];
    const cSld = xmlChild(slideDoc, "cSld");
    const spTree = cSld !== undefined ? xmlChild(cSld, "spTree") : undefined;
    if (spTree !== undefined) {
      await parseSlideTree(
        spTree,
        slideIndex,
        slidePath,
        slideRels,
        zip,
        slideWidthEmu,
        slideHeightEmu,
        elements,
        slideWarnings,
        imageBudget,
        0,
      );
    }

    detectRelationshipWarnings(slideIndex, slideRels, slideWarnings);

    const titleElement = elements.find(
      (el): el is Extract<ParsedSlideElement, { readonly kind: "text" }> =>
        el.kind === "text" && el.role === "title",
    );
    const firstTextElement = elements.find(
      (el): el is Extract<ParsedSlideElement, { readonly kind: "text" }> => el.kind === "text",
    );
    const titleSource = titleElement ?? firstTextElement;
    const title =
      titleSource !== undefined
        ? titleSource.paragraphs[0]?.runs
            .map((r) => r.text)
            .join("")
            .trim()
            .slice(0, 120) || `Slide ${slideIndex}`
        : `Slide ${slideIndex}`;

    const notes = await extractNotesText(slidePath, slideRels, zip);

    slides.push({
      index: slideIndex,
      title,
      elements,
      notes,
      warnings: slideWarnings,
    });
    deckWarnings.push(...slideWarnings);
  }

  if (slides.length === 0) {
    throw new OfficeParseError("unsupported_format", "Presentation contains no readable slides.");
  }

  return { aspectRatio, slides, warnings: deckWarnings, truncated: imageBudget.truncated };
};
