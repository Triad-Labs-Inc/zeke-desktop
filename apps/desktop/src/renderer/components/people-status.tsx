import type { ReactNode } from "react";
import type { MembersController } from "../lib/useMembers.ts";
import { PageHeader } from "./page-header.tsx";
import { Button } from "./ui/button.tsx";

/**
 * What the Members and Invite pages share: their frame (header, notices,
 * a centred column) and the lines shown while the people load or when they
 * could not.
 */
export function PeoplePage({
  title,
  meta,
  action,
  notices,
  children,
}: {
  title: string;
  meta?: string | undefined;
  action?: ReactNode;
  /** Outlived workspace notices and unsent-message recovery built once in `AppShell`. */
  notices: ReactNode;
  children: ReactNode;
}) {
  return (
    <main className="flex min-w-0 flex-1 flex-col bg-background">
      <PageHeader title={title} meta={meta} action={action} />
      <div className="flex-1 overflow-y-auto px-6 py-6">
        <div className="mx-auto flex w-full max-w-2xl flex-col gap-4">
          {notices}
          {children}
        </div>
      </div>
    </main>
  );
}

/** "3 people", or nothing while the count is not known. */
export const peopleCountLine = (count: number | undefined) =>
  count === undefined ? undefined : `${count} ${count === 1 ? "person" : "people"}`;

/** While the people of the workspace on screen are not known yet. */
export function LoadingPeople() {
  return (
    <p role="status" className="text-muted-foreground">
      Loading the people in this workspace…
    </p>
  );
}

/** The people could not load: why, and Try again. */
export function CouldNotLoadPeople({ members }: { members: MembersController }) {
  return (
    <div className="flex flex-wrap items-center gap-3">
      <p role="alert">Zeke could not load the people in this workspace.</p>
      <Button
        variant="outline"
        pendingAnnouncement="Loading"
        onClick={() => members.act(() => window.zeke.refreshMembers())}
      >
        Try again
      </Button>
    </div>
  );
}
