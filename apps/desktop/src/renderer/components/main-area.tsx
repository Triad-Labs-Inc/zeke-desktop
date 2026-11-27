import { type AccountsController, hasUsableAccount } from "../lib/useAccounts.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { allWorkspaces, selectedWorkspace } from "../lib/workspaces.ts";
import { SignInPanel } from "./sign-in.tsx";
import { Button } from "./ui/button.tsx";
import { CreateWorkspaceForm } from "./workspace-form.tsx";

/**
 * The main column: a header with the page title, and the page itself:
 *
 * 1. no usable account: sign-in;
 * 2. a workspace selected: its (empty, for now) page;
 * 3. no workspace at all, and every list loaded: "Create a workspace";
 * 4. lists still loading: a quiet line saying so;
 * 5. no workspace known and a list that could not load: "Try again". A
 *    list that failed is not "no workspaces", so never the create screen.
 */
export function MainArea({
  accounts,
  workspaces,
}: {
  accounts: AccountsController;
  workspaces: WorkspacesController;
}) {
  const selected = selectedWorkspace(workspaces.view);
  return (
    <main className="flex min-w-0 flex-1 flex-col bg-background">
      <header className="flex h-12 shrink-0 items-center border-b px-6">
        <h1
          title={selected?.workspace.name}
          className="truncate font-display text-base/5 font-bold"
        >
          {selected?.workspace.name ?? "Zeke"}
        </h1>
      </header>
      <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
        <Page accounts={accounts} workspaces={workspaces} />
      </div>
    </main>
  );
}

/**
 * Loads the lists again. An account the server could not confirm has no
 * list to load until it is checked again, so it is checked too.
 */
async function tryAgain(accounts: AccountsController, workspaces: WorkspacesController) {
  const recheck = accounts.view?.accounts.some((account) => account.status === "unreachable");
  await Promise.all([
    recheck ? accounts.act(() => window.zeke.checkAccounts()) : undefined,
    workspaces.act(() => window.zeke.refreshWorkspaces()),
  ]);
}

function Page({
  accounts,
  workspaces,
}: {
  accounts: AccountsController;
  workspaces: WorkspacesController;
}) {
  if (accounts.view === undefined) {
    // The first answer is on its way; nothing to say yet.
    return null;
  }
  if (!hasUsableAccount(accounts.view)) {
    return <SignInPanel accounts={accounts} />;
  }
  if (selectedWorkspace(workspaces.view) !== undefined) {
    return <p className="text-muted-foreground">Channels will appear here.</p>;
  }
  const lists = workspaces.view?.accounts ?? [];
  const noneKnown = allWorkspaces(workspaces.view).length === 0;
  if (noneKnown && lists.length > 0 && lists.every((list) => list.status === "loaded")) {
    return (
      <section
        aria-labelledby="create-workspace-title"
        className="flex w-full max-w-sm flex-col gap-3 text-left"
      >
        <h2 id="create-workspace-title" className="font-display text-base/5 font-bold">
          Create a workspace
        </h2>
        <p className="text-muted-foreground">
          A place for your team and its agents. You can rename it later.
        </p>
        <CreateWorkspaceForm accounts={accounts} workspaces={workspaces} />
      </section>
    );
  }
  if (noneKnown && lists.length > 0 && lists.every((list) => list.status !== "loading")) {
    return (
      <section className="flex w-full max-w-sm flex-col items-center gap-3">
        <p role="alert">Zeke could not load your workspaces.</p>
        <Button
          variant="outline"
          pendingAnnouncement="Loading"
          onClick={() => tryAgain(accounts, workspaces)}
        >
          Try again
        </Button>
      </section>
    );
  }
  return (
    <p role="status" className="text-muted-foreground">
      Loading your workspaces…
    </p>
  );
}
