import { GlobeIcon, HashIcon } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import type { DocEncoded } from "../../docsIpc.ts";
import type { PlacedRef } from "../lib/arrangedPlaces.ts";
import { docTitleOf } from "../lib/docsSidebar.ts";
import {
  channelPeopleNote,
  lossesBetweenSpaces,
  lossesIntoSpace,
  lossesOfMakingPrivate,
  type MoveLoss,
  membersCount,
  moveTargetsOf,
  peopleCount,
  peopleLoseAccess,
} from "../lib/spaceAccess.ts";
import { memberCountLabel } from "../lib/spaces.ts";
import type { DocsController } from "../lib/useDocs.ts";
import { type SpaceMember, useSpaceMembers } from "../lib/useSpaceMembers.ts";
import { cn } from "../lib/utils.ts";
import { useArrangingState } from "./arranging-context.ts";
import { type Confirmation, ConfirmDialog } from "./confirm-dialog.tsx";
import { SpaceIcon } from "./doc-kind-mark.tsx";
import { docDetailsVersion, useDocDetails } from "./doc-share-menu.tsx";
import { Notice } from "./notice.tsx";
import { InitialAvatar } from "./person-avatar.tsx";
import { Button } from "./ui/button.tsx";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog.tsx";
import { RadioGroup, RadioGroupItem } from "./ui/radio-group.tsx";

/**
 * Moving a document into a Space or between Spaces (board A6a), and
 * moving a Space document to Personal (A6b): its owner only, from its ⋯.
 * Each says by name who loses access before anything changes. Moving
 * replaces who can open it: from Personal, the doc's own sharing ends, its
 * channels and people not in the chosen Space lose it and its public link
 * stops working; from
 * another Space, the old Space's members who are not in the new one. The
 * Spaces' members come from their homes, read here when not held yet.
 * Both moves wait until every list they need is read from the
 * server (a cached list may be out of date): until then nobody can say who
 * loses access, and a list that fails to read says so instead.
 */

/** Who loses access, once every list it needs is read; or why that cannot be said. */
type Losses<A> =
  | { readonly status: "checking" }
  | { readonly status: "failed"; readonly message: string }
  | { readonly status: "known"; readonly value: A };

const checking = { status: "checking" } as const;

/** The first failure among `reads`, else `known` once each is read. */
function lossesOf<A>(
  reads: ReadonlyArray<{ readonly failure: string | null; readonly read: boolean }>,
  value: () => A,
): Losses<A> {
  const failed = reads.find((read) => read.failure !== null);
  if (failed?.failure != null) {
    return { status: "failed", message: failed.failure };
  }
  return reads.every((read) => read.read) ? { status: "known", value: value() } : checking;
}

/** A document's place to change: which, and how. */
export type DocPlaceRequest =
  | {
      readonly kind: "move-to-space";
      readonly docId: string;
      /** The Space chosen at first, as from its home's "Move a document here…". */
      readonly spaceId?: string;
      /** Dropped on that Space (board 8): it is the only choice, and this the spot in it. */
      readonly dropped?: DocSpot;
    }
  | ({ readonly kind: "make-private"; readonly docId: string } & Partial<DocSpot>);

/** The spot a doc goes to in its new home: its folder, and the item to go right after. */
export interface DocSpot {
  readonly folderId: string | null;
  readonly after: PlacedRef | null;
}

export function DocPlaceDialogs({
  request,
  docs,
  onClose,
}: {
  request: DocPlaceRequest | null;
  docs: DocsController;
  onClose: () => void;
}) {
  // Once agreed, a move cannot be called back: its question stays until it is done, so
  // what it ends never closes another question.
  const [isOnItsWay, setOnItsWay] = useState(false);
  const doc =
    request === null ? undefined : docs.workspace?.docs.find((each) => each.id === request.docId);
  const moving = request?.kind === "move-to-space" && doc !== undefined ? doc : null;
  return (
    <>
      <Dialog
        open={moving !== null}
        onOpenChange={(open) => {
          if (!open && !isOnItsWay) onClose();
        }}
      >
        {moving === null ? null : (
          <MoveForm
            key={moving.id}
            doc={moving}
            docs={docs}
            initialSpaceId={request?.kind === "move-to-space" ? request.spaceId : undefined}
            dropped={request?.kind === "move-to-space" ? request.dropped : undefined}
            onItsWay={setOnItsWay}
            onDone={onClose}
          />
        )}
      </Dialog>
      <MakePrivateDialog
        doc={request?.kind === "make-private" && doc !== undefined ? doc : null}
        spot={request?.kind === "make-private" ? request : {}}
        docs={docs}
        onClose={onClose}
      />
    </>
  );
}

function MoveForm({
  doc,
  docs,
  initialSpaceId,
  dropped,
  onItsWay,
  onDone,
}: {
  doc: DocEncoded;
  docs: DocsController;
  initialSpaceId: string | undefined;
  dropped: DocSpot | undefined;
  /** The move is on its way, or is done or refused. */
  onItsWay: (isOnItsWay: boolean) => void;
  onDone: () => void;
}) {
  const targets = moveTargetsOf(docs.spaces.workspace?.spaces ?? [], doc);
  const [chosenId, setChosenId] = useState<string | null>(
    (
      targets.find((space) => space.id === initialSpaceId) ??
      // A Space dropped on is never swapped for another one.
      (dropped === undefined ? targets[0] : undefined)
    )?.id ?? null,
  );
  const chosen = targets.find((space) => space.id === chosenId) ?? null;
  const [failure, setFailure] = useState<string | null>(null);
  const labelId = useId();
  const sourceId = doc.spaceId ?? null;
  const source = docs.spaces.summaryOf(sourceId);
  const sourceRead = useSpaceMembers(docs.spaces, sourceId, { fresh: true });
  const targetRead = useSpaceMembers(docs.spaces, chosen?.id ?? null, { fresh: true });
  const accountId = docs.workspace?.accountId;
  const workspaceId = docs.workspace?.workspaceId;
  // Only a doc from outside a Space has an access list of its own to replace.
  const [details, , , detailsFailure] = useDocDetails(
    accountId ?? "",
    workspaceId ?? "",
    doc.id,
    sourceId === null && accountId !== undefined ? docDetailsVersion(doc) : null,
    { channelMembers: true },
  );
  const targetMembers = targetRead.members;
  const sourceMembers = sourceRead.members;
  const targetReadable = { failure: targetRead.failure, read: targetMembers !== undefined };
  const intoSpace = lossesOf(
    [{ failure: details === null ? detailsFailure : null, read: details !== null }, targetReadable],
    () =>
      details === null || targetMembers === undefined
        ? []
        : lossesIntoSpace(details, targetMembers),
  );
  const betweenSpaces = lossesOf(
    [{ failure: sourceRead.failure, read: sourceMembers !== undefined }, targetReadable],
    () =>
      sourceMembers === undefined || targetMembers === undefined
        ? []
        : lossesBetweenSpaces(sourceMembers, targetMembers, doc.ownerId).map(
            (member) => member.name,
          ),
  );
  const live = {
    title: docTitleOf(doc.title),
    // As just read, once it is: the list may still have an older count.
    chosen:
      chosen === null
        ? null
        : { name: chosen.name, memberCount: targetMembers?.length ?? chosen.memberCount },
    known: (sourceId === null ? intoSpace : betweenSpaces).status === "known",
    fromSpace: sourceId === null ? null : (source?.name ?? ""),
    shared: details !== null && (details.entries.length > 0 || details.hasPublicLink),
    intoSpace,
    betweenSpaces,
  };
  // The doc is in its new home before its spot there is: the question stays as it was agreed.
  const [agreed, setAgreed] = useState<typeof live | null>(null);
  const shown = agreed ?? live;
  const { title, known } = shown;
  const arranging = useArrangingState();

  const move = async () => {
    if (chosen === null || agreed !== null || !known) {
      return;
    }
    setAgreed(live);
    setFailure(null);
    const to = {
      kind: "space",
      spaceId: chosen.id,
      folderId: dropped?.folderId ?? null,
    } as const;
    onItsWay(true);
    const error = await docs.moveDocHome(doc.id, to, dropped?.after ?? null);
    onItsWay(false);
    if (error === null) {
      arranging?.moved(doc.id, to);
      onDone();
    } else {
      setAgreed(null);
      setFailure(error);
    }
  };

  return (
    <DialogContent className="gap-0 p-0 sm:max-w-[540px]">
      <DialogHeader className="gap-1 px-6 pt-5 pb-3">
        <DialogTitle>
          {dropped !== undefined
            ? `Move “${title}” to ${shown.chosen?.name ?? "this Space"}?`
            : shown.fromSpace === null
              ? `Move “${title}” to a Space`
              : `Move “${title}” to ${shown.chosen?.name ?? "another Space"}`}
        </DialogTitle>
        <DialogDescription id={labelId} className={dropped === undefined ? "text-sm" : "sr-only"}>
          {dropped === undefined
            ? "Choose the Space. You can only pick Spaces where you can edit."
            : "Nothing moves until you agree."}
        </DialogDescription>
      </DialogHeader>
      {dropped !== undefined ? null : (
        <RadioGroup
          aria-labelledby={labelId}
          value={chosenId}
          onValueChange={(value) => setChosenId(typeof value === "string" ? value : null)}
          className="flex flex-col gap-0 px-4"
        >
          {targets.map((space) => (
            <label
              key={space.id}
              className={cn(
                "flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-2.5",
                space.id === chosenId && "bg-accent",
              )}
            >
              <RadioGroupItem value={space.id} />
              <SpaceIcon
                aria-hidden="true"
                className={cn(
                  "size-[15px] shrink-0",
                  space.id === chosenId ? "text-foreground" : "text-muted-foreground",
                )}
              />
              <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                {space.name}
              </span>
              <span className="text-detail text-muted-foreground">
                {memberCountLabel(space.memberCount)}
              </span>
            </label>
          ))}
        </RadioGroup>
      )}
      {shown.chosen === null ? (
        dropped === undefined ? null : (
          <p className="px-6 text-sm text-foreground/85">This Space is not available any more.</p>
        )
      ) : (
        <div className="px-6 pt-4 pb-1">
          <section
            aria-label="Who can open it after the move"
            className="flex flex-col gap-2.5 rounded-lg border border-border bg-muted/50 px-4 py-3.5"
          >
            <h3 className="text-sm font-semibold text-foreground">
              Who can open it after the move
            </h3>
            {shown.fromSpace === null ? (
              <IntoSpaceBox target={shown.chosen} shared={shown.shared} losses={shown.intoSpace} />
            ) : (
              <BetweenSpacesBox
                source={shown.fromSpace}
                target={shown.chosen}
                lost={shown.betweenSpaces}
              />
            )}
          </section>
        </div>
      )}
      <div className="px-6 pt-2 text-detail">
        <Notice text={failure} />
      </div>
      <DialogFooter className="px-6 pt-3 pb-5">
        <DialogClose render={<Button variant="outline" type="button" />}>Cancel</DialogClose>
        <Button
          disabled={shown.chosen === null || agreed !== null || !known}
          onClick={() => void move()}
        >
          {shown.chosen === null ? "Move" : `Move to ${shown.chosen.name}`}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}

/** Who can open a document in a Space whose one member is the person moving it there. */
const onlyYouIn = (spaceName: string) => `Only you, until you add people to ${spaceName}.`;

const boxText = "text-sm text-foreground/85";

/** A document from outside a Space (A6a): who has it now and loses it, and the public link. */
function IntoSpaceBox({
  target,
  shared,
  losses,
}: {
  target: { readonly name: string; readonly memberCount: number };
  /** The doc is shared by itself now, which the move ends. */
  shared: boolean;
  losses: Losses<ReadonlyArray<MoveLoss>>;
}) {
  const opening =
    target.memberCount === 1
      ? onlyYouIn(target.name)
      : `Only ${membersCount(target.memberCount)} of ${target.name}, each with their Space role.`;
  if (losses.status === "checking") {
    return (
      <p role="status" className={boxText}>
        {opening} Checking who has it now…
      </p>
    );
  }
  if (losses.status === "failed") {
    return (
      <>
        <p className={boxText}>{opening}</p>
        <LossesFailed message={losses.message} />
      </>
    );
  }
  if (!shared) {
    return (
      <p className={boxText}>
        {opening}
        {target.memberCount === 1 ? null : " Right now only you can open it."}
      </p>
    );
  }
  if (losses.value.length === 0) {
    return (
      <p className={boxText}>
        {opening} Its own sharing ends; everyone it is shared with is in the Space.
      </p>
    );
  }
  return (
    <>
      <p className={boxText}>{opening} Its own sharing ends:</p>
      <ul aria-label="Who loses access" className="flex flex-col gap-1.5">
        {losses.value.map((loss) => (
          <LossRow key={lossKey(loss)} loss={loss} />
        ))}
      </ul>
    </>
  );
}

const lossKey = (loss: MoveLoss) =>
  loss.kind === "channel"
    ? `channel ${loss.channelId}`
    : loss.kind === "person"
      ? `person ${loss.userId}`
      : "public-link";

function LossRow({ loss }: { loss: MoveLoss }) {
  let icon: ReactNode;
  let text: string;
  let note: string | null = null;
  if (loss.kind === "channel") {
    icon = (
      <span
        aria-hidden="true"
        className="flex size-5 shrink-0 items-center justify-center rounded-sm border border-border bg-background text-muted-foreground"
      >
        <HashIcon className="size-3" />
      </span>
    );
    text = `#${loss.name} loses access`;
    note = loss.people === null ? null : channelPeopleNote(loss.people);
  } else if (loss.kind === "person") {
    icon = (
      <span aria-hidden="true" className="contents">
        <InitialAvatar userId={loss.userId} name={loss.name} size="xs" />
      </span>
    );
    text = `${loss.name} loses access`;
    note = "not in the Space";
  } else {
    icon = (
      <GlobeIcon
        aria-hidden="true"
        strokeWidth={1.8}
        className="size-5 shrink-0 text-muted-foreground"
      />
    );
    text = "The public link stops working";
  }
  return (
    <li className="flex items-center gap-2 text-sm">
      {icon}
      <span className="text-foreground/85">{text}</span>
      {note === null ? null : <span className="text-muted-foreground">· {note}</span>}
    </li>
  );
}

/** A document from another Space (A6a, second state): who gains it, and who loses it by name. */
function BetweenSpacesBox({
  source,
  target,
  lost,
}: {
  source: string;
  target: { readonly name: string; readonly memberCount: number };
  lost: Losses<ReadonlyArray<string>>;
}) {
  const gain =
    target.memberCount === 1
      ? onlyYouIn(target.name)
      : `The ${memberCountLabel(target.memberCount)} of ${target.name} gain access, each with their ${target.name} role.`;
  if (lost.status === "failed") {
    return (
      <>
        <p className={boxText}>{gain}</p>
        <LossesFailed message={lost.message} />
      </>
    );
  }
  const names = lost.status === "known" ? lost.value : null;
  return (
    <>
      <p className={boxText}>{gain}</p>
      <p role={names === null ? "status" : undefined} className={boxText}>
        {names === null
          ? "Checking who loses access…"
          : names.length === 0
            ? `Everyone in ${source} is also in ${target.name}: nobody loses access.`
            : `${peopleCount(names.length)} in ${source} who ${
                names.length === 1 ? "isn't" : "aren't"
              } in ${target.name} lose${names.length === 1 ? "s" : ""} access: ${names.join(", ")}.`}
      </p>
    </>
  );
}

/** Who loses access could not be read: the change waits until it can. */
function LossesFailed({ message }: { message: string }) {
  return (
    <div className="flex flex-col gap-1 text-detail">
      <Notice text={message} />
      <p className="text-muted-foreground">
        Zeke needs to know who loses access first. Close this and try again.
      </p>
    </div>
  );
}

/** Move to Personal (A6b): names each member of the Space, besides the owner, who loses access. */
function MakePrivateDialog({
  doc,
  spot,
  docs,
  onClose,
}: {
  doc: DocEncoded | null;
  /** Where in Personal it was dropped; on top without one. */
  spot: Partial<DocSpot>;
  docs: DocsController;
  onClose: () => void;
}) {
  const spaceId = doc?.spaceId ?? null;
  const { members, failure } = useSpaceMembers(docs.spaces, spaceId, { fresh: true });
  const space = docs.spaces.summaryOf(spaceId);
  const lost = lossesOf<ReadonlyArray<SpaceMember>>(
    [{ failure, read: members !== undefined }],
    () =>
      doc === null || members === undefined ? [] : lossesOfMakingPrivate(members, doc.ownerId),
  );
  const arranging = useArrangingState();
  // As in `MoveForm`: once agreed, the question stays as it was until the move is done.
  const [agreed, setAgreed] = useState<Confirmation | null>(null);
  if (doc === null && agreed !== null) {
    setAgreed(null);
  }
  const live: Confirmation | null =
    doc === null
      ? null
      : {
          title: `Move “${docTitleOf(doc.title)}” to Personal?`,
          description: `You made this doc. It moves out of ${
            space?.name ?? "its Space"
          } into Personal, and only you will be able to open it.`,
          body: <PrivateLosses lost={lost} />,
          confirmLabel: "Move to Personal",
          disabled: lost.status !== "known",
          onConfirm: async () => {
            const to = { kind: "personal", folderId: spot.folderId ?? null } as const;
            setAgreed(live);
            const error = await docs.moveDocHome(doc.id, to, spot.after ?? null);
            if (error === null) {
              arranging?.moved(doc.id, to);
              onClose();
            } else {
              setAgreed(null);
            }
            return error;
          },
        };
  return (
    <ConfirmDialog
      confirmation={live === null ? null : (agreed ?? live)}
      onClose={() => {
        // On its way: it closes once the move is done.
        if (agreed === null) onClose();
      }}
    />
  );
}

function PrivateLosses({ lost: losses }: { lost: Losses<ReadonlyArray<SpaceMember>> }) {
  if (losses.status === "checking") {
    return (
      <p role="status" className="text-detail text-muted-foreground">
        Checking who loses access…
      </p>
    );
  }
  if (losses.status === "failed") {
    return <LossesFailed message={losses.message} />;
  }
  const lost = losses.value;
  return (
    <div className="flex flex-col gap-2">
      <h3 className="text-detail font-semibold text-foreground">
        {lost.length === 0 ? "Nobody else loses access" : peopleLoseAccess(lost.length)}
      </h3>
      {lost.length === 0 ? null : (
        <ul aria-label="Who loses access" className="flex flex-col gap-1.5">
          {lost.map((member) => (
            <li key={member.userId} className="flex items-center gap-2 text-sm">
              <span aria-hidden="true" className="contents">
                <InitialAvatar userId={member.userId} name={member.name} size="xs" />
              </span>
              <span className="text-foreground/85">{member.name}</span>
            </li>
          ))}
        </ul>
      )}
      <p className="pt-1 text-detail text-muted-foreground">
        Anyone who has it open is told straight away. Comments and version history stay with the
        doc.
      </p>
    </div>
  );
}
