import type { StudioProvider, StudioProviderHealthStatus } from "@zeke/shared";
import { isStudioByokProvider } from "@zeke/shared/studioState";
import { useId } from "react";
import { cn } from "../../lib/utils.ts";

/**
 * Official vector brand marks and calm semantic status indicators for Studio's
 * five local CLI harnesses: Claude Code, Codex, Antigravity, OpenCode, and Pi.
 */
const claudeLogoPath = [
  "m50.228 170.321 50.357-28.257.843-2.463-.843-1.361h-2.462l-8.426-.518-28.775-.778",
  "-24.952-1.037-24.175-1.296-6.092-1.297L0 125.796l.583-3.759 5.12-3.434 7.324.648",
  "16.202 1.101 24.304 1.685 17.629 1.037 26.118 2.722h4.148l.583-1.685-1.426-1.037",
  "-1.101-1.037-25.147-17.045-27.22-18.017-14.258-10.37-7.713-5.25-3.888-4.925",
  "-1.685-10.758 7-7.713 9.397.649 2.398.648 9.527 7.323 20.35 15.75L94.817 91.9",
  "l3.889 3.24 1.555-1.102.195-.777-1.75-2.917-14.453-26.118-15.425-26.572-6.87-11.018",
  "-1.814-6.61c-.648-2.723-1.102-4.991-1.102-7.778l7.972-10.823L71.42 0 82.05 1.426",
  "l4.472 3.888 6.61 15.101 10.694 23.786 16.591 32.34 4.861 9.592 2.592 8.879.973 2.722",
  "h1.685v-1.556l1.36-18.211 2.528-22.36 2.463-28.776.843-8.1 4.018-9.722 7.971-5.25",
  "6.222 2.981 5.12 7.324-.713 4.73-3.046 19.768-5.962 30.98-3.889 20.739h2.268",
  "l2.593-2.593 10.499-13.934 17.628-22.036 7.778-8.749 9.073-9.657 5.833-4.601h11.018",
  "l8.1 12.055-3.628 12.443-11.342 14.388-9.398 12.184-13.48 18.147-8.426 14.518",
  ".778 1.166 2.01-.194 30.46-6.481 16.462-2.982 19.637-3.37 8.88 4.148.971 4.213",
  "-3.5 8.62-20.998 5.184-24.628 4.926-36.682 8.685-.454.324.519.648 16.526 1.555",
  "7.065.389h17.304l32.21 2.398 8.426 5.574 5.055 6.805-.843 5.184-12.962 6.611",
  "-17.498-4.148-40.83-9.721-14-3.5h-1.944v1.167l11.666 11.406 21.387 19.314",
  "26.767 24.887 1.36 6.157-3.434 4.86-3.63-.518-23.526-17.693-9.073-7.972",
  "-20.545-17.304h-1.36v1.814l4.73 6.935 25.017 37.59 1.296 11.536-1.814 3.76",
  "-6.481 2.268-7.13-1.297-14.647-20.544-15.1-23.138-12.185-20.739-1.49.843",
  "-7.194 77.448-3.37 3.953-7.778 2.981-6.48-4.925-3.436-7.972 3.435-15.749",
  "4.148-20.544 3.37-16.333 3.046-20.285 1.815-6.74-.13-.454-1.49.194-15.295 20.999",
  "-23.267 31.433-18.406 19.702-4.407 1.75-7.648-3.954.713-7.064 4.277-6.286",
  "25.47-32.405 15.36-20.092 9.917-11.6-.065-1.686h-.583L44.07 198.125l-12.055 1.555",
  "-5.185-4.86.648-7.972 2.463-2.593 20.35-13.999-.064.065Z",
].join(" ");

const codexLogoPath = [
  "M252.794 108.802C289.191 99.0484 326.265 110.305 351.148 135.135",
  "C385.113 126.072 422.85 134.862 449.492 161.505C476.136 188.149 484.925 225.888 475.862 259.85",
  "V259.854C500.696 284.735 511.95 321.81 502.198 358.207C492.447 394.602 464.161 421.084 430.215 430.217",
  "C421.083 464.162 394.603 492.448 358.206 502.199C321.812 511.951 284.734 500.693 259.852 475.864",
  "C225.887 484.927 188.15 476.137 161.507 449.495C134.864 422.851 126.073 385.111 135.136 351.149",
  "C110.304 326.266 99.0496 289.192 108.801 252.795C118.552 216.4 146.84 189.918 180.784 180.785",
  "C189.917 146.841 216.396 118.553 252.794 108.802Z",
  "M374.292 407.145C374.292 411.271 372.092 415.086 368.517 417.148L283.723 466.102",
  "C302.487 480.585 327.555 486.459 352.217 479.852C386.997 470.532 410.068 439.312 410.555 405.006",
  "V317.717C410.555 315.08 409.125 312.621 406.843 311.303L374.292 292.509V407.145Z",
  "M251.868 415.897C248.296 417.959 243.893 417.959 240.317 415.897L155.526 366.942",
  "C152.366 390.436 159.811 415.08 177.866 433.136H177.863",
  "C203.325 458.594 241.896 462.962 271.85 446.232L347.449 402.586",
  "C349.735 401.268 351.148 398.8 351.148 396.163V358.579L251.868 415.897Z",
  "M368.602 220.628C366.319 219.309 363.474 219.318 361.191 220.637L328.641 239.431",
  "L427.921 296.749C431.496 298.811 433.697 302.627 433.697 306.752V404.661",
  "C455.622 395.654 473.244 376.881 479.851 352.218C489.169 317.442 473.668 281.85 444.201 264.274",
  "L368.602 220.628Z",
  "M177.303 206.34C155.377 215.348 137.756 234.122 131.148 258.783",
  "C121.832 293.561 137.331 329.153 166.799 346.727L242.398 390.373",
  "C244.68 391.692 247.525 391.684 249.807 390.366L282.357 371.572L183.078 314.253",
  "C179.504 312.189 177.303 308.375 177.303 304.251V206.34Z",
  "M259.849 279.145V331.858L305.5 358.213L351.15 331.858V279.145L305.5 252.789L259.849 279.145Z",
  "M327.276 144.9C308.512 130.418 283.445 124.543 258.782 131.15",
  "C224.002 140.471 200.931 171.691 200.445 205.995V293.286",
  "C200.445 295.923 201.875 298.381 204.158 299.7L236.707 318.493V203.856",
  "C236.707 199.731 238.909 195.916 242.483 193.853L327.276 144.9Z",
  "M433.137 177.867C407.675 152.407 369.103 148.038 339.149 164.769L263.55 208.415",
  "C261.265 209.734 259.852 212.202 259.852 214.838V252.423L359.132 195.105",
  "C362.703 193.041 367.108 193.041 370.682 195.105L455.473 244.06",
  "C458.635 220.567 451.189 195.922 433.135 177.867H433.137Z",
].join(" ");

const antigravityMaskPath =
  "M14.0777 13.984C14.945 14.6345 16.2458 14.2008 15.0533 13.0084C11.476 9.53949 12.2349 0 7.79033 0C3.34579 0 4.10461 9.53949 0.527295 13.0084C-0.773543 14.3092 0.635692 14.6345 1.50293 13.984C4.86344 11.7076 4.64663 7.69664 7.79033 7.69664C10.934 7.69664 10.7172 11.7076 14.0777 13.984Z";

const antigravityBlobs: ReadonlyArray<{
  readonly index: number;
  readonly d: string;
  readonly fill: string;
  readonly x: string;
  readonly y: string;
  readonly width: string;
  readonly height: string;
  readonly stdDeviation: string;
}> = [
  {
    index: 0,
    d: "M-0.658907 -3.2306C-0.922679 -0.906781 1.07986 1.22861 3.81388 1.53894C6.54791 1.84927 8.97811 0.217009 9.24188 -2.10681C9.50565 -4.43063 7.50312 -6.56602 4.76909 -6.87635C2.03506 -7.18667 -0.395135 -5.55442 -0.658907 -3.2306Z",
    fill: "#FFE432",
    x: "-2.12817",
    y: "-8.35998",
    width: "12.8393",
    height: "11.383",
    stdDeviation: "0.722959",
  },
  {
    index: 1,
    d: "M9.88233 4.36642C10.5673 7.31568 13.566 9.13902 16.5801 8.43896C19.5942 7.73891 21.4823 4.78056 20.7973 1.83131C20.1123 -1.11795 17.1136 -2.94128 14.0995 -2.24123C11.0854 -1.54118 9.19733 1.41717 9.88233 4.36642Z",
    fill: "#FC413D",
    x: "2.75168",
    y: "-9.38089",
    width: "25.1763",
    height: "24.96",
    stdDeviation: "3.49513",
  },
  {
    index: 2,
    d: "M-8.05291 6.34512C-7.18736 9.38883 -3.28925 10.9473 0.653774 9.82598C4.5968 8.7047 7.09158 5.32829 6.22603 2.28458C5.36048 -0.759142 1.46236 -2.31758 -2.48066 -1.19629C-6.42368 -0.0750048 -8.91846 3.3014 -8.05291 6.34512Z",
    fill: "#00B95C",
    x: "-14.1669",
    y: "-7.50196",
    width: "26.5068",
    height: "23.6338",
    stdDeviation: "2.97119",
  },
  {
    index: 3,
    d: "M-8.05291 6.34512C-7.18736 9.38883 -3.28925 10.9473 0.653774 9.82598C4.5968 8.7047 7.09158 5.32829 6.22603 2.28458C5.36048 -0.759142 1.46236 -2.31758 -2.48066 -1.19629C-6.42368 -0.0750048 -8.91846 3.3014 -8.05291 6.34512Z",
    fill: "#00B95C",
    x: "-14.1669",
    y: "-7.50196",
    width: "26.5068",
    height: "23.6338",
    stdDeviation: "2.97119",
  },
  {
    index: 4,
    d: "M-4.92402 8.86746C-2.75421 11.0837 0.982691 10.9438 3.42257 8.55507C5.86246 6.1663 6.08139 2.43321 3.91158 0.216963C1.74177 -1.99928 -1.99513 -1.85942 -4.43501 0.529349C-6.87489 2.91812 -7.09383 6.65122 -4.92402 8.86746Z",
    fill: "#00B95C",
    x: "-12.3607",
    y: "-7.29981",
    width: "23.709",
    height: "23.6846",
    stdDeviation: "2.97119",
  },
  {
    index: 5,
    d: "M6.42819 17.2263C7.10197 20.1273 9.91278 21.953 12.7063 21.3042C15.4998 20.6553 17.2182 17.7777 16.5444 14.8767C15.8707 11.9757 13.0599 10.15 10.2663 10.7988C7.47281 11.4477 5.75441 14.3253 6.42819 17.2263Z",
    fill: "#3186FF",
    x: "0.634962",
    y: "5.02095",
    width: "21.7027",
    height: "22.0616",
    stdDeviation: "2.82351",
  },
  {
    index: 6,
    d: "M1.66508 -5.94539C0.254213 -2.80254 1.7978 0.951609 5.11277 2.43973C8.42774 3.92785 12.2588 2.58642 13.6696 -0.556431C15.0805 -3.69928 13.5369 -7.45343 10.222 -8.94155C6.90699 -10.4297 3.07594 -9.08824 1.66508 -5.94539Z",
    fill: "#FBBC04",
    x: "-3.97547",
    y: "-14.6666",
    width: "23.2857",
    height: "22.8313",
    stdDeviation: "2.5589",
  },
  {
    index: 7,
    d: "M-2.11428 24.3903C-5.52984 23.0496 0.307266 12.0177 1.75874 8.32038C3.21024 4.62304 7.15576 2.71272 10.5713 4.05357C13.9869 5.39442 18.0354 12.7796 16.5838 16.477C15.1323 20.1743 1.30129 25.7311 -2.11428 24.3903Z",
    fill: "#3186FF",
    x: "-7.7407",
    y: "-0.945408",
    width: "29.1982",
    height: "30.1105",
    stdDeviation: "2.2852",
  },
  {
    index: 8,
    d: "M18.5814 10.6598C17.6669 11.727 15.2806 11.1828 13.2514 9.44417C11.2222 7.70556 10.3185 5.43097 11.2329 4.3637C12.1473 3.29646 14.5336 3.84069 16.5628 5.57928C18.592 7.31789 19.4958 9.59249 18.5814 10.6598Z",
    fill: "#749BFF",
    x: "6.78641",
    y: "-0.27231",
    width: "16.2415",
    height: "15.5681",
    stdDeviation: "2.04485",
  },
  {
    index: 9,
    d: "M11.7552 5.22715C15.5162 7.77124 19.8471 7.93838 21.4286 5.60045C23.0101 3.26253 21.2433 -0.695128 17.4823 -3.23922C13.7213 -5.78331 9.39044 -5.95044 7.80896 -3.61252C6.22747 -1.27459 7.99428 2.68306 11.7552 5.22715Z",
    fill: "#FC413D",
    x: "3.77526",
    y: "-8.71693",
    width: "21.687",
    height: "19.4212",
    stdDeviation: "1.72712",
  },
  {
    index: 10,
    d: "M-0.592149 1.08896C-1.5239 3.33663 -1.21959 5.59799 0.0875457 6.13985C1.39468 6.68171 3.20966 5.29888 4.14141 3.05121C5.07316 0.803541 4.76885 -1.45782 3.46171 -1.99968C2.15458 -2.54154 0.339602 -1.15871 -0.592149 1.08896Z",
    fill: "#FFEE48",
    x: "-5.40727",
    y: "-6.39238",
    width: "14.3639",
    height: "16.9254",
    stdDeviation: "2.1376",
  },
];

function AntigravityBrandIcon({ className }: { readonly className?: string | undefined }) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const maskId = `antigravity-mask-${uid}`;
  return (
    <svg
      viewBox="0 0 16 15"
      fill="none"
      aria-hidden="true"
      data-provider-icon="antigravity"
      className={cn("size-3.5 shrink-0", className)}
    >
      <mask
        id={maskId}
        style={{ maskType: "alpha" }}
        maskUnits="userSpaceOnUse"
        x="0"
        y="0"
        width="16"
        height="15"
      >
        <path d={antigravityMaskPath} fill="black" />
      </mask>
      <g mask={`url(#${maskId})`}>
        {antigravityBlobs.map((blob) => (
          <g key={blob.index} filter={`url(#antigravity-filter-${blob.index}-${uid})`}>
            <path d={blob.d} fill={blob.fill} />
          </g>
        ))}
      </g>
      <defs>
        {antigravityBlobs.map((blob) => (
          <filter
            key={blob.index}
            id={`antigravity-filter-${blob.index}-${uid}`}
            x={blob.x}
            y={blob.y}
            width={blob.width}
            height={blob.height}
            filterUnits="userSpaceOnUse"
            colorInterpolationFilters="sRGB"
          >
            <feFlood floodOpacity="0" result="BackgroundImageFix" />
            <feBlend mode="normal" in="SourceGraphic" in2="BackgroundImageFix" result="shape" />
            <feGaussianBlur
              stdDeviation={blob.stdDeviation}
              result={`effect1_foregroundBlur_${blob.index}`}
            />
          </filter>
        ))}
      </defs>
    </svg>
  );
}

export function StudioProviderIcon({
  provider,
  className,
}: {
  readonly provider: StudioProvider;
  readonly className?: string;
}) {
  switch (provider) {
    case "claude-code":
      return (
        <svg
          viewBox="0 0 256 257"
          preserveAspectRatio="xMidYMid"
          fill="none"
          aria-hidden="true"
          data-provider-icon="claude-code"
          className={cn("size-3.5 shrink-0", className)}
        >
          <path fill="#D97757" d={claudeLogoPath} />
        </svg>
      );
    case "codex":
      return (
        <svg
          viewBox="100 100 411 411"
          fill="none"
          aria-hidden="true"
          data-provider-icon="codex"
          className={cn("size-3.5 shrink-0", className, "text-black dark:text-white")}
        >
          <path fillRule="evenodd" clipRule="evenodd" d={codexLogoPath} fill="currentColor" />
        </svg>
      );
    case "antigravity":
      return <AntigravityBrandIcon className={className} />;
    case "opencode":
      return (
        <svg
          viewBox="0 0 512 512"
          fill="none"
          aria-hidden="true"
          data-provider-icon="opencode"
          className={cn("size-3.5 shrink-0 rounded-[3px]", className)}
        >
          <rect width="512" height="512" fill="#FDFCFC" />
          <path d="M320 224V352H192V224H320Z" fill="#E6E5E6" />
          <path
            fillRule="evenodd"
            clipRule="evenodd"
            d="M384 416H128V96H384V416ZM320 160H192V352H320V160Z"
            fill="#17181C"
          />
        </svg>
      );
    case "pi":
      return (
        <svg
          viewBox="165.29 165.29 469.43 469.43"
          fill="none"
          aria-hidden="true"
          data-provider-icon="pi"
          className={cn("size-3.5 shrink-0", className)}
        >
          <path fill="#f09082" d="M165.29 165.29h352.07V400H400V282.65H165.29Z" />
          <path fill="#4d9abf" d="M165.29 282.65h117.36V400H400v117.36H282.65v117.36H165.29Z" />
          <path fill="#f1be58" d="M517.36 400h117.36v234.72H517.36Z" />
        </svg>
      );
  }
  return provider satisfies never;
}

const statusScreenReaderLabel: Readonly<Record<StudioProviderHealthStatus, string>> = {
  ready: " (ready)",
  disconnected: " (disconnected)",
  signed_out: " (sign in required)",
  not_installed: " (not installed)",
  unsupported_version: " (update required)",
};

/** Marks a provider that needs attention; a ready one is only named to screen readers. */
export function StudioProviderStatusDot({
  provider,
  status,
}: {
  readonly provider: StudioProvider;
  readonly status: StudioProviderHealthStatus | undefined;
}) {
  if (status === undefined) {
    return null;
  }
  return (
    <>
      {status !== "ready" ? (
        <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-muted-foreground" />
      ) : null}
      <span className="sr-only">
        {status === "signed_out" && isStudioByokProvider(provider)
          ? " (not configured)"
          : statusScreenReaderLabel[status]}
      </span>
    </>
  );
}
