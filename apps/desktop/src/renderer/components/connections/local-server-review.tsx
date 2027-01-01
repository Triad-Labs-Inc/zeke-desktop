import { DownloadIcon, LockIcon, type LucideIcon, TriangleAlertIcon } from "lucide-react";
import { type RefObject, useEffect, useRef } from "react";
import type { ConnectionEncoded } from "../../../connectionsIpc.ts";
import type { LocalServerSetup, ReadyReview } from "../../lib/useLocalServerSetup.ts";
import { Notice } from "../notice.tsx";
import { SettingsCard } from "../settings-rows.tsx";
import { Button } from "../ui/button.tsx";
import { BackButton, ConnectionGroup } from "./connection-parts.tsx";
import { LocalServerSheetTable } from "./local-server-sheet.tsx";

/** The page where the person says yes to a program (board b10L). Nothing ran before it. */
export function LocalServerReview({
  setup,
  review,
  isChange = false,
  titleId,
  title,
  onTrusted,
  onDecline,
}: {
  setup: LocalServerSetup;
  review: ReadyReview;
  /** Another command for a tool that is there already. */
  isChange?: boolean;
  titleId: string;
  title: RefObject<HTMLHeadingElement | null>;
  onTrusted: (connection: ConnectionEncoded) => void;
  onDecline: () => void;
}) {
  const { isTrusting } = setup;
  // Also when it has to be read once more.
  const shownId = useRef<string | null>(null);
  const { reviewId } = review;
  useEffect(() => {
    if (shownId.current !== reviewId) {
      shownId.current = reviewId;
      title.current?.focus();
    }
  }, [title, reviewId]);
  const trust = async () => {
    const connection = await setup.trust();
    if (connection !== null) {
      onTrusted(connection);
    }
  };
  const typed = new Set([...setup.typed].flatMap(([name, value]) => (value === "" ? [] : [name])));
  return (
    <div className="flex flex-col gap-7">
      <div className="flex flex-col gap-4">
        <BackButton text="Change the command" disabled={isTrusting} onBack={setup.backToForm} />
        <div className="flex flex-col gap-1">
          <h1
            ref={title}
            id={titleId}
            tabIndex={-1}
            className="font-display text-2xl font-bold wrap-anywhere outline-hidden"
          >
            Let {review.name} run on this computer?
          </h1>
          <p className="text-muted-foreground">
            {isChange
              ? "None of this has run yet. This is exactly what Zeke will start."
              : "Nothing has run yet. This is exactly what Zeke will start."}
          </p>
        </div>
      </div>
      <Notice text={setup.notice} />
      <SettingsCard className="gap-4 border-control-border p-4.5">
        <LocalServerSheetTable
          sheet={review.sheet}
          values={review.values}
          typed={typed}
          projects={review.projects}
        />
        <div className="flex flex-col gap-3">
          <Fact icon={TriangleAlertIcon}>
            It can open and change anything you can on this computer, not only this folder.
          </Fact>
          {review.sheet.packages.length === 0 ? null : (
            <Fact icon={DownloadIcon}>
              It downloads that version. What the version needs itself can still change.
            </Fact>
          )}
          <Fact icon={LockIcon}>
            If the command, its script, the folder or the list of values changes, Zeke stops it and
            asks you again.
          </Fact>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button disabled={isTrusting} onClick={() => void trust()}>
            Trust and start
          </Button>
          <Button variant="outline" disabled={isTrusting} onClick={onDecline}>
            {isChange ? "Keep it as it was" : "Don’t add"}
          </Button>
        </div>
      </SettingsCard>
      {isChange ? null : (
        <ConnectionGroup title="After it starts">
          <p className="text-muted-foreground">
            Zeke lists the tools it offers, all set to Ask. You choose what agents may do, as with
            any app that isn’t listed.
          </p>
        </ConnectionGroup>
      )}
    </div>
  );
}

function Fact({ icon: Icon, children }: { icon: LucideIcon; children: string }) {
  return (
    <p className="flex items-start gap-3 text-sm leading-5">
      <Icon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
      {children}
    </p>
  );
}
