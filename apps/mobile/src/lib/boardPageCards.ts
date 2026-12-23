import type { BoardCard, BoardCardBody } from "@zeke/board-editor/cardContents";
import { keyOf, partKeyOf, partOf, sourceOf } from "@zeke/board-editor/cardContents";
import { readWhiteboardCardTarget, type WhiteboardCardTarget } from "@zeke/shared/whiteboard";
import type { BoardCardSlide } from "./boardCardParts.ts";
import { type Fields, fieldsOfValue, isImageDataUrl } from "./docMediaModel.ts";

/**
 * A whiteboard's cards as they cross to its page: only what is drawn of
 * those near the screen now. Plain ES2022, for both sides
 * (`boardBridge.ts`).
 */

/** The most cards the page tells the screen of at once, as many as are kept up to date (`maxNear`). */
export const maxPageCards = 200;

/** What a card shows; its slide still as what it is drawn from. */
export type PageCardBody = BoardCardBody<BoardCardSlide>;

/** A card for the page. With no `body` it draws the one it has: a slide with its pictures is large. */
export type PageCard =
  | Exclude<BoardCard<BoardCardSlide>, { readonly status: "ready" }>
  | {
      readonly status: "ready";
      readonly content: Omit<
        Extract<BoardCard<BoardCardSlide>, { readonly status: "ready" }>["content"],
        "body"
      > & { readonly body: PageCardBody | null };
    };

export interface PageCardChange {
  readonly target: WhiteboardCardTarget;
  readonly card: PageCard;
}

/** Cards that show the same of one document or message share it. */
export const pageCardKeyOf = (target: WhiteboardCardTarget): string =>
  `${keyOf(sourceOf(target))} ${partKeyOf(partOf(target))}`;

export const readCardTargets = (
  value: unknown,
): ReadonlyArray<WhiteboardCardTarget> | undefined => {
  if (!Array.isArray(value) || value.length > maxPageCards) return undefined;
  const targets: Array<WhiteboardCardTarget> = [];
  for (const each of value) {
    const target = readWhiteboardCardTarget(each);
    if (target === null) return undefined;
    targets.push(target);
  }
  return targets;
};

const isRows = (value: unknown): value is Extract<PageCardBody, { kind: "cells" }>["rows"] =>
  Array.isArray(value) &&
  value.every(
    (row) =>
      Array.isArray(row) &&
      row.every((cell) => {
        const field = fieldsOfValue(cell);
        const align = field?.("align");
        return (
          typeof field?.("text") === "string" &&
          (align === "left" || align === "center" || align === "right") &&
          typeof field("bold") === "boolean" &&
          typeof field("isNumber") === "boolean"
        );
      }),
  );

const isChart = (value: unknown): value is Extract<PageCardBody, { kind: "chart" }>["chart"] => {
  const field = fieldsOfValue(value);
  return Array.isArray(field?.("categories")) && Array.isArray(field?.("series"));
};

const isSlide = (value: unknown): value is BoardCardSlide => {
  const field = fieldsOfValue(value);
  const slide = fieldsOfValue(field?.("slide"));
  const pictures = field?.("pictures");
  return (
    Array.isArray(slide?.("elements")) &&
    // Speaker notes are never drawn, so none may be here.
    slide?.("notes") === undefined &&
    fieldsOfValue(field?.("theme")) !== undefined &&
    typeof field?.("number") === "number" &&
    typeof pictures === "object" &&
    pictures !== null &&
    Object.values(pictures).every(isImageDataUrl)
  );
};

const readBody = (field: Fields | undefined): PageCardBody | undefined => {
  const kind = field?.("kind");
  switch (kind) {
    case "loading":
      return { kind };
    case "text":
    case "note": {
      const text = field?.("text");
      return typeof text === "string" ? { kind, text } : undefined;
    }
    case "cells": {
      const rows = field?.("rows");
      return isRows(rows) ? { kind, rows } : undefined;
    }
    case "chart": {
      const chart = field?.("chart");
      return isChart(chart) ? { kind, chart } : undefined;
    }
    case "picture": {
      const picture = field?.("picture");
      return isSlide(picture) ? { kind, picture } : undefined;
    }
    default:
      return undefined;
  }
};

const readCard = (value: unknown): PageCard | undefined => {
  const field = fieldsOfValue(value);
  const status = field?.("status");
  if (status === "loading" || status === "locked" || status === "failed") return { status };
  if (status !== "ready") return undefined;
  const content = fieldsOfValue(field?.("content"));
  const [title, place, label] = [content?.("title"), content?.("place"), content?.("label")];
  const footerValue = content?.("footer");
  const footerField = fieldsOfValue(footerValue);
  const [text, isNew] = [footerField?.("text"), footerField?.("isNew")];
  const footer =
    footerValue === null
      ? null
      : typeof text === "string" && typeof isNew === "boolean"
        ? { text, isNew }
        : undefined;
  const bodyValue = content?.("body");
  const body = bodyValue === null ? null : readBody(fieldsOfValue(bodyValue));
  return typeof title === "string" &&
    typeof place === "string" &&
    typeof label === "string" &&
    footer !== undefined &&
    body !== undefined
    ? { status, content: { title, place, label, footer, body } }
    : undefined;
};

export const readPageCards = (value: unknown): ReadonlyArray<PageCardChange> | undefined => {
  if (!Array.isArray(value) || value.length > maxPageCards) return undefined;
  const cards: Array<PageCardChange> = [];
  for (const each of value) {
    const field = fieldsOfValue(each);
    const target = readWhiteboardCardTarget(field?.("target"));
    const card = readCard(field?.("card"));
    if (target === null || card === undefined) return undefined;
    cards.push({ target, card });
  }
  return cards;
};
