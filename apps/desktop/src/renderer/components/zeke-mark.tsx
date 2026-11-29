import { cn } from "../lib/utils.ts";

/**
 * The Zeke logo, "Two of us": a person (the solid circle) and an agent (the
 * open clay ring) on a rounded tile. It draws the ink tile on a light
 * window and the paper tile on a dark one, through Tailwind's `dark:`
 * variant, so it follows the `.dark` class whoever sets it. The colours are
 * the logo's own, not theme tokens, on purpose: a pasted theme must not
 * recolour the logo. The app icon is the same drawing (`build/icon.svg`).
 */
export function ZekeMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 100 100" aria-hidden="true" className={cn("block", className)}>
      <rect width="100" height="100" rx="22.6" className="fill-[#37352F] dark:fill-[#F7F6F3]" />
      <circle cx="42" cy="57" r="18" className="fill-[#F7F6F3] dark:fill-[#37352F]" />
      <circle cx="63" cy="38" r="12" fill="none" stroke="#C2603F" strokeWidth="7" />
    </svg>
  );
}
