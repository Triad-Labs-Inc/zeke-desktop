import type { WhiteboardColor, WhiteboardShape } from "@zeke/shared/whiteboard";

/** What a press on the board does. Commenting is apart: it needs no right to edit. */
export const boardTools = ["select", "sticky", "pen", "shape", "arrow", "text", "frame"] as const;

export type BoardTool = (typeof boardTools)[number] | "comment";

export const toolNames: Readonly<Record<BoardTool, string>> = {
  select: "Select",
  sticky: "Sticky",
  pen: "Pen",
  shape: "Shape",
  arrow: "Arrow",
  text: "Text",
  frame: "Frame",
  comment: "Comment",
};

/** The key that picks each tool, and the picture picker. */
export const toolKeys: Readonly<Record<BoardTool | "picture", string>> = {
  select: "V",
  sticky: "S",
  pen: "P",
  shape: "R",
  arrow: "A",
  text: "T",
  frame: "F",
  comment: "C",
  picture: "I",
};

/** Second keys other whiteboards taught people. */
const otherKeys: ReadonlyMap<string, BoardTool> = new Map([
  ["n", "sticky"],
  ["l", "arrow"],
]);

export const toolForKey = (key: string): BoardTool | null => {
  const pressed = key.toLowerCase();
  return (
    [...boardTools, "comment" as const].find((tool) => toolKeys[tool].toLowerCase() === pressed) ??
    otherKeys.get(pressed) ??
    null
  );
};

export const shapeNames: Readonly<Record<WhiteboardShape, string>> = {
  rect: "Rectangle",
  ellipse: "Ellipse",
  diamond: "Diamond",
};

export const colorNames: Readonly<Record<WhiteboardColor, string>> = {
  yellow: "Yellow",
  pink: "Pink",
  blue: "Blue",
  green: "Green",
  white: "White",
  gray: "Gray",
  clay: "Clay",
  ink: "Ink",
};

export const penColors: ReadonlyArray<WhiteboardColor> = ["ink", "clay", "green", "blue"];
export const penWidths = [3, 5, 11] as const;
export const penWidthNames: Readonly<Record<(typeof penWidths)[number], string>> = {
  3: "Thin",
  5: "Medium",
  11: "Thick",
};

export const fillColors: ReadonlyArray<WhiteboardColor> = [
  "yellow",
  "pink",
  "blue",
  "green",
  "white",
  "gray",
  "clay",
];
export const lineColors: ReadonlyArray<WhiteboardColor> = ["ink", "gray", "clay", "green", "blue"];

export const fontSizes: ReadonlyArray<number> = [14, 18, 24, 32, 48, 72, 96, 144];

export const newItemSizes = {
  sticky: 148,
  shape: [160, 100],
  frame: [480, 320],
} as const;
