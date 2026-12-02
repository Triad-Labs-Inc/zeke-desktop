import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

/**
 * tailwind-merge, told of our own theme scales (`styles.css`): it reads an
 * unknown `text-*` as a colour, so without this `text-message` (a font
 * size) would remove `text-foreground` and keep an earlier size.
 */
const twMerge = extendTailwindMerge({
  extend: { theme: { text: ["message"], spacing: ["message-gap"] } },
});

/** Joins class names, letting a later Tailwind class override an earlier conflicting one. */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
