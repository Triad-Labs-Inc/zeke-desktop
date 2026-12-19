import type { SVGProps } from "react";

export type StudioSplitIconProps = Omit<SVGProps<SVGSVGElement>, "children"> & {
  readonly size?: number | string;
};

/**
 * Studio's own mark ("Studio Split"): a window split into a chat column and a
 * canvas, with a clay dot for the agent at work. Drawn like a lucide icon so it
 * sits beside them in the rail at the same size and stroke.
 */
export function StudioSplitIcon({ size = 24, strokeWidth = 1.75, ...props }: StudioSplitIconProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      {...props}
    >
      <rect x="3" y="4" width="18" height="16" rx="3" />
      <line x1="10" y1="4" x2="10" y2="20" />
      <circle cx="15.5" cy="12" r="2.2" className="stroke-clay" strokeWidth={1.8} />
    </svg>
  );
}
