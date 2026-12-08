import type { ReleaseNotesViewEncoded } from "@zeke/shared";
import { useEffect, useId } from "react";
import { formatCalendarDay } from "../lib/days.ts";
import type { ReleaseNotesController } from "../lib/useReleaseNotes.ts";
import { cn } from "../lib/utils.ts";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";

/**
 * The release notes, as the window shows them. Every word of them is text
 * the main process passed on, the published part from a bucket nobody
 * trusts: it is drawn only as text nodes, with no HTML and no Markdown
 * beyond the structure the format has (a headline, bullets, "Fixed").
 */

type Release = ReleaseNotesViewEncoded["releases"][number];

/** The notes of `version`, if the view holds them. */
export function releaseOf(view: ReleaseNotesViewEncoded | undefined, version: string | null) {
  return version === null
    ? undefined
    : view?.releases.find((release) => release.version === version);
}

/** A list of bullets, each one line of text. */
function Bullets({ items, className }: { items: ReadonlyArray<string>; className?: string }) {
  return (
    <ul className={cn("flex list-disc flex-col gap-1 pl-5 text-sm/[22px]", className)}>
      {items.map((item, index) => (
        // The same text can come twice, and the list never reorders: the place is the key.
        <li key={index}>{item}</li>
      ))}
    </ul>
  );
}

/**
 * The first three changes of `release`, under "What's new in 0.2.0", for
 * the Updates card of an update ready or available: below a hairline,
 * across the card's width.
 */
export function WhatsNew({ release }: { release: Release }) {
  const labelId = useId();
  return (
    <section aria-labelledby={labelId} className="flex flex-col gap-1.5 border-t pt-3">
      <h3
        id={labelId}
        className="text-[11px]/[14px] font-semibold tracking-[0.04em] text-muted-foreground uppercase"
      >
        What's new in {release.version}
      </h3>
      <Bullets items={release.changes.slice(0, 3)} className="gap-0.5 text-[13px]/5" />
    </section>
  );
}

/** One release: its version, a pill for the one ready or installed, its day, its notes. */
function ReleaseEntry({
  release,
  runningVersion,
  readyVersion,
}: {
  release: Release;
  runningVersion: string;
  readyVersion: string | null;
}) {
  const titleId = useId();
  const pill =
    release.version === readyVersion ? (
      <Badge variant="update">Ready to install</Badge>
    ) : release.version === runningVersion ? (
      <Badge variant="muted">Installed</Badge>
    ) : null;
  return (
    <li className="py-6 first:pt-0 last:pb-0">
      <article aria-labelledby={titleId} className="flex flex-col gap-2">
        <div className="flex items-center gap-2">
          <h2 id={titleId} className="font-display text-[18px]/6 font-bold">
            Zeke {release.version}
          </h2>
          {pill}
          {release.date === null ? null : (
            <time
              dateTime={release.date}
              className="ml-auto text-[13px]/[18px] text-muted-foreground"
            >
              {formatCalendarDay(release.date)}
            </time>
          )}
        </div>
        <p className="text-sm/[22px] font-medium">{release.headline}</p>
        <Bullets items={release.changes} />
        {release.fixed.length === 0 ? null : (
          <>
            <h3 className="text-[13px]/[18px] font-medium text-muted-foreground">Fixed</h3>
            <Bullets items={release.fixed} />
          </>
        )}
      </article>
    </li>
  );
}

/**
 * Settings › Updates › Release notes: every release the main process
 * holds, newest first. Opening it asks for the published notes again (a
 * copy that does not update itself ignores that). While the notes of the
 * version announced are missing it says they are loading, or that they
 * could not load, with Try again; the releases it has show either way.
 * Showing it while "Updated to" is up dismisses that card for good,
 * however the page was opened. `readyVersion`, the update in hand, comes
 * from the updates view, its one source.
 */
export function ReleaseNotesList({
  releaseNotes,
  readyVersion,
}: {
  releaseNotes: ReleaseNotesController;
  readyVersion: string | null;
}) {
  const { view, act } = releaseNotes;

  // Once, when the page opens.
  useEffect(() => {
    void act(() => window.zeke.refreshReleaseNotes());
  }, [act]);

  const justUpdated = view?.justUpdated === true;
  useEffect(() => {
    if (justUpdated) {
      void act(() => window.zeke.dismissUpdatedNotice());
    }
  }, [justUpdated, act]);

  if (view === undefined) {
    return null;
  }
  const announced = view.announcedVersion;
  const missing = announced !== null && releaseOf(view, announced) === undefined;
  return (
    <div className="flex flex-col">
      {/* Stays mounted, with no height while it has nothing to say. */}
      <div aria-live="polite">
        {missing && view.published === "loading" ? (
          <p className="pb-8 text-[13px]/[18px] text-muted-foreground">
            Loading the notes for Zeke {announced}…
          </p>
        ) : null}
        {missing && view.published === "failed" ? (
          <div className="flex items-center gap-3 pb-8">
            <p className="min-w-0 flex-1 text-[13px]/[18px] text-muted-foreground">
              Zeke could not load the notes for Zeke {announced}. Check your connection.
            </p>
            <Button variant="outline" onClick={() => act(() => window.zeke.refreshReleaseNotes())}>
              Try again
            </Button>
          </div>
        ) : null}
      </div>
      <ol aria-label="Releases" className="flex flex-col divide-y">
        {view.releases.map((release) => (
          <ReleaseEntry
            key={release.version}
            release={release}
            runningVersion={view.runningVersion}
            readyVersion={readyVersion}
          />
        ))}
      </ol>
    </div>
  );
}
