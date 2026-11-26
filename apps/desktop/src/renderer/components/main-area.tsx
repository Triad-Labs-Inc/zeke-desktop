/** The main column: a header with the page title, and the page itself, empty for now. */
export function MainArea() {
  return (
    <main className="flex min-w-0 flex-1 flex-col bg-background">
      <header className="flex h-12 shrink-0 items-center border-b px-6">
        <h1 className="font-display text-base/5 font-bold">Zeke</h1>
      </header>
      <div className="flex flex-1 flex-col items-center justify-center text-center">
        <p className="text-foreground">Nothing here yet</p>
        {/* Not text-muted-foreground: #787774 on white is 4.48:1, just under WCAG AA. */}
        <p className="text-xs/[18px] text-foreground">Sign-in and workspaces come next.</p>
      </div>
    </main>
  );
}
