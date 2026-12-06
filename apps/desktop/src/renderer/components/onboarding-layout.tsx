import type { ReactNode } from "react";
import { initialOf } from "../lib/initials.ts";
import { cn } from "../lib/utils.ts";

/**
 * The window while there is no workspace to show: signing in, loading,
 * a problem, creating the first workspace, "Choose where to start" and
 * an invite. No rail and no sidebar, only one card centred on the warm
 * canvas, and the account menu and App status in a corner, so Settings
 * and signing out stay in reach. The strip on top moves the window and
 * keeps the card clear of macOS's traffic lights; a short window scrolls
 * the card, never clips it.
 */
export function OnboardingLayout({
  banner,
  corner,
  wide = false,
  children,
}: {
  /** Outlived notices and unsent-message recovery shown above the card when present. */
  banner?: ReactNode;
  /** The account menu and App status, quiet in the bottom corner. */
  corner?: ReactNode;
  /** A little more room, for a card with a list to choose from. */
  wide?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="relative flex h-screen flex-col bg-onboarding-canvas text-foreground">
      <div aria-hidden="true" className="window-drag h-10 shrink-0" />
      <main className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 pb-14">
        <div
          className={cn(
            "my-auto flex w-full flex-col gap-4 self-center",
            wide ? "max-w-[460px]" : "max-w-[432px]",
          )}
        >
          {banner === undefined || banner === null ? null : (
            <div className="flex flex-col items-center gap-2 text-center empty:hidden">
              {banner}
            </div>
          )}
          {children}
        </div>
      </main>
      {corner === undefined ? null : (
        <div className="absolute bottom-3 left-3 flex items-center gap-1">{corner}</div>
      )}
    </div>
  );
}

/** The card on the canvas: the crisp surface, a hairline and a soft lift. */
export function OnboardingCard({
  labelledBy,
  className,
  children,
}: {
  labelledBy?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section
      aria-labelledby={labelledBy}
      className={cn(
        "flex flex-col gap-5 rounded-xl border border-onboarding-border bg-onboarding-surface p-8 shadow-md",
        className,
      )}
    >
      {children}
    </section>
  );
}

/** A card's heading, in the display face. */
export function OnboardingTitle({ id, children }: { id: string; children: ReactNode }) {
  return (
    <h1 id={id} className="font-display text-xl/7 font-bold wrap-anywhere">
      {children}
    </h1>
  );
}

/** The hairline between a card's main part and its quieter way out. */
export function OnboardingDivider() {
  return <div aria-hidden="true" className="border-t border-onboarding-border" />;
}

/** A workspace's initial on a rounded square, as the rail draws it. */
export function WorkspaceBadge({ name, className }: { name: string; className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "flex size-9 shrink-0 items-center justify-center rounded-md bg-sidebar-accent font-display text-base/5 font-bold text-sidebar-accent-foreground",
        className,
      )}
    >
      {initialOf(name)}
    </span>
  );
}

/** The clay ring that turns while Zeke waits on something outside it. */
export function WorkingSpinner({ className }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-block size-3 shrink-0 animate-spin rounded-full border-[1.5px] border-clay border-t-transparent motion-reduce:animate-none",
        className,
      )}
    />
  );
}

/**
 * Google's "G", in its four colours, for "Continue with Google". It sits
 * on a white disc so it keeps its colours on the ink button in both themes.
 */
export function GoogleMark({ className }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "flex size-5 shrink-0 items-center justify-center rounded-full bg-white",
        className,
      )}
    >
      <svg viewBox="0 0 48 48" className="size-3.5">
        <path
          fill="#EA4335"
          d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
        />
        <path
          fill="#4285F4"
          d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
        />
        <path
          fill="#FBBC05"
          d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
        />
        <path
          fill="#34A853"
          d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
        />
      </svg>
    </span>
  );
}
