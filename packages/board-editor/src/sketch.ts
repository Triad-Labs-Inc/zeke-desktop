import type { WhiteboardShape } from "@zeke/shared/whiteboard";
import { type ArrowCurve, arrowHeadAngle, arrowHeading, arrowHeadLength } from "./arrowCurve.ts";

/**
 * The outlines of both looks, as SVG path data. A Sketchy outline wobbles
 * by numbers drawn from its item's id alone, so it is the same at every
 * redraw, on every screen and at every size.
 */

/** Numbers from -1 to 1, always the same ones for `id`: FNV-1a over it, then mulberry32. */
export const wobbleOf = (id: string): (() => number) => {
  let state = 0x811c9dc5;
  for (let index = 0; index < id.length; index += 1) {
    state = Math.imul(state ^ id.charCodeAt(index), 0x01000193) >>> 0;
  }
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return (((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296) * 2 - 1;
  };
};

/** How far a sticky leans, in radians: a little, and always the same way. */
export const stickyTilt = (id: string): number => wobbleOf(id)() * 0.022;

/** How far a sketched corner or line strays, in board units. */
const stray = 2;

const text = (value: number) => value.toFixed(2);
const pair = (x: number, y: number) => `${text(x)} ${text(y)}`;

type Point = readonly [x: number, y: number];

const cornersOf = (shape: WhiteboardShape, width: number, height: number): ReadonlyArray<Point> =>
  shape === "diamond"
    ? [
        [width / 2, 0],
        [width, height / 2],
        [width / 2, height],
        [0, height / 2],
      ]
    : [
        [0, 0],
        [width, 0],
        [width, height],
        [0, height],
      ];

const ellipsePath = (width: number, height: number) => {
  const [rx, ry] = [width / 2, height / 2];
  return `M0 ${text(ry)}A${pair(rx, ry)} 0 1 1 ${pair(width, ry)}A${pair(rx, ry)} 0 1 1 0 ${text(ry)}Z`;
};

export const cleanOutline = (
  shape: WhiteboardShape,
  width: number,
  height: number,
  radius: number,
): string => {
  if (shape === "ellipse") return ellipsePath(width, height);
  if (shape === "diamond") {
    const corners = cornersOf(shape, width, height).map(([x, y]) => pair(x, y));
    return `M${corners.join("L")}Z`;
  }
  const r = Math.max(0, Math.min(radius, width / 2, height / 2));
  const arc = (x: number, y: number) => `A${pair(r, r)} 0 0 1 ${pair(x, y)}`;
  return (
    `M${pair(r, 0)}H${text(width - r)}${arc(width, r)}V${text(height - r)}${arc(width - r, height)}` +
    `H${text(r)}${arc(0, height - r)}V${text(r)}${arc(r, 0)}Z`
  );
};

const between = (a: Point, b: Point) => pair((a[0] + b[0]) / 2, (a[1] + b[1]) / 2);

const wobblyEllipse = (width: number, height: number, wobble: () => number) => {
  const count = 9;
  const turned = wobble();
  const points = Array.from({ length: count }, (_, index): Point => {
    const angle = turned + (index / count) * 2 * Math.PI;
    const reach = 1 + wobble() * 0.035;
    return [
      width / 2 + (Math.cos(angle) * width * reach) / 2,
      height / 2 + (Math.sin(angle) * height * reach) / 2,
    ];
  });
  // Curves between the middles of the sides, each pulled to a corner. The corners stand out
  // by what that cuts off, so the ellipse keeps its size.
  const out = 1 / ((1 + Math.cos(Math.PI / count) ** 2) / 2);
  const pushed = points.map(([x, y]): Point => [
    width / 2 + (x - width / 2) * out,
    height / 2 + (y - height / 2) * out,
  ]);
  let path = `M${between(pushed[count - 1]!, pushed[0]!)}`;
  pushed.forEach((point, index) => {
    path += `Q${pair(point[0], point[1])} ${between(point, pushed[(index + 1) % count]!)}`;
  });
  return `${path}Z`;
};

const wobblyPolygon = (corners: ReadonlyArray<Point>, wobble: () => number) => {
  const strayed = corners.map(([x, y]): Point => [x + wobble() * stray, y + wobble() * stray]);
  let path = `M${pair(strayed[0]![0], strayed[0]![1])}`;
  strayed.forEach((from, index) => {
    const to = strayed[(index + 1) % strayed.length]!;
    const along = (share: number) =>
      pair(
        from[0] + (to[0] - from[0]) * share + wobble() * stray,
        from[1] + (to[1] - from[1]) * share + wobble() * stray,
      );
    path += `C${along(1 / 3)} ${along(2 / 3)} ${pair(to[0], to[1])}`;
  });
  return `${path}Z`;
};

/** The two pen lines of a sketched outline; the first is also what is filled. */
export const sketchyOutline = (
  shape: WhiteboardShape,
  width: number,
  height: number,
  id: string,
): readonly [first: string, second: string] => {
  const wobble = wobbleOf(id);
  const once = () =>
    shape === "ellipse"
      ? wobblyEllipse(width, height, wobble)
      : wobblyPolygon(cornersOf(shape, width, height), wobble);
  return [once(), once()];
};

const headPath = (curve: ArrowCurve, wobble: () => number) => {
  const heading = arrowHeading(curve);
  const [x, y] = curve.end;
  const side = (angle: number) =>
    pair(
      x - Math.cos(heading + angle) * arrowHeadLength + wobble(),
      y - Math.sin(heading + angle) * arrowHeadLength + wobble(),
    );
  return `M${side(-arrowHeadAngle)}L${pair(x, y)}L${side(arrowHeadAngle)}`;
};

const curvePath = ({ start, control, end }: ArrowCurve) =>
  `M${pair(start[0], start[1])}Q${pair(control[0], control[1])} ${pair(end[0], end[1])}`;

export const cleanArrow = (curve: ArrowCurve): string =>
  `${curvePath(curve)}${headPath(curve, () => 0)}`;

/** The two pen lines of a sketched arrow; its head is in the first. */
export const sketchyArrow = (
  curve: ArrowCurve,
  id: string,
): readonly [first: string, second: string] => {
  const wobble = wobbleOf(id);
  const strayed = ([x, y]: Point, by: number): Point => [x + wobble() * by, y + wobble() * by];
  const once = (): ArrowCurve => ({
    start: strayed(curve.start, 2),
    control: strayed(curve.control, 7),
    end: curve.end,
  });
  return [`${curvePath(once())}${headPath(curve, wobble)}`, curvePath(once())];
};
