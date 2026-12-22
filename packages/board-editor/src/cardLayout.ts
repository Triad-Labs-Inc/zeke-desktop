import type { WhiteboardLook } from "@zeke/shared/whiteboard";
import type { BoardTheme, BoardThemeName } from "./boardTheme.ts";
import { chartMarks } from "./cardChart.ts";
import type { BoardCardBody, BoardCardCell, BoardCardContent, BoardCardPicture } from "./cards.ts";
import type { Bounds } from "./geometry.ts";
import { bodyFonts, type BoardFont, type MeasureText, oneLine } from "./textLayout.ts";
import { wrapText } from "./textWrap.ts";

/** One line of a card: `y` is its baseline, `width` what it is cut to. */
export interface CardText {
  readonly text: string;
  readonly x: number;
  readonly y: number;
  readonly size: number;
  readonly weight: number;
  readonly color: string;
  readonly align: "left" | "center" | "right";
  readonly width?: number;
}

export interface CardShape {
  /** SVG path data, in the card's own units unless `place` moves it. */
  readonly path: string;
  readonly fill?: string;
  readonly stroke?: string;
  readonly width?: number;
  readonly alpha?: number;
  readonly place?: { readonly x: number; readonly y: number; readonly scale: number };
}

/** Everything drawn inside a card's outline, from its top left corner. */
export interface CardLayout {
  readonly texts: ReadonlyArray<CardText>;
  readonly shapes: ReadonlyArray<CardShape>;
  readonly picture: (Bounds & { readonly picture: BoardCardPicture }) | null;
}

const padding = 17;
const titleSize = 15;
const quietSize = 13.5;
const textSize = 15;
const textLine = 22;
const cellSize = 13;
const cellLine = 26;
/** Under the title, in a card tall enough for more. */
const bodyTop = 46;
/** Longer text is never shown in full, whatever the card's size. */
const longestText = 4_000;

export const cardFont = (look: WhiteboardLook, weight: number): BoardFont => ({
  ...bodyFonts[look],
  weight,
});

interface Drawing {
  readonly look: WhiteboardLook;
  readonly theme: BoardTheme;
  readonly themeName: BoardThemeName;
  readonly measure: MeasureText;
}

type Drawn = Omit<CardLayout, "picture"> & Partial<Pick<CardLayout, "picture">>;

const nothing: Drawn = { texts: [], shapes: [] };

const widthOf = ({ look, measure }: Drawing, text: string, size: number, weight: number) =>
  measure(text, cardFont(look, weight), size) * size;

const textBody = (text: string, area: Bounds, drawing: Drawing): Drawn => {
  const { look, measure, theme } = drawing;
  const width = area.right - area.left;
  const room = Math.floor((area.bottom - area.top + 4) / textLine);
  if (room < 1) return nothing;
  const font = cardFont(look, 400);
  const shown = text
    .slice(0, longestText)
    .replaceAll(/\n{2,}/g, "\n")
    .trim();
  const lines = wrapText(shown, width / textSize, (part) => measure(part, font, textSize));
  const cut = lines.slice(0, room);
  const last = cut.at(-1);
  if (last !== undefined && lines.length > room) {
    cut[room - 1] = oneLine(`${last} ${lines[room]!}`, width, textSize, font, measure);
  }
  return {
    shapes: [],
    texts: cut.map((line, index) => ({
      text: line,
      x: area.left,
      y: area.top + 15 + index * textLine,
      size: textSize,
      weight: 400,
      color: theme.texts.ink,
      align: "left",
    })),
  };
};

/** A number to be read from across the room: one cell, or one with its words beside it. */
const figureOf = (
  rows: ReadonlyArray<ReadonlyArray<BoardCardCell>>,
): { readonly value: string; readonly words: string } | null => {
  const cells = rows.flat();
  if (cells.length > 2) return null;
  const numbers = cells.filter(({ isNumber }) => isNumber);
  const [value] = numbers;
  const words = cells.find((cell) => cell !== value)?.text ?? "";
  return numbers.length === 1 && value !== undefined ? { value: value.text, words } : null;
};

const figureBody = (
  { value, words }: { readonly value: string; readonly words: string },
  area: Bounds,
  drawing: Drawing,
  color: string,
): Drawn => {
  const { theme } = drawing;
  const [width, height] = [area.right - area.left, area.bottom - area.top];
  const wordsHeight = words === "" ? 0 : 26;
  const size = Math.min(
    64,
    (height - wordsHeight) * 0.85,
    width / Math.max(0.1, widthOf(drawing, value, 1, 700)),
  );
  if (size < 10) return nothing;
  const baseline = area.top + (height - size - wordsHeight) / 2 + size * 0.86;
  const texts: Array<CardText> = [
    {
      text: value,
      x: area.left,
      y: baseline,
      size,
      weight: 700,
      color,
      align: "left",
    },
  ];
  if (words !== "") {
    texts.push({
      text: words,
      x: area.left,
      y: baseline + 26,
      size: textSize,
      weight: 400,
      color: theme.texts.ink,
      align: "left",
      width,
    });
  }
  return { shapes: [], texts };
};

/** How wide each column is: as its widest cell asks, shared out over the card. */
const columnWidths = (
  rows: ReadonlyArray<ReadonlyArray<BoardCardCell>>,
  width: number,
  drawing: Drawing,
): ReadonlyArray<number> => {
  const count = Math.max(0, ...rows.map((row) => row.length));
  const wanted = Array.from({ length: count }, (_, column) =>
    Math.max(
      28,
      ...rows.map((row) => {
        const cell = row[column];
        const text = cell === undefined ? "" : cell.text.slice(0, 40);
        return widthOf(drawing, text, cellSize, cell?.bold === true ? 600 : 400) + 20;
      }),
    ),
  ).map((each) => Math.min(each, width * 0.6));
  let shown = 0;
  let used = 0;
  while (shown < count && (shown === 0 || used + wanted[shown]! <= width + 1)) {
    used += wanted[shown]!;
    shown += 1;
  }
  const columns = wanted.slice(0, shown);
  const spare = Math.max(0, width - used) / shown;
  return columns.map((each) => each + spare);
};

const cellsBody = (
  rows: ReadonlyArray<ReadonlyArray<BoardCardCell>>,
  area: Bounds,
  drawing: Drawing,
): Drawn => {
  const { theme } = drawing;
  const shown = rows.slice(0, Math.floor((area.bottom - area.top) / cellLine));
  if (shown.length === 0) return nothing;
  const columns = columnWidths(shown, area.right - area.left, drawing);
  const texts: Array<CardText> = [];
  const shapes: Array<CardShape> = [];
  const [first, second] = shown;
  const isHeading =
    second !== undefined &&
    first!.some(({ bold }) => bold) &&
    first!.every(({ isNumber }) => !isNumber);
  if (isHeading) {
    shapes.push({
      path: `M${area.left} ${area.top}H${area.right}v${cellLine}H${area.left}z`,
      fill: theme.lockedFill,
    });
  }
  let lines = "";
  shown.forEach((row, index) => {
    const top = area.top + index * cellLine;
    if (index > 0) lines += `M${area.left} ${top}H${area.right}`;
    let left = area.left;
    columns.forEach((width, column) => {
      const cell = row[column];
      if (cell !== undefined && cell.text !== "") {
        texts.push({
          text: cell.text,
          x:
            cell.align === "right"
              ? left + width - 8
              : cell.align === "center"
                ? left + width / 2
                : left + 8,
          y: top + 17.5,
          size: cellSize,
          weight: cell.bold ? 600 : 400,
          color: theme.texts.ink,
          align: cell.align,
          width: width - 14,
        });
      }
      left += width;
    });
  });
  const bottom = area.top + shown.length * cellLine;
  shapes.push({
    path: `${lines}M${area.left} ${area.top}H${area.right}V${bottom}H${area.left}z`,
    stroke: theme.cardOutline,
    width: 1,
  });
  return { texts, shapes };
};

const pictureBody = (picture: BoardCardPicture, area: Bounds, { theme }: Drawing): Drawn => {
  const [width, height] = [area.right - area.left, area.bottom - area.top];
  if (width < 16 || height < 9) return nothing;
  const scale = Math.min(width / picture.width, height / picture.height);
  const [w, h] = [picture.width * scale, picture.height * scale];
  const [left, top] = [area.left + (width - w) / 2, area.top + (height - h) / 2];
  return {
    texts: [],
    shapes: [{ path: `M${left} ${top}h${w}v${h}h${-w}z`, stroke: theme.cardOutline, width: 1 }],
    picture: { left, top, right: left + w, bottom: top + h, picture },
  };
};

const chartBody = (
  body: Extract<BoardCardBody, { kind: "chart" }>,
  title: string,
  area: Bounds,
  drawing: Drawing,
): Drawn => {
  const { chart } = body;
  const { theme, themeName } = drawing;
  const own = chart.title === undefined || chart.title.trim() === title.trim() ? "" : chart.title;
  const words = (chart.subtitle ?? "").trim() || own.trim();
  const wordsHeight = words !== "" && area.bottom - area.top > 90 ? 30 : 0;
  const plot = { ...area, bottom: area.bottom - wordsHeight };
  const marks = chartMarks(chart, plot, theme, themeName);
  if (wordsHeight === 0) return marks;
  const line = area.bottom - wordsHeight + 6;
  return {
    shapes: marks.shapes,
    texts: [
      ...marks.texts,
      {
        text: words,
        x: area.left,
        y: line + 19,
        size: 14.5,
        weight: 400,
        color: theme.texts.ink,
        align: "left",
        width: area.right - area.left,
      },
    ],
  };
};

/** Bars where the text will be. */
export const placeholderBars = (
  { left, top, right, bottom }: Bounds,
  theme: BoardTheme,
): ReadonlyArray<CardShape> =>
  [0.85, 0.7, 0.8, 0.45].flatMap((share, index) => {
    const y = top + 4 + index * 20;
    const width = (right - left) * share;
    return y + 8 > bottom || width < 8
      ? []
      : [{ path: `M${left} ${y}h${width}v8h${-width}z`, fill: theme.placeholder }];
  });

const bodyOf = (content: BoardCardContent, area: Bounds, drawing: Drawing): Drawn => {
  const { body, title, footer } = content;
  const { theme } = drawing;
  const figureColor =
    footer?.isNew === true
      ? theme.newText
      : footer?.isPast === true
        ? theme.mutedText
        : theme.texts.ink;
  switch (body.kind) {
    case "text":
      return textBody(body.text, area, drawing);
    case "cells": {
      const figure = figureOf(body.rows);
      return figure === null
        ? cellsBody(body.rows, area, drawing)
        : figureBody(figure, area, drawing, figureColor);
    }
    case "chart":
      return chartBody(body, title, area, drawing);
    case "picture":
      return pictureBody(body.picture, area, drawing);
    case "loading":
      return { texts: [], shapes: placeholderBars(area, drawing.theme) };
    default: {
      const quiet = { size: quietSize, weight: 400, color: drawing.theme.mutedText } as const;
      return area.bottom - area.top < 16
        ? nothing
        : {
            shapes: [],
            texts: [
              {
                ...quiet,
                text: body.text,
                x: area.left,
                y: area.top + 14,
                align: "left",
                width: area.right - area.left,
              },
            ],
          };
    }
  }
};

/** Lays out a card the person may see, `width` by `height` in board units. */
export const cardLayout = (
  content: BoardCardContent,
  width: number,
  height: number,
  drawing: Drawing,
): CardLayout => {
  const { theme } = drawing;
  const { title, place, footer } = content;
  const inner = width - 2 * padding;
  const texts: Array<CardText> = [];
  const placeWidth = Math.min(inner * 0.45, widthOf(drawing, place, quietSize, 400) + 1);
  const isTitled = height >= 30 && inner >= 20;
  if (isTitled) {
    const hasPlace = placeWidth < inner - 60;
    texts.push({
      text: title,
      x: padding,
      y: 31,
      size: titleSize,
      weight: 600,
      color: theme.texts.ink,
      align: "left",
      width: inner - (hasPlace ? placeWidth + 12 : 0),
    });
    if (hasPlace) {
      texts.push({
        text: place,
        x: width - padding,
        y: 31,
        size: quietSize,
        weight: 400,
        color: theme.mutedText,
        align: "right",
        width: placeWidth,
      });
    }
  }
  const isFooted = footer !== null && height >= 100 && inner >= 80;
  if (isFooted) {
    texts.push({
      text: footer.text,
      x: padding,
      y: height - 16,
      size: quietSize,
      weight: footer.isNew ? 500 : 400,
      color: footer.isNew ? theme.newText : theme.mutedText,
      align: "left",
      width: inner,
    });
  }
  const area = {
    left: padding,
    top: bodyTop,
    right: width - padding,
    bottom: height - (isFooted ? 40 : 12),
  };
  const drawn = isTitled ? bodyOf(content, area, drawing) : nothing;
  return {
    texts: [...texts, ...drawn.texts],
    shapes: drawn.shapes,
    picture: drawn.picture ?? null,
  };
};
