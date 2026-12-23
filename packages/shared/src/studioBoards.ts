import type { StudioChartSpec } from "./studioCharts.ts";
import { validateStudioChartSpec } from "./studioCharts.ts";
import type { StudioDocumentEnvelope } from "./studioDocumentContracts.ts";
import { isWellFormedText } from "./wellFormedText.ts";
import { readWhiteboardCardTarget } from "./whiteboard.ts";

/**
 * The body of a Studio whiteboard (`.board.json`): plain JSON a person can
 * read. Pure and Effect-free so the window, preload and Main share one
 * shape; `whiteboardFile.ts` in `@zeke/doc-format` checks it, and turns it
 * into the Yjs document the canvas edits and back.
 *
 * An item has the fields it has in a Space (`whiteboardYjsLayout.ts`), a
 * stroke's points in base64. A picture's `assetId` is one of the envelope's
 * `assets`, a library file of this workspace. An item, field or entry this
 * app does not know stays as it is.
 */

export const studioBoardExtension = ".board.json";

/** The newest format this app writes; a file of a newer one is only shown. */
export const studioBoardVersion = 1;

export type StudioBoardItem = Readonly<Record<string, unknown>> & { readonly id: string };

export interface StudioBoardBody extends Readonly<Record<string, unknown>> {
  readonly version: number;
  readonly look: string;
  /** Sorted by id, so moving one in front of another changes its line alone. */
  readonly items: ReadonlyArray<StudioBoardItem>;
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether `body` has a board's outline; `validateStudioBoardBody` checks the rest. */
const isBoardOutline = (body: unknown): body is StudioBoardBody =>
  isPlainRecord(body) &&
  typeof body["version"] === "number" &&
  typeof body["look"] === "string" &&
  Array.isArray(body["items"]) &&
  body["items"].every((item: unknown) => isPlainRecord(item) && typeof item["id"] === "string");

/** The board of an envelope Main has checked, or `null` when it is not a whiteboard. */
export const extractStudioBoardBodyFromEnvelope = (
  envelope: Pick<StudioDocumentEnvelope, "kind" | "body">,
): StudioBoardBody | null =>
  envelope.kind === "whiteboard" && isBoardOutline(envelope.body) ? envelope.body : null;

/** Whether `filePath` names a Studio whiteboard. */
export const isStudioBoardPath = (filePath: string): boolean =>
  filePath.toLowerCase().endsWith(studioBoardExtension);

/** The one field of a card that holds what it showed when the board was copied. */
export const studioBoardFrozenKey = "frozen";

export interface StudioFrozenCell {
  readonly text: string;
  readonly align: "left" | "center" | "right";
  readonly bold: boolean;
  readonly isNumber: boolean;
}

export type StudioFrozenCardBody =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "cells"; readonly rows: ReadonlyArray<ReadonlyArray<StudioFrozenCell>> }
  | { readonly kind: "chart"; readonly chart: StudioChartSpec }
  /** A slide, drawn: one of the envelope's `assets`. */
  | {
      readonly kind: "picture";
      readonly assetId: string;
      readonly width: number;
      readonly height: number;
    }
  /** A quiet line in place of content, such as for an empty doc. */
  | { readonly kind: "note"; readonly text: string };

/** What a card showed the person who copied the board, on the day they did. */
export interface StudioFrozenCard {
  /** An ISO 8601 instant in UTC. */
  readonly copiedAt: string;
  /** A document's title, or a message's author. */
  readonly title: string;
  /** What it is ("Sheet"), or where a message was written ("# support"). */
  readonly place: string;
  readonly body: StudioFrozenCardBody;
}

export const studioFrozenTitleMaxLength = 1_000;
export const studioFrozenTextMaxLength = 10_000;
export const studioFrozenMaxRows = 100;
export const studioFrozenMaxColumns = 50;
export const studioFrozenCellMaxLength = 1_000;
const frozenPictureMaxSide = 20_000;

const instantPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;

const isTextWithin = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length <= max && isWellFormedText(value);

const readCell = (value: unknown): StudioFrozenCell | null => {
  if (!isPlainRecord(value)) return null;
  const { text, align, bold, isNumber } = value;
  return isTextWithin(text, studioFrozenCellMaxLength) &&
    (align === "left" || align === "center" || align === "right") &&
    typeof bold === "boolean" &&
    typeof isNumber === "boolean"
    ? { text, align, bold, isNumber }
    : null;
};

const isSide = (value: unknown): value is number =>
  typeof value === "number" && value > 0 && value <= frozenPictureMaxSide;

const readFrozenBody = (value: unknown): StudioFrozenCardBody | null => {
  if (!isPlainRecord(value)) return null;
  const { kind, text, rows, chart, assetId, width, height } = value;
  switch (kind) {
    case "text":
    case "note":
      return isTextWithin(text, studioFrozenTextMaxLength) ? { kind, text } : null;
    case "cells": {
      if (!Array.isArray(rows) || rows.length > studioFrozenMaxRows) return null;
      const read: Array<ReadonlyArray<StudioFrozenCell>> = [];
      for (const row of rows as ReadonlyArray<unknown>) {
        if (!Array.isArray(row) || row.length > studioFrozenMaxColumns) return null;
        const cells = (row as ReadonlyArray<unknown>).map(readCell);
        if (!cells.every((cell) => cell !== null)) return null;
        read.push(cells);
      }
      return { kind, rows: read };
    }
    case "chart": {
      const checked = validateStudioChartSpec(chart);
      return checked.ok ? { kind, chart: checked.value } : null;
    }
    case "picture":
      return typeof assetId === "string" && isSide(width) && isSide(height)
        ? { kind, assetId, width, height }
        : null;
    default:
      return null;
  }
};

const frozenBodyKinds: ReadonlySet<unknown> = new Set([
  "text",
  "note",
  "cells",
  "chart",
  "picture",
] satisfies ReadonlyArray<StudioFrozenCardBody["kind"]>);

/** The frozen content `value` holds, or `null` when this app cannot show it. */
export const readStudioFrozenCard = (value: unknown): StudioFrozenCard | null => {
  if (!isPlainRecord(value)) return null;
  const { copiedAt, title, place } = value;
  const body = readFrozenBody(value["body"]);
  return body !== null &&
    typeof copiedAt === "string" &&
    instantPattern.test(copiedAt) &&
    !Number.isNaN(Date.parse(copiedAt)) &&
    isTextWithin(title, studioFrozenTitleMaxLength) &&
    isTextWithin(place, studioFrozenTitleMaxLength)
    ? { copiedAt, title, place, body }
    : null;
};

/** Whether `value` holds a kind of content from a newer app, which is kept and not shown. */
export const isNewerStudioFrozenCard = (value: unknown): boolean =>
  isPlainRecord(value) &&
  isPlainRecord(value["body"]) &&
  typeof value["body"]["kind"] === "string" &&
  !frozenBodyKinds.has(value["body"]["kind"]);

/** The id of the picture an item's frozen content shows, if any. */
const frozenAssetIdOf = (item: StudioBoardItem): unknown => {
  const frozen = item[studioBoardFrozenKey];
  const body = isPlainRecord(frozen) ? frozen["body"] : undefined;
  return isPlainRecord(body) ? body["assetId"] : undefined;
};

/** The asset ids the board's items name, those of items this app cannot show too. */
export const studioBoardAssetIds = (body: StudioBoardBody): ReadonlySet<string> =>
  new Set(
    body.items
      .flatMap((item) => [item["assetId"], frozenAssetIdOf(item)])
      .filter((id): id is string => typeof id === "string"),
  );

/**
 * `body` without anything a copy froze: what a card showed one person must
 * not reach the people of a Space. Every item loses the field, whatever its
 * type, and a card's target keeps only the fields a target has.
 */
export const withoutFrozenCards = (body: StudioBoardBody): StudioBoardBody => ({
  ...body,
  items: body.items.map((item) => {
    const { [studioBoardFrozenKey]: _frozen, ...rest } = item;
    const target = readWhiteboardCardTarget(rest["target"]);
    return target === null ? { ...rest, id: item.id } : { ...rest, id: item.id, target };
  }),
});
