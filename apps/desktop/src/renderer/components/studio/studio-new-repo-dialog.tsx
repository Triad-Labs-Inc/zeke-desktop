import type { StudioProjectCodebase } from "@zeke/shared";
import { isNewStudioRepositoryName } from "@zeke/shared/studioState";
import { type FormEvent, useEffect, useId, useState } from "react";
import type { StudioNewRepositoryOptions, StudioPublishProblem } from "../../../studioIpc.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { Button } from "../ui/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog.tsx";
import { Input } from "../ui/input.tsx";
import { Label } from "../ui/label.tsx";
import { RadioGroup, RadioGroupItem } from "../ui/radio-group.tsx";

type Place = "github_private" | "nowhere";

const githubNotes: Readonly<Record<StudioNewRepositoryOptions["github"], string>> = {
  ready: "Only you can see it there.",
  no_gh: "Needs GitHub CLI. Install it and sign in, then open this again.",
  not_authenticated: "Sign in to GitHub CLI (gh auth login), then open this again.",
};

const publishWords: Readonly<
  Record<
    StudioPublishProblem["kind"],
    { readonly title: (name: string) => string; readonly next: string }
  >
> = {
  not_there: {
    title: (name) => `${name} isn’t on GitHub`,
    next: "You can put it on GitHub later.",
  },
  not_sent: {
    title: (name) => `${name} is on GitHub, but your files weren’t sent`,
    next: "You can push them later.",
  },
  unknown: {
    title: () => "GitHub took too long to answer",
    next: "Look on GitHub before you try again: it may be there.",
  },
};

/**
 * A new repo: its name, where it goes, and whether GitHub gets a private copy.
 * The button names what it does, and nothing leaves this computer before it is
 * pressed. A repo GitHub refused is still there and linked, and the dialog says so.
 */
export function StudioNewRepoDialog({
  projectId,
  projectName,
  onCreated,
  onClose,
}: {
  readonly projectId: string | null;
  readonly projectName: string;
  /** Called once with the new repo, linked already, right before this closes. */
  readonly onCreated: (codebase: StudioProjectCodebase) => void;
  readonly onClose: () => void;
}) {
  const actions = useStudioStore((s) => s.actions);
  const [github, setGithub] = useState<StudioNewRepositoryOptions["github"] | null>(null);
  const [name, setName] = useState("");
  const [parentPath, setParentPath] = useState<string | null>(null);
  const [chosenPlace, setChosenPlace] = useState<Place | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Made and linked, but not all of it is on GitHub: the person reads why before going on. */
  const [unpublished, setUnpublished] = useState<{
    readonly codebase: StudioProjectCodebase;
    readonly problem: StudioPublishProblem;
  } | null>(null);
  const nameId = useId();
  const nameHelpId = useId();
  const whereId = useId();
  const placeId = useId();

  useEffect(() => {
    let isCurrent = true;
    void actions.newRepositoryOptions().then((result) => {
      if (isCurrent) {
        setGithub(result.ok ? result.data.github : "no_gh");
      }
    });
    return () => {
      isCurrent = false;
    };
  }, [actions]);

  const trimmed = name.trim();
  const isNameBad = trimmed !== "" && !isNewStudioRepositoryName(trimmed);
  const place: Place = github === "ready" ? (chosenPlace ?? "github_private") : "nowhere";
  const isBlocked =
    pending || github === null || trimmed === "" || isNameBad || parentPath === null;

  const finish = (codebase: StudioProjectCodebase) => {
    onCreated(codebase);
    onClose();
  };

  const chooseFolder = async () => {
    setError(null);
    const picked = await actions.pickNewRepositoryPlace();
    if (!picked.ok) {
      setError(picked.message);
    } else if (picked.data !== null) {
      setParentPath(picked.data.parentPath);
    }
  };

  const create = async (event: FormEvent) => {
    event.preventDefault();
    if (isBlocked) return;
    setPending(true);
    setError(null);
    const result = await actions.createRepository({
      projectId,
      name: trimmed,
      parentPath,
      publishTo: place,
    });
    setPending(false);
    if (!result.ok) {
      setError(result.message);
    } else if (result.data.publishProblem === null) {
      finish(result.data.codebase);
    } else {
      setUnpublished({ codebase: result.data.codebase, problem: result.data.publishProblem });
    }
  };

  const close = () => {
    if (pending) return;
    if (unpublished === null) {
      onClose();
    } else {
      finish(unpublished.codebase);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      {/* `ph-no-capture`: folder paths never reach session replay (`lib/analytics.ts`). */}
      <DialogContent className="ph-no-capture sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            {unpublished === null
              ? "Create a new repo"
              : publishWords[unpublished.problem.kind].title(unpublished.codebase.name)}
          </DialogTitle>
          <DialogDescription>
            {unpublished === null
              ? `It is linked to ${projectName}, so agents can read it and work in their own copies.`
              : `It was created on this computer and linked, so work can start. ${publishWords[unpublished.problem.kind].next}`}
          </DialogDescription>
        </DialogHeader>
        {unpublished === null ? (
          <form onSubmit={(event) => void create(event)} className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={nameId}>Name</Label>
              <Input
                id={nameId}
                autoFocus
                value={name}
                maxLength={100}
                spellCheck={false}
                autoComplete="off"
                placeholder="launch-site"
                disabled={pending}
                aria-invalid={isNameBad}
                aria-describedby={isNameBad ? nameHelpId : undefined}
                onValueChange={setName}
              />
              {isNameBad ? (
                <p id={nameHelpId} className="text-detail text-destructive">
                  Use letters, numbers, dots, dashes and underscores.
                </p>
              ) : null}
            </div>
            <div role="group" aria-labelledby={whereId} className="flex flex-col gap-1.5">
              <span id={whereId} className="text-sm font-medium">
                Where
              </span>
              <div className="flex items-center gap-3 rounded-md border border-border bg-card-fill py-1.5 pr-1.5 pl-3">
                <span
                  title={parentPath ?? undefined}
                  className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground [direction:rtl] [text-align:left]"
                >
                  <bdi>
                    {parentPath === null
                      ? "No folder chosen"
                      : `${parentPath}/${isNameBad ? "" : trimmed}`}
                  </bdi>
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={pending}
                  onClick={() => {
                    void chooseFolder();
                  }}
                >
                  {parentPath === null ? "Choose…" : "Change…"}
                </Button>
              </div>
            </div>
            <div className="flex flex-col gap-2">
              <span id={placeId} className="text-sm font-medium">
                GitHub
              </span>
              <RadioGroup
                aria-labelledby={placeId}
                value={place}
                onValueChange={(value) => {
                  setChosenPlace(value === "nowhere" ? "nowhere" : "github_private");
                }}
              >
                <label className="flex items-start gap-2.5 text-sm">
                  <RadioGroupItem
                    value="github_private"
                    disabled={pending || github !== "ready"}
                    className="mt-0.5"
                  />
                  <span className="flex flex-col">
                    Private on GitHub
                    <span className="text-detail text-muted-foreground">
                      {github === null ? "Checking GitHub CLI…" : githubNotes[github]}
                    </span>
                  </span>
                </label>
                <label className="flex items-start gap-2.5 text-sm">
                  <RadioGroupItem value="nowhere" disabled={pending} className="mt-0.5" />
                  Only on this computer
                </label>
              </RadioGroup>
            </div>
            {error === null ? null : (
              <p role="alert" className="text-detail wrap-anywhere text-destructive">
                {error}
              </p>
            )}
            <DialogFooter>
              <Button type="button" variant="outline" disabled={pending} onClick={close}>
                Cancel
              </Button>
              <Button type="submit" disabled={isBlocked}>
                {pending
                  ? "Creating…"
                  : place === "github_private"
                    ? "Create on GitHub"
                    : "Create repo"}
              </Button>
            </DialogFooter>
          </form>
        ) : (
          <>
            {unpublished.problem.detail === null ? null : (
              <p role="alert" className="text-detail wrap-anywhere text-destructive">
                {unpublished.problem.detail}
              </p>
            )}
            <DialogFooter>
              <Button type="button" onClick={close}>
                Continue
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
