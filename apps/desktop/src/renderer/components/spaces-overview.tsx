import type { ReactNode } from "react";
import { avatarTint } from "../lib/avatarTint.ts";
import { roleWords } from "../lib/docShare.ts";
import { isPersonalDoc, personalAccessLine } from "../lib/docsSidebar.ts";
import { contentsLine, docsListViewOf, docsOfSpace, spacesListViewOf } from "../lib/spaces.ts";
import type { DocsController } from "../lib/useDocs.ts";
import type { DocEncoded } from "../../docsIpc.ts";
import { cn } from "../lib/utils.ts";
import { SpaceIcon } from "./doc-kind-mark.tsx";
import { DocsSidebarToggle } from "./docs-sidebar-toggle.tsx";
import { InitialAvatar } from "./person-avatar.tsx";
import { Button } from "./ui/button.tsx";

/**
 * The Spaces overview (board A1), opened by the Spaces sidebar's title and
 * every home's breadcrumb: Personal, then every Space the person is in,
 * what is inside, how many members and their role, and New Space (board
 * 15). The 960 column of the boards, 28 from the page bar; a row opens its
 * home.
 *
 * What is inside counts the Space's documents in the docs list the main
 * process keeps, so it reads offline too; "Empty" waits for the server's
 * list, and until then the cell is blank.
 */
export function SpacesOverview({
  docs,
  viewerId,
  viewerName,
  notices,
}: {
  docs: DocsController;
  viewerId: string;
  viewerName: string;
  notices: ReactNode;
}) {
  const spaces = docs.spaces.workspace;
  const listed = spaces?.spaces ?? [];
  const { loading, failed } = spacesListViewOf(spaces);
  const allDocs = docs.workspace?.docs ?? [];
  const personalDocs = allDocs.filter(isPersonalDoc);
  const { failed: docsFailed, known: docsKnown } = docsListViewOf(docs.workspace);
  const contentsOf = (inside: ReadonlyArray<DocEncoded>) =>
    docsKnown || inside.length > 0 ? contentsLine(inside) : "";
  const openSpace = (spaceId: string) => docs.showSpaces({ kind: "space", spaceId });

  return (
    <main
      aria-label="Spaces"
      className="flex min-w-0 flex-1 flex-col overflow-y-auto bg-background"
    >
      <div className="flex h-11 shrink-0 items-center gap-2 px-4 text-sm text-muted-foreground">
        <DocsSidebarToggle />
        <SpaceIcon className="size-[15px]" />
        <span>Spaces</span>
      </div>
      <div className="flex justify-center px-6 pt-7 pb-10 @container sm:px-10">
        <div className="flex w-full max-w-[960px] flex-col">
          {notices}
          <header className="flex flex-col gap-2.5 pb-6">
            <span className="flex size-[52px] items-center justify-center rounded-lg bg-muted text-foreground">
              <SpaceIcon className="size-[26px]" strokeWidth={1.7} />
            </span>
            <h1
              tabIndex={-1}
              className="font-display text-display font-bold tracking-[-0.02em] text-foreground outline-hidden"
            >
              Spaces
            </h1>
            <p className="text-message text-muted-foreground">
              Places for docs, slides and sheets. A Space is yours alone until you add people, who
              each get one role for everything in it.
            </p>
          </header>
          <div className="flex items-center justify-between border-b border-border pb-2.5">
            <h2 className="text-sm font-semibold text-foreground">
              All Spaces{" "}
              <span className="font-normal text-muted-foreground">
                {loading || failed ? "" : listed.length + 1}
              </span>
            </h2>
            <Button onClick={() => docs.setCreateSpaceOpen(true)}>New Space</Button>
          </div>
          <table className="w-full table-fixed border-collapse text-left">
            <thead>
              <tr className="h-9 border-b border-border text-detail text-muted-foreground">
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
              <OverviewRow
                icon={
                  <span className="-mx-px flex">
                    <InitialAvatar userId={viewerId} name={viewerName} size="2xs" />
                  </span>
                }
                name="Personal"
                description={null}
                contents={contentsOf(personalDocs)}
                members={
                  docsKnown || personalDocs.length > 0 ? (
                    <span className="block pr-4 text-sm text-muted-foreground">
                      {personalAccessLine(personalDocs)}
                    </span>
                  ) : null
                }
                role={null}
                onOpen={() => docs.showSpaces({ kind: "personal" })}
              />
              {listed.map((space) => (
                <OverviewRow
                  key={space.id}
                  icon={<SpaceIcon className="size-4 text-foreground" />}
                  name={space.name}
                  description={space.description}
                  members={
                    space.memberCount <= 1 ? (
                      onlyYou
                    ) : (
                      <span className="flex items-center gap-1.5">
                        <PlaceholderFaces seed={space.id} count={space.memberCount} />
                        <span className="text-sm text-muted-foreground">{space.memberCount}</span>
                      </span>
                    )
                  }
                  role={roleWords[space.role]}
                  contents={contentsOf(docsOfSpace(allDocs, space.id))}
                  onOpen={() => openSpace(space.id)}
                />
              ))}
            </tbody>
          </table>
          {docsFailed ? (
            <div className="flex flex-wrap items-center gap-x-2 pt-4 text-sm">
              <p className="text-muted-foreground">
                {docs.workspace?.error ?? "Zeke could not load your docs."}
              </p>
              <Button variant="link" size="inline" onClick={docs.reload}>
                Try again
              </Button>
            </div>
          ) : null}
          {failed ? (
            <div className="flex flex-wrap items-center gap-x-2 py-4 text-sm">
              <p className="text-muted-foreground">{spaces?.error}</p>
              <Button variant="link" size="inline" onClick={docs.spaces.reload}>
                Try again
              </Button>
            </div>
          ) : loading ? (
            <p role="status" className="py-4 text-sm text-muted-foreground">
              Loading Spaces…
            </p>
          ) : null}
          {spaces?.error !== null && spaces?.error !== undefined && listed.length > 0 ? (
            <p className="pt-3 text-detail text-muted-foreground">{spaces.error}</p>
          ) : null}
        </div>
      </div>
    </main>
  );
}

const onlyYou = <span className="text-sm text-muted-foreground">Only you</span>;

/** One Space: its name (a button that opens it) and description, contents, faces and count, role. */
function OverviewRow({
  icon,
  name,
  description,
  contents,
  members,
  role,
  onOpen,
}: {
  icon: ReactNode;
  name: string;
  description: string | null;
  contents: string;
  members: ReactNode;
  /** `null` for Personal, which has no roles. */
  role: string | null;
  onOpen: () => void;
}) {
  return (
    <tr className="relative h-[52px] border-b border-border hover:bg-accent/60">
      <td className="pl-2">
        <div className="flex min-w-0 items-center gap-2.5">
          {icon}
          <div className="flex min-w-0 flex-col">
            {/* The one click target, stretched over the whole row. */}
            <button
              type="button"
              onClick={onOpen}
              className="truncate text-left text-sm font-semibold text-foreground after:absolute after:inset-0 after:cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              {name}
            </button>
            {description === null ? null : (
              <span className="truncate text-detail text-muted-foreground">{description}</span>
            )}
          </div>
        </div>
      </td>
      <td className="hidden text-sm text-muted-foreground @[720px]:table-cell">{contents}</td>
      <td className="hidden @[600px]:table-cell">{members}</td>
      <td className="text-sm text-muted-foreground">{role}</td>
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
