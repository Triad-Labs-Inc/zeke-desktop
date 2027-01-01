import { cn } from "../../lib/utils.ts";

/** Drawn on a 24-pixel square. Paper's own sheets; a plug for any app Zeke has no mark of. */
const marks: Readonly<Record<string, string>> = {
  paper: "M4 4h12v12H4zM8 16v4h12V8h-4",
};
const plug = "M9 2v6M15 2v6M6 8h12v3a6 6 0 0 1-12 0zM12 17v5";

/**
 * An app's mark on its tile; decoration, since its name is beside it. Only an
 * app of Zeke's directory gets its own: a name an app gave itself proves nothing.
 */
export function ConnectionMark({
  appId,
  large = false,
}: {
  appId: string | null;
  large?: boolean;
}) {
  return (
    <span
      className={cn(
        "flex shrink-0 items-center justify-center rounded-md border bg-quiet-button text-foreground",
        large ? "size-12" : "size-9",
      )}
    >
      <svg
        viewBox="0 0 24 24"
        aria-hidden="true"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.9}
        strokeLinecap="round"
        strokeLinejoin="round"
        className={large ? "size-6" : "size-[18px]"}
      >
        <path d={(appId === null ? undefined : marks[appId]) ?? plug} />
      </svg>
    </span>
  );
}
