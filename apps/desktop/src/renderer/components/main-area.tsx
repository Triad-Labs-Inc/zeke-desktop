import { type AccountsController, hasUsableAccount } from "../lib/useAccounts.ts";
import { SignInPanel } from "./sign-in.tsx";

/**
 * The main column: a header with the page title, and the page itself. With
 * no account signed in, the page is sign-in; otherwise it is empty for now.
 */
export function MainArea({ accounts }: { accounts: AccountsController }) {
  const showSignIn = accounts.view !== undefined && !hasUsableAccount(accounts.view);
  return (
    <main className="flex min-w-0 flex-1 flex-col bg-background">
      <header className="flex h-12 shrink-0 items-center border-b px-6">
        <h1 className="font-display text-base/5 font-bold">Zeke</h1>
      </header>
      <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
        {showSignIn ? (
          <SignInPanel accounts={accounts} />
        ) : (
          <>
            <p className="text-foreground">Nothing here yet</p>
            <p className="text-xs/[18px] text-muted-foreground">Workspaces come next.</p>
          </>
        )}
      </div>
    </main>
  );
}
