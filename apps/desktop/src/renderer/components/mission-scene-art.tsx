import type { StudioProvider } from "@zeke/shared";
import type { ReactNode } from "react";
import type { MissionScene } from "../lib/missionScene.ts";
import { StudioProviderIcon } from "./studio/studio-provider-icons.tsx";
import { ZekeMark } from "./zeke-mark.tsx";

/**
 * The scenes `MissionControlScene` shows, drawn on a 1440 × 900 canvas.
 * Mission Control shows the window at a third of its size or so, so
 * everything is very large, and the canvas's middle stays empty: macOS
 * writes the window's name there, but only under the pointer, so each
 * scene is signed in its bottom left, which the pictures leave free.
 *
 * The characters' colours are their own, not theme tokens, on purpose, as
 * the logo's are (`zeke-mark.tsx`). On a light window what is white gets
 * an ink outline, and Honk's beak and legs are ink; on a dark one there
 * is no outline, and they are pale.
 */

const canvas = { width: 1440, height: 900 };
const viewBox = `0 0 ${canvas.width} ${canvas.height}`;

const ink = "#1F2024";
const lilac = "#DAD9F5";
const lilacShade = "#9998BC";
const clay = "#C2603F";
const mint = "#D6E4DC";
const sky = "#D3E4E6";
const periwinkle = "#D8DCF0";
const frog = "#B9E0BE";

const whiteFill = "fill-white stroke-[#1F2024] dark:stroke-none";
const beakFill = "fill-[#1F2024] stroke-[#1F2024] dark:fill-[#F1CDB9] dark:stroke-[#F1CDB9]";
const legStroke = "stroke-[#1F2024] dark:stroke-[#F1CDB9]";
const tuftStroke = "stroke-[#1F2024] dark:stroke-white";

const round = { fill: "none", strokeLinecap: "round", strokeLinejoin: "round" } as const;

/**
 * Two layers of the same canvas, each as large as fits the window whole:
 * the words keep to its top left and the character to its bottom right, so
 * a wide or a tall window only moves them apart and never cuts the words.
 */
export function MissionSceneArt({ scene }: { readonly scene: MissionScene }) {
  return (
    <>
      <svg
        viewBox={viewBox}
        preserveAspectRatio="xMaxYMax meet"
        className="absolute inset-0 size-full overflow-visible"
      >
        <Picture scene={scene} />
      </svg>
      <svg
        viewBox={viewBox}
        preserveAspectRatio="xMinYMin meet"
        className="absolute inset-0 size-full font-sans"
      >
        <Words scene={scene} />
      </svg>
    </>
  );
}

/**
 * Which app this is: the logo and the name, as large as the headline and
 * always in the window's bottom left, with a scene or without one.
 */
export function MissionSignature() {
  return (
    <svg
      viewBox={viewBox}
      preserveAspectRatio="xMinYMax meet"
      className="absolute inset-0 size-full font-sans"
    >
      <svg x={headlineLeft} y={704} width={128} height={128}>
        <ZekeMark className="size-full" />
      </svg>
      <text
        x={248}
        y={817}
        fontSize={headlineSize}
        fontWeight={600}
        letterSpacing="-0.066em"
        className="fill-foreground"
      >
        Zeke
      </text>
    </svg>
  );
}

const headlineSize = 136;
const headlineLeft = 92;
/** About how wide a letter of the headline is, tracking included, for its size. */
const letterWidth = 0.56;

/** The headline's size: smaller only for an agent's name too long for the canvas. */
const sizeFor = (lines: ReadonlyArray<string>) =>
  Math.min(
    headlineSize,
    (canvas.width - 2 * headlineLeft) /
      (letterWidth * Math.max(1, ...lines.map((line) => line.length))),
  );

function Words({ scene: { headline, detail } }: { readonly scene: MissionScene }) {
  const size = sizeFor(headline);
  const lastLine = 196 + (headline.length - 1) * 122;
  return (
    <>
      {headline.map((line, index) => (
        <text
          key={line}
          x={headlineLeft}
          y={196 + index * 122}
          fontSize={size}
          fontWeight={600}
          letterSpacing="-0.066em"
          className="fill-foreground"
        >
          {line}
        </text>
      ))}
      {detail === null ? null : (
        <text
          x={98}
          y={lastLine + 70}
          fontSize={42}
          fontWeight={500}
          letterSpacing="-0.024em"
          className="fill-muted-foreground"
        >
          {detail}
        </text>
      )}
    </>
  );
}

function Picture({ scene: { kind, providers } }: { readonly scene: MissionScene }) {
  switch (kind) {
    case "waiting":
      return (
        <>
          <Dash d="M250 580C350 500 500 690 690 624" />
          {providers
            .slice(0, 2)
            .map((provider, index) =>
              index === 0 ? (
                <AgentMark key={provider} provider={provider} x={170} y={580} r={68} />
              ) : (
                <AgentMark key={provider} provider={provider} x={340} y={580} r={52} />
              ),
            )}
          <g transform="translate(650 330) scale(2.14)">
            <HonkWithRing />
          </g>
        </>
      );
    case "mention":
      return (
        <>
          <Dash d="M190 580C340 480 700 500 968 530" />
          <Dash d="M560 610C690 560 820 550 968 556" />
          <Dash d="M1390 330C1370 420 1330 470 1300 520" />
          <Tile x={160} y={590} fill={mint} turn={-8}>
            @
          </Tile>
          <Bubble x={500} y={584} />
          <Bubble x={550} y={614} fill={periwinkle} flipped />
          <Tile x={1372} y={300} fill={sky} turn={10}>
            #
          </Tile>
          <g transform="translate(550 262) scale(2.88)">
            <EchoListening />
          </g>
        </>
      );
    case "replies":
      return (
        <>
          {/* Starts far to the left, so that a wide window does not show its end. */}
          <path
            {...round}
            d="M-2400 560C-1700 340 -700 720 -20 560C140 450 250 650 430 600S570 490 690 650 760 800 800 700"
            stroke={lilacShade}
            strokeWidth={13}
          />
          <Bubble x={200} y={540} />
          <Bubble x={470} y={594} fill={periwinkle} flipped />
          <Bubble x={690} y={690} fill={sky} />
          <g transform="translate(500 352) scale(2.05)">
            <HonkTangled />
          </g>
        </>
      );
    case "working":
      return (
        <>
          <Dash d="M150 590C330 480 480 700 660 610S860 520 930 640" />
          {providers.slice(0, 3).map((provider, index) => {
            const { x, y } = workingPlaces[index] ?? workingPlaces[0];
            return <AgentMark key={provider} provider={provider} x={x} y={y} r={52} />;
          })}
          <Bug x={610} y={586} scale={1.7} />
          <Bug x={752} y={540} scale={1.4} />
          <Bug x={716} y={762} scale={1.5} />
          <g transform="translate(528 270) scale(2.46)">
            <Byte />
          </g>
        </>
      );
    case "quiet":
      return (
        <>
          <circle cx={1290} cy={176} r={62} fill="none" stroke={clay} strokeWidth={24} />
          <Snore x={1006} y={470} size={58} />
          <Snore x={1064} y={398} size={78} />
          <Snore x={1140} y={304} size={106} />
          <g transform="translate(560 262) scale(2.8)">
            <EchoAsleep />
          </g>
        </>
      );
  }
  return kind satisfies never;
}

const workingPlaces = [
  { x: 144, y: 584 },
  { x: 316, y: 566 },
  { x: 488, y: 616 },
] as const;

function Dash({ d }: { readonly d: string }) {
  return (
    <path
      {...round}
      d={d}
      strokeWidth={3.5}
      strokeDasharray="15 13"
      className="stroke-control-border"
    />
  );
}

interface Place {
  readonly x: number;
  readonly y: number;
}

function AgentMark({
  provider,
  x,
  y,
  r,
}: Place & { readonly provider: StudioProvider; readonly r: number }) {
  return (
    <>
      <circle
        cx={x}
        cy={y}
        r={r}
        strokeWidth={3}
        className="fill-card-fill stroke-control-border"
      />
      <svg x={x - r * 0.52} y={y - r * 0.52} width={r * 1.04} height={r * 1.04}>
        <StudioProviderIcon provider={provider} className="size-full" />
      </svg>
    </>
  );
}

function Tile({
  x,
  y,
  fill,
  turn,
  children,
}: Place & { readonly fill: string; readonly turn: number; readonly children: ReactNode }) {
  return (
    <g transform={`rotate(${turn} ${x} ${y})`}>
      <rect x={x - 52} y={y - 52} width={104} height={104} rx={30} fill={fill} />
      <text
        x={x}
        y={y + 20}
        fontSize={58}
        fontWeight={600}
        textAnchor="middle"
        fill={ink}
        className="font-sans"
      >
        {children}
      </text>
    </g>
  );
}

/** A speech bubble: white, or in `fill`; `flipped` puts its tail on the right. */
function Bubble({
  x,
  y,
  fill,
  flipped = false,
}: Place & { readonly fill?: string; readonly flipped?: boolean }) {
  return (
    <path
      transform={`translate(${x} ${y}) scale(${flipped ? -1 : 1} 1)`}
      d="M-66 -44Q-66 -58 -52 -58H52Q66 -58 66 -44V22Q66 36 52 36H-18L-46 62V36H-52Q-66 36 -66 22Z"
      strokeWidth={6}
      strokeLinejoin="round"
      {...(fill === undefined ? { className: whiteFill } : { fill })}
    />
  );
}

function Bug({ x, y, scale }: Place & { readonly scale: number }) {
  return (
    <path
      transform={`translate(${x} ${y}) scale(${scale})`}
      d="M9 9h27v27H9zM0 0h9v9H0zM36 0h9v9h-9zM0 18h45v6H0z"
      className="fill-muted-foreground"
    />
  );
}

function Snore({ x, y, size }: Place & { readonly size: number }) {
  return (
    <text
      x={x}
      y={y}
      fontSize={size}
      fontWeight={600}
      className="fill-[#9998BC] font-sans dark:fill-[#DAD9F5]"
    >
      z
    </text>
  );
}

function EchoListening() {
  return (
    <>
      <path
        d="M121 175C100 95 133 48 166 110L185 147H217L236 110C269 48 302 95 281 175C315 218 282 255 201 250C120 255 87 218 121 175Z"
        fill={lilac}
      />
      <path
        {...round}
        d="M141 142Q133 104 147 96M261 142Q269 104 255 96"
        stroke={lilacShade}
        strokeWidth={7}
      />
      <ellipse cx={172} cy={186} rx={8} ry={15} fill={ink} />
      <ellipse cx={231} cy={186} rx={8} ry={15} fill={ink} />
      <path {...round} d="M193 205q8 10 16 0" stroke={ink} strokeWidth={4.5} />
    </>
  );
}

function EchoAsleep() {
  return (
    <>
      <path
        d="M121 175C100 95 133 48 166 110L185 147L219 145Q258 70 291 123Q303 144 278 178C313 235 261 253 202 250C120 255 87 218 121 175Z"
        fill={lilac}
      />
      <path {...round} d="M232 149Q261 108 274 151" stroke={lilacShade} strokeWidth={7} />
      <path {...round} d="M150 188q13 12 26 0M214 188q13 12 26 0" stroke={ink} strokeWidth={5} />
      <path {...round} d="M191 206q6 6 12 0" stroke={ink} strokeWidth={4} />
    </>
  );
}

function HonkWithRing() {
  return (
    <g transform="matrix(-1 0 0 1 400 0)">
      <path
        {...round}
        d="M157 213L157 255 183 255M217 213L217 255 243 255"
        strokeWidth={10}
        className={legStroke}
      />
      <path
        d="M71 139Q102 157 156 142Q194 131 198 92C201 24 289 27 297 83Q301 116 268 131C249 147 282 229 188 232Q105 235 71 139Z"
        strokeWidth={6}
        strokeLinejoin="round"
        className={whiteFill}
      />
      <path {...round} d="M218 38L207 24M230 32L225 14" strokeWidth={6} className={tuftStroke} />
      <path {...round} d="M127 171Q152 203 199 169M176 193L195 184" stroke={ink} strokeWidth={6} />
      <ellipse cx={265} cy={81} rx={5} ry={8} fill={ink} />
      <circle cx={332} cy={132} r={37} fill="none" stroke={clay} strokeWidth={13} />
      <path
        d="M293 82Q320 95 345 92Q348 113 290 106Q282 94 293 82Z"
        strokeWidth={6}
        strokeLinejoin="round"
        className={beakFill}
      />
    </g>
  );
}

function HonkTangled() {
  return (
    <>
      <path
        {...round}
        d="M183 199L144 267 117 257M272 206L324 253 348 235"
        strokeWidth={9}
        className={legStroke}
      />
      <path
        d="M94 119Q180 164 210 103C196 37 282 9 310 68Q326 104 285 129C322 152 335 240 239 251Q144 265 94 119Z"
        strokeWidth={6}
        strokeLinejoin="round"
        className={whiteFill}
      />
      <path
        d="M304 70L372 48Q385 59 316 88L354 117Q344 131 293 101Z"
        className="fill-[#1F2024] dark:fill-[#F1CDB9]"
      />
      <ellipse cx={275} cy={74} rx={15} ry={18} fill="#FFFFFF" stroke={ink} strokeWidth={5} />
      <circle cx={280} cy={72} r={5} fill={ink} />
      <path {...round} d="M240 32L226 16M250 28L246 8" strokeWidth={6} className={tuftStroke} />
      <path
        {...round}
        d="M123 161C62 172 153 278 303 189S350 136 272 144C18 174 171 297 315 218S302 87 188 142S196 274 313 246C454 215 392 279 371 252S432 202 452 228M110 145Q140 243 318 162M165 226Q255 298 316 142"
        stroke={lilacShade}
        strokeWidth={7}
      />
    </>
  );
}

function Byte() {
  return (
    <>
      <path
        d="M120 228V180H132V120H144V84H156V72H204V84H216V108H264V84H276V72H324V84H336V120H348V180H360V228H336V240H144V228Z"
        fill={frog}
      />
      <path d="M156 96h48v48h-48zM276 96h48v48h-48z" fill="#FFFFFF" />
      <path
        d="M156 108h24v24h-24zM276 108h24v24h-24zM192 168h96v12h-96zM180 156h12v12h-12zM288 156h12v12h-12z"
        fill={ink}
      />
      <path d="M180 228V204H204V192H276V204H300V228Z" fill="#E6F6E6" />
      <path d="M120 240h72v12h-72zM288 240h72v12h-72z" fill={frog} />
    </>
  );
}
