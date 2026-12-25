import {
  listStudioPrivateFileNames,
  studioWorktreeIncludeFile,
} from "@zeke/shared/studioPrivateFiles";
import { type ReactNode, useId } from "react";
import {
  copiesNewEnvFiles,
  isApartFromSetting,
  privateFileDecisions,
  type PrivateFilesDrawer,
  type PrivateFilesEdits,
} from "../../lib/studioPrivateFileChoices.ts";
import { Button } from "../ui/button.tsx";
import { Checkbox } from "../ui/checkbox.tsx";

const rowClass = "flex min-h-10.5 items-center gap-2.5 px-3 py-2";

/** The buttons that had the focus are gone once a waiting file is decided about. */
const focusWhenShown = (element: HTMLElement | null) => element?.focus();

function FileName({ children }: { readonly children: string }) {
  return (
    <span className="min-w-0 flex-1 font-mono text-detail wrap-anywhere text-foreground">
      {children}
    </span>
  );
}

function Hint({ id, children }: { readonly id?: string; readonly children: ReactNode }) {
  return (
    <p id={id} className="text-detail wrap-anywhere text-muted-foreground">
      {children}
    </p>
  );
}

/**
 * The drawer's part about private files: one tick per env file found, or the
 * files the repo's own `.worktreeinclude` lists, where one that is new since
 * the repo was attached has to be allowed or declined by itself. Shows
 * nothing when there is nothing to say.
 */
export function StudioPrivateFilesSection({
  drawer,
  disabled,
  onEdit,
}: {
  readonly drawer: PrivateFilesDrawer;
  readonly disabled: boolean;
  readonly onEdit: (edits: PrivateFilesEdits) => void;
}) {
  const headingId = useId();
  const alwaysNoteId = useId();
  const { found, isNewRepo, setting, edits } = drawer;
  if (found.files.length === 0 && found.refused.length === 0) {
    return null;
  }
  const isListedByRepo = found.source === "worktreeinclude";
  const decisions = privateFileDecisions(drawer);
  const wasWaiting = privateFileDecisions({
    ...drawer,
    edits: { ...edits, decisions: new Map() },
  });
  const isWaiting = [...decisions.values()].includes(null);
  const decide = (file: string, isCopied: boolean) =>
    onEdit({ ...edits, decisions: new Map(edits.decisions).set(file, isCopied) });

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-2.5">
      <div className="flex flex-col gap-0.5">
        <h3 id={headingId} className="text-sm font-semibold text-foreground">
          {isListedByRepo || found.files.length === 0
            ? "Private files for new worktrees"
            : "Copy private files into new worktrees?"}
        </h3>
        {found.files.length === 0 ? null : (
          <Hint>
            {isListedByRepo ? (
              <>
                This repo has a <span className="font-mono">{studioWorktreeIncludeFile}</span> file,
                so Zeke uses its list instead of asking. Copies stay on this Mac, and agents working
                there can read them.
              </>
            ) : (
              "Git leaves these out, so the app may not start without them. Copies stay on this Mac, and agents working there can read them."
            )}
          </Hint>
        )}
      </div>
      {found.files.length === 0 ? null : (
        <ul className="flex max-h-64 flex-col divide-y divide-border overflow-y-auto rounded-md border border-input">
          {found.files.map((file) => {
            const decision = decisions.get(file) ?? null;
            return (
              <li key={file} className="shrink-0">
                {isListedByRepo && isNewRepo ? (
                  <div className={rowClass}>
                    <FileName>{file}</FileName>
                  </div>
                ) : decision === null ? (
                  <div className={rowClass}>
                    <FileName>{file}</FileName>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={`Don't copy ${file}`}
                      disabled={disabled}
                      onClick={() => decide(file, false)}
                    >
                      Don&rsquo;t copy
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      aria-label={`Allow ${file}`}
                      disabled={disabled}
                      onClick={() => decide(file, true)}
                    >
                      Allow
                    </Button>
                  </div>
                ) : (
                  <label className={rowClass}>
                    <Checkbox
                      ref={wasWaiting.get(file) === null ? focusWhenShown : undefined}
                      checked={decision}
                      disabled={disabled}
                      onCheckedChange={(checked) => decide(file, checked === true)}
                    />
                    <FileName>{file}</FileName>
                  </label>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {found.files.length === 0 ? null : isListedByRepo ? (
        <Hint>
          {copiesNewEnvFiles(drawer)
            ? "If the list grows, new env files are copied too. Other new files aren't until you allow them."
            : isWaiting
              ? "New files on the list aren't copied until you allow them."
              : "If the list grows, the new files aren't copied until you allow them."}
        </Hint>
      ) : (
        <div className="flex flex-col px-3 pt-1">
          <label className="flex items-center gap-2.5 text-sm text-foreground">
            <Checkbox
              aria-describedby={alwaysNoteId}
              checked={edits.always ?? setting}
              disabled={disabled}
              onCheckedChange={(checked) => onEdit({ ...edits, always: checked === true })}
            />
            Always do this for repos I link
          </label>
          <div className="flex flex-col items-start gap-1.5 pl-6.5">
            <Hint id={alwaysNoteId}>
              {isApartFromSetting(drawer)
                ? "This repo keeps its own choice, so private files that appear later aren't copied."
                : "You can turn this off in Settings › Studio"}
            </Hint>
            {isApartFromSetting(drawer) ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={disabled}
                onClick={() => onEdit({ ...edits, always: true })}
              >
                Copy new ones here too
              </Button>
            ) : null}
          </div>
        </div>
      )}
      {found.refused.length > 0 ? (
        <Hint>
          Can&rsquo;t be copied, because they aren&rsquo;t ordinary files inside this repo:{" "}
          {listStudioPrivateFileNames(found.refused, 5)}.
        </Hint>
      ) : null}
      {found.isComplete ? null : (
        <Hint>There may be more. This repo has too many files to look through them all.</Hint>
      )}
    </section>
  );
}
