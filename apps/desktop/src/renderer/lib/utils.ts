import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

/** The sizes `styles.css` adds to Tailwind's own (`--text-*`), without their prefix. */
export const customTextSizes = [
  "3xs",
  "2xs",
  "detail",
  "heading",
  "message",
  "reading",
  "display",
] as const;

/** The shadows `theme.css` and `styles.css` add (`--shadow-*`), without their prefix. */
export const customShadows = ["dialog", "drag", "slide", "slide-selection"] as const;

/**
 * tailwind-merge, told of our own theme scales: it reads an unknown
 * `text-*` or `shadow-*` as a colour, so without this `text-message` (a
 * font size) would remove `text-foreground` and keep an earlier size.
 */
const twMerge = extendTailwindMerge({
  extend: { theme: { text: [...customTextSizes], shadow: [...customShadows] } },
});

/** Joins class names, letting a later Tailwind class override an earlier conflicting one. */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
