/** A document whose edits made here have not reached the server yet: a quiet dot, in words to a screen reader. */
export function UnsentMark() {
  return (
    <>
      <span
        aria-hidden="true"
        data-unsent-dot=""
        title="Not synced yet"
        className="size-1.5 shrink-0 rounded-full bg-muted-foreground"
      />
      <span className="sr-only">, not synced yet</span>
    </>
  );
}
