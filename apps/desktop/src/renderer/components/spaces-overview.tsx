import type { ReactNode } from "react";
import { avatarTint } from "../lib/avatarTint.ts";
import { roleWords } from "../lib/docShare.ts";
import { contentsLine, docsOfSpace, spacesListViewOf } from "../lib/spaces.ts";
import type { DocsController } from "../lib/useDocs.ts";
import type { SpaceSummaryEncoded } from "../lib/useSpaces.ts";
import { cn } from "../lib/utils.ts";
import { SpaceIcon } from "./doc-kind-mark.tsx";
import { DocsSidebarToggle } from "./docs-sidebar-toggle.tsx";
import { Button } from "./ui/button.tsx";

/**
 * The Spaces overview (board A1), opened by the Spaces heading of the Docs
 * sidebar: every Space the person is in, what is inside, how many members
 * and their role, and New Space (which opens A4). The 960 column of the
 * boards, 28 from the page bar; a row opens its Space's home.
 *
 * What is inside counts the Space's documents in the docs list the main
 * process keeps, so it reads offline too.
 */
export function SpacesOverview({ docs, notices }: { docs: DocsController; notices: ReactNode }) {
  const spaces = docs.spaces.workspace;
  const listed = spaces?.spaces ?? [];
  const { loading, failed } = spacesListViewOf(spaces);
  const openSpace = (spaceId: string) => docs.showSpaces({ kind: "space", spaceId });

  return (
    <main
      aria-label="Spaces"
      className="flex min-w-0 flex-1 flex-col overflow-y-auto bg-background"
    >
      <div className="flex h-11 shrink-0 items-center gap-2 px-4 text-sm/5 text-muted-foreground">
        <DocsSidebarToggle />
        <SpaceIcon className="size-[15px]" />
        <span>Spaces</span>
      </div>
      <div className="flex justify-center px-6 pt-7 pb-10 @container sm:px-10">
        <div className="flex w-full max-w-[960px] flex-col">
          {notices}
          <header className="flex flex-col gap-2.5 pb-6">
            <span className="flex size-[52px] items-center justify-center rounded-[12px] bg-muted text-foreground">
              <SpaceIcon className="size-[26px]" strokeWidth={1.7} />
            </span>
            <h1
              tabIndex={-1}
              className="font-display text-[36px]/[44px] font-bold tracking-[-0.02em] text-foreground outline-hidden"
            >
              Spaces
            </h1>
            <p className="text-[15px]/[22px] text-muted-foreground">
              Shared collections of docs, slides and sheets. Each member has one role for everything
              in a Space.
            </p>
          </header>
          <div className="flex items-center justify-between border-b border-border pb-2.5">
            <h2 className="text-sm/5 font-semibold text-foreground">
              Your Spaces{" "}
              <span className="font-normal text-muted-foreground">
                {spaces === undefined ? "" : listed.length}
              </span>
            </h2>
            <Button
              className="rounded-md px-3 py-[5px] text-sm/5 font-semibold"
              onClick={() => docs.setCreateSpaceOpen(true)}
            >
              New Space
            </Button>
          </div>
          {failed ? (
            <div className="flex flex-wrap items-center gap-x-2 py-4 text-sm/5">
              <p className="text-muted-foreground">{spaces?.error}</p>
              <Button variant="link" className="h-auto p-0" onClick={docs.spaces.reload}>
                Try again
              </Button>
            </div>
          ) : loading ? (
            <p role="status" className="py-4 text-sm/5 text-muted-foreground">
              Loading Spaces…
            </p>
          ) : listed.length === 0 ? (
            <p className="py-4 text-sm/5 text-muted-foreground">
              You are not in any Space yet. Make one to share docs with the people you choose.
            </p>
          ) : (
            <table className="w-full table-fixed border-collapse text-left">
              <thead>
                <tr className="h-9 border-b border-border text-[13px]/[18px] text-muted-foreground">
                  <th scope="col" className="pl-2 font-normal">
                    Name
                  </th>
                  <th scope="col" className="hidden w-[210px] font-normal @[720px]:table-cell">
                    Documents
                  </th>
                  <th scope="col" className="hidden w-[180px] font-normal @[600px]:table-cell">
                    Members
                  </th>
                  <th scope="col" className="w-[120px] font-normal">
                    Your role
                  </th>
                </tr>
              </thead>
              <tbody>
                {listed.map((space) => (
                  <OverviewRow
                    key={space.id}
                    space={space}
                    contents={contentsLine(docsOfSpace(docs.workspace?.docs ?? [], space.id))}
                    onOpen={() => openSpace(space.id)}
                  />
                ))}
              </tbody>
            </table>
          )}
          {spaces?.error !== null && spaces?.error !== undefined && listed.length > 0 ? (
            <p className="pt-3 text-[13px]/5 text-muted-foreground">{spaces.error}</p>
          ) : null}
        </div>
      </div>
    </main>
  );
}

/** One Space: its name (a button that opens it) and description, contents, faces and count, role. */
function OverviewRow({
  space,
  contents,
  onOpen,
}: {
  space: SpaceSummaryEncoded;
  contents: string;
  onOpen: () => void;
}) {
  return (
    <tr className="relative h-[52px] border-b border-border hover:bg-accent/60">
      <td className="pl-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <SpaceIcon className="size-4 text-foreground" />
          <div className="flex min-w-0 flex-col">
            {/* The one click target, stretched over the whole row. */}
            <button
              type="button"
              onClick={onOpen}
              className="truncate text-left text-sm/5 font-semibold text-foreground after:absolute after:inset-0 after:cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              {space.name}
            </button>
            {space.description === null ? null : (
              <span className="truncate text-[13px]/5 text-muted-foreground">
                {space.description}
              </span>
            )}
          </div>
        </div>
      </td>
      <td className="hidden text-sm/5 text-muted-foreground @[720px]:table-cell">{contents}</td>
      <td className="hidden @[600px]:table-cell">
        <span className="flex items-center gap-1.5">
          <PlaceholderFaces seed={space.id} count={space.memberCount} />
          <span className="text-sm/5 text-muted-foreground">{space.memberCount}</span>
        </span>
      </td>
      <td className="text-sm/5 text-muted-foreground">{roleWords[space.role]}</td>
    </tr>
  );
}

/** Up to three plain faces for a Space's members, as the board draws them (no names). */
function PlaceholderFaces({ seed, count }: { seed: string; count: number }) {
  return (
    <span aria-hidden="true" className="flex">
      {Array.from({ length: Math.min(count, 3) }, (_, index) => (
        <span
          key={index}
          className={cn(
            "size-5 rounded-full border-[1.5px] border-background",
            index > 0 && "-ml-1",
            avatarTint(`${seed}:${index}`),
          )}
        />
      ))}
    </span>
  );
}
