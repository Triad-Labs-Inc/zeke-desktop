import { customEmojiImageOf } from "@zeke/shared/customEmojiImages";
import {
  customEmojiMaxBytes,
  customEmojiNameMaxLength,
  customEmojiNameProblem,
} from "@zeke/shared/customEmojiNames";
import { ImagePlusIcon } from "lucide-react";
import { type ChangeEvent, type DragEvent, useEffect, useId, useRef, useState } from "react";
import { customEmojiSetOf, type ShownCustomEmoji } from "../lib/customEmoji.ts";
import {
  addedByWords,
  addedOnWords,
  emojiImageProblemSentence,
  emojiNameProblemSentence,
  importProgressWords,
  importResultLines,
  leftOutReasonWords,
  matchesEmojiSearch,
  suggestedEmojiName,
} from "../lib/emojiSettings.ts";
import type { CustomEmojiController, CustomEmojiItem } from "../lib/useCustomEmoji.ts";
import type { SettingsController } from "../lib/useSettings.ts";
import { CustomEmojiImage } from "./custom-emoji.tsx";
import { Notice } from "./notice.tsx";
import { SlackMark } from "./slack-mark.tsx";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "./ui/alert-dialog.tsx";
import { Button } from "./ui/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog.tsx";
import { Input } from "./ui/input.tsx";
import { Progress } from "./ui/progress.tsx";
import { SearchInput } from "./ui/search-input.tsx";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "./ui/table.tsx";

/**
 * Settings › Emoji, a section of the selected workspace's, listed for
 * everyone but guests (`settingsSections.ts`): the workspace's custom
 * emoji, Add emoji (everyone listed), Remove (the owner and admins any, a
 * member their own: each emoji's `canRemove`), and, for the owner and
 * admins, the one-time import of Slack's emoji, which can be pressed
 * again to pick up new ones. Every action needs the server; its failure
 * shows where it was taken. While this section is on screen the main
 * process reads the import too (`showCustomEmojiSettings`).
 */
export function EmojiSettings({
  customEmoji,
  settings,
  workspaceName,
}: {
  customEmoji: CustomEmojiController;
  settings: SettingsController;
  workspaceName: string;
}) {
  const workspace = customEmoji.view?.workspace ?? null;
  const [search, setSearch] = useState("");
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<CustomEmojiItem | null>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const allId = useId();
  const shown = customEmojiSetOf(customEmoji.view);
  const { act } = customEmoji;

  // While this section is on screen, the main process reads the import too.
  useEffect(() => {
    void act(() => window.zeke.showCustomEmojiSettings(true));
    return () => {
      void window.zeke.showCustomEmojiSettings(false).catch(() => {});
    };
  }, [act]);

  if (workspace === null) {
    return null;
  }
  const listed = workspace.emoji.filter((emoji) => matchesEmojiSearch(emoji, search));
  const byId = new Map(shown.emoji.map((emoji) => [emoji.id, emoji]));
  return (
    <div className="flex flex-col gap-8">
      <Notice text={customEmoji.notice} />
      {workspace.canImport ? (
        <SlackImport customEmoji={customEmoji} settings={settings} workspaceName={workspaceName} />
      ) : null}
      <section aria-labelledby={allId} className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <h2 id={allId} className="flex-1 text-sm/5 font-medium">
            All emoji{" "}
            <span className="font-normal text-muted-foreground">
              {workspace.emoji.length} of {workspace.limit.toLocaleString("en")}
            </span>
          </h2>
          <SearchInput
            label="Search emoji"
            className="w-56"
            value={search}
            onValueChange={setSearch}
          />
          {workspace.canAdd ? (
            <Button
              ref={addButton}
              variant="outline"
              disabled={workspace.emoji.length >= workspace.limit}
              onClick={() => setAdding(true)}
            >
              Add emoji
            </Button>
          ) : null}
        </div>
        {workspace.status === "unreachable" ? (
          <div className="flex flex-wrap items-center gap-3">
            <p role="alert">Zeke could not load the emoji.</p>
            <Button
              variant="outline"
              pendingAnnouncement="Loading"
              onClick={() => customEmoji.act(() => window.zeke.refreshCustomEmoji())}
            >
              Try again
            </Button>
          </div>
        ) : null}
        {workspace.status === "loading" && workspace.emoji.length === 0 ? (
          <p role="status" className="text-muted-foreground">
            Loading the emoji…
          </p>
        ) : workspace.emoji.length === 0 ? (
          <p className="text-muted-foreground">No custom emoji yet.</p>
        ) : listed.length === 0 ? (
          <p className="text-muted-foreground">No emoji has that name.</p>
        ) : (
          <Table aria-label="Custom emoji">
            <TableHeader>
              <TableRow>
                <TableHead className="w-12">
                  <span className="sr-only">Image</span>
                </TableHead>
                <TableHead>Name</TableHead>
                <TableHead className="w-44">Added by</TableHead>
                <TableHead className="w-24">Added</TableHead>
                <TableHead className="w-24">
                  <span className="sr-only">Remove</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {listed.map((emoji) => (
                <EmojiRow
                  key={emoji.id}
                  emoji={emoji}
                  image={byId.get(emoji.id)}
                  removing={workspace.removing.includes(emoji.id)}
                  onRemove={() => setRemoving(emoji)}
                />
              ))}
            </TableBody>
          </Table>
        )}
        <p className="text-[13px]/[18px] text-muted-foreground">
          Newest first. Everyone but guests can add emoji; owners and admins can remove any of them,
          and members the ones they added.
        </p>
      </section>
      <AddEmojiDialog
        open={adding}
        customEmoji={customEmoji}
        onClose={() => setAdding(false)}
        finalFocus={() => addButton.current}
      />
      <RemoveEmojiDialog
        emoji={removing}
        customEmoji={customEmoji}
        onClose={() => setRemoving(null)}
      />
    </div>
  );
}

/** One emoji of the table. */
function EmojiRow({
  emoji,
  image,
  removing,
  onRemove,
}: {
  emoji: CustomEmojiItem;
  image: ShownCustomEmoji | undefined;
  removing: boolean;
  onRemove: () => void;
}) {
  return (
    <TableRow>
      <TableCell>
        {/* Still, so a list of hundreds never animates at once. */}
        {image === undefined ? null : <CustomEmojiImage emoji={image} still className="size-7" />}
      </TableCell>
      <TableCell>
        <p className="truncate">
          <span className="font-mono">:{emoji.name}:</span>
          {emoji.animated ? <span className="ml-2 text-muted-foreground">Animated</span> : null}
        </p>
        {emoji.aliases.length === 0 ? null : (
          <p className="truncate text-[13px]/[18px] text-muted-foreground">
            Also {emoji.aliases.map((alias) => `:${alias}:`).join(" ")}
          </p>
        )}
      </TableCell>
      <TableCell>
        <span className="flex min-w-0 items-center gap-1.5">
          {emoji.source === "slack" ? (
            <SlackMark aria-hidden="true" className="size-3.5 shrink-0" />
          ) : null}
          <span className="truncate">{addedByWords(emoji)}</span>
        </span>
      </TableCell>
      <TableCell className="text-muted-foreground">{addedOnWords(emoji.addedAt)}</TableCell>
      <TableCell className="text-right">
        {emoji.canRemove ? (
          <Button
            variant="ghost"
            disabled={removing}
            aria-label={`Remove :${emoji.name}:`}
            onClick={onRemove}
          >
            {removing ? "Removing…" : "Remove"}
          </Button>
        ) : null}
      </TableCell>
    </TableRow>
  );
}

/**
 * The import of Slack's emoji (owners and admins): where they stand with
 * Slack, Import (or Import again, which adds only new ones), the progress
 * of one running, and the last result.
 */
function SlackImport({
  customEmoji,
  settings,
  workspaceName,
}: {
  customEmoji: CustomEmojiController;
  settings: SettingsController;
  workspaceName: string;
}) {
  const workspace = customEmoji.view?.workspace ?? null;
  const titleId = useId();
  if (workspace === null) {
    return null;
  }
  const slackImport = workspace.slackImport;
  const run = slackImport?.run ?? null;
  const readiness = slackImport?.readiness ?? null;
  const failure = workspace.importFailure;
  const { accountId, workspaceId } = workspace;
  const connectOwn = () =>
    customEmoji.act(async () => {
      await window.zeke.connectOwnSlack(accountId, workspaceId, true);
      return window.zeke.dismissCustomEmojiFailure("import");
    });
  const startImport = () =>
    customEmoji.act(() => window.zeke.importSlackEmoji(accountId, workspaceId));
  const running = run?.state === "running";
  const description =
    slackImport === null
      ? "Loading…"
      : running
        ? importProgressWords(run)
        : readiness === "not-set-up"
          ? "Slack is not set up on this server."
          : readiness === "not-connected"
            ? "Connect Slack first. Adding your own emoji still works."
            : readiness === "account-needed"
              ? "Connect your own Slack account first. Nobody else needs to connect."
              : readiness === "scope-needed"
                ? `Slack asks you once more, to let Zeke read ${workspaceName}'s custom emoji. Nothing else changes, and nobody else needs to connect again.`
                : run === null
                  ? `Bring ${workspaceName}'s Slack emoji into Zeke.`
                  : "Import again picks up new ones.";
  return (
    <section aria-labelledby={titleId} className="flex flex-col gap-3 rounded-lg border p-4">
      <div className="flex items-start gap-3">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-md border">
          <SlackMark aria-hidden="true" className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <h2 id={titleId} className="text-sm/5 font-medium">
            From Slack
          </h2>
          <p className="text-[13px]/[18px] text-muted-foreground">{description}</p>
        </div>
        {running || slackImport === null ? null : readiness === "ready" ? (
          <Button variant="outline" pendingAnnouncement="Starting" onClick={startImport}>
            {run === null ? "Import" : "Import again"}
          </Button>
        ) : readiness === "scope-needed" ? (
          <Button variant="outline" onClick={connectOwn}>
            Connect your Slack account again
          </Button>
        ) : readiness === "account-needed" ? (
          <Button variant="outline" onClick={connectOwn}>
            Connect your Slack account
          </Button>
        ) : readiness === "not-connected" ? (
          <Button variant="outline" onClick={() => settings.open("slack")}>
            Open Settings › Slack
          </Button>
        ) : null}
      </div>
      {running ? (
        <Progress
          tone="clay"
          aria-label="Importing emoji from Slack"
          value={run.total === 0 ? null : Math.round((run.settled / run.total) * 100)}
        />
      ) : null}
      {failure === null ? null : (
        <div role="alert" className="flex flex-wrap items-center gap-3 text-[13px]/[18px]">
          <p className="min-w-0 flex-1 text-destructive">{failure.sentence}</p>
          {failure.kind === "scope" || failure.kind === "account" ? (
            <Button variant="outline" onClick={connectOwn}>
              {failure.kind === "scope"
                ? "Connect your Slack account again"
                : "Connect your Slack account"}
            </Button>
          ) : null}
        </div>
      )}
      {run !== null && run.state === "done" ? (
        <div className="flex flex-col gap-1 text-[13px]/[18px]">
          {importResultLines(run).map((line) => (
            <p key={line} className="text-muted-foreground">
              {line}
            </p>
          ))}
          {run.leftOut.length === 0 ? null : (
            <ul aria-label="Left out" className="flex flex-col gap-0.5 text-muted-foreground">
              {run.leftOut.map((left) => (
                <li key={left.name}>
                  <span className="font-mono">:{left.name}:</span> {leftOutReasonWords(left.reason)}
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </section>
  );
}

/** Add emoji: an image (chosen or dropped) and a name, checked as they are given. */
function AddEmojiDialog({
  open,
  customEmoji,
  onClose,
  finalFocus,
}: {
  open: boolean;
  customEmoji: CustomEmojiController;
  onClose: () => void;
  finalFocus: () => HTMLElement | null;
}) {
  const workspace = customEmoji.view?.workspace ?? null;
  const busy = workspace?.adding ?? false;
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [imageProblem, setImageProblem] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [nameTouched, setNameTouched] = useState(false);
  const chooser = useRef<HTMLInputElement>(null);
  const nameId = useId();
  const nameHintId = useId();

  // The preview's object URL goes with it.
  useEffect(
    () => () => {
      if (preview !== null) URL.revokeObjectURL(preview);
    },
    [preview],
  );

  const reset = () => {
    setFile(null);
    setPreview(null);
    setImageProblem(null);
    setName("");
    setNameTouched(false);
  };

  const close = () => {
    reset();
    void window.zeke.dismissCustomEmojiFailure("add").catch(() => {});
    onClose();
  };

  const take = async (chosen: File | undefined) => {
    if (chosen === undefined) return;
    // Checked here by its own bytes before anything decodes it: a small
    // file can say a huge picture.
    const bytes =
      chosen.size > customEmojiMaxBytes ? null : new Uint8Array(await chosen.arrayBuffer());
    const checked = bytes === null ? { problem: "too-large" as const } : customEmojiImageOf(bytes);
    setFile(chosen);
    setPreview(null);
    if ("problem" in checked) {
      setImageProblem(emojiImageProblemSentence(checked.problem));
      return;
    }
    setImageProblem(null);
    setPreview(URL.createObjectURL(chosen));
    if (!nameTouched || name === "") {
      setName(suggestedEmojiName(chosen.name));
    }
  };

  const nameProblem = customEmojiNameProblem(name);
  const canAdd =
    workspace !== null && file !== null && imageProblem === null && nameProblem === undefined;

  const add = async () => {
    if (!canAdd || workspace === null || file === null) return;
    const next = await customEmoji.act(() =>
      window.zeke.addCustomEmoji(workspace.accountId, workspace.workspaceId, name, file),
    );
    if (next?.workspace?.addFailure === null && !next.workspace.adding) {
      reset();
      onClose();
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <DialogContent className="sm:max-w-md" finalFocus={finalFocus}>
        <DialogHeader>
          <DialogTitle>Add emoji</DialogTitle>
          <DialogDescription>
            A PNG, JPEG, GIF or WebP of at most 256 KB, for everyone in this workspace. It stays in
            Zeke.
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            void add();
          }}
        >
          <div
            data-emoji-drop=""
            onDragOver={(event: DragEvent) => event.preventDefault()}
            onDrop={(event: DragEvent) => {
              event.preventDefault();
              void take(event.dataTransfer.files[0]);
            }}
            className="flex items-center gap-3 rounded-md border border-dashed p-3"
          >
            <span className="flex size-12 shrink-0 items-center justify-center rounded-md bg-muted">
              {preview === null ? (
                <ImagePlusIcon aria-hidden="true" className="size-5 text-muted-foreground" />
              ) : (
                <img src={preview} alt="The emoji's image" className="size-10 object-contain" />
              )}
            </span>
            <div className="min-w-0 flex-1 text-[13px]/[18px]">
              <p className="truncate">{file === null ? "Drop an image here, or" : file.name}</p>
              <Button
                type="button"
                variant="link"
                className="h-auto p-0"
                onClick={() => chooser.current?.click()}
              >
                {file === null ? "Choose an image" : "Choose another"}
              </Button>
            </div>
            <input
              ref={chooser}
              type="file"
              accept="image/png,image/jpeg,image/gif,image/webp"
              className="hidden"
              aria-label="Image"
              onChange={(event: ChangeEvent<HTMLInputElement>) => {
                void take(event.target.files?.[0]);
                event.target.value = "";
              }}
            />
          </div>
          {imageProblem === null ? null : (
            <p role="alert" className="text-destructive">
              {imageProblem}
            </p>
          )}
          <div className="flex flex-col gap-1.5">
            <label htmlFor={nameId} className="text-[13px]/4 font-medium">
              Name
            </label>
            <div className="flex items-center gap-1 font-mono">
              <span aria-hidden="true">:</span>
              <Input
                id={nameId}
                value={name}
                maxLength={customEmojiNameMaxLength}
                aria-describedby={nameHintId}
                aria-invalid={nameTouched && nameProblem !== undefined ? true : undefined}
                onValueChange={(value: string) => {
                  setName(value.toLowerCase());
                  setNameTouched(true);
                }}
              />
              <span aria-hidden="true">:</span>
            </div>
            <p id={nameHintId} className="text-[13px]/[18px] text-muted-foreground">
              {nameTouched && nameProblem !== undefined
                ? emojiNameProblemSentence(nameProblem)
                : "Lowercase letters, numbers, - and _. People write it as :name:."}
            </p>
          </div>
          {workspace?.addFailure === null || workspace === null ? null : (
            <p role="alert" className="text-destructive">
              {workspace.addFailure}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={close}>
              Cancel
            </Button>
            <Button type="submit" disabled={!canAdd || busy}>
              {busy ? "Adding…" : "Add"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** "Remove :name:?", for the emoji it opened on. */
function RemoveEmojiDialog({
  emoji,
  customEmoji,
  onClose,
}: {
  emoji: CustomEmojiItem | null;
  customEmoji: CustomEmojiController;
  onClose: () => void;
}) {
  const workspace = customEmoji.view?.workspace ?? null;
  const failure =
    emoji !== null && workspace?.removeFailure?.emojiId === emoji.id
      ? workspace.removeFailure.sentence
      : null;
  return (
    <AlertDialog
      open={emoji !== null}
      onOpenChange={(open) => {
        if (!open) {
          void window.zeke.dismissCustomEmojiFailure("remove").catch(() => {});
          onClose();
        }
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Remove :{emoji?.name}:?</AlertDialogTitle>
          <AlertDialogDescription>
            Messages and reactions that used it show “:{emoji?.name}:” as text instead.
            {emoji?.source === "slack" ? " It stays in Slack." : ""}
            {emoji?.addedBy === null || emoji === null ? "" : ` Added by ${emoji.addedBy.name}.`}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {failure === null ? null : (
          <p role="alert" className="text-destructive">
            {failure}
          </p>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            action={async () => {
              if (emoji === null || workspace === null) return false;
              const next = await customEmoji.act(() =>
                window.zeke.removeCustomEmoji(workspace.accountId, workspace.workspaceId, emoji.id),
              );
              const failed = next?.workspace?.removeFailure?.emojiId === emoji.id;
              return next !== undefined && !failed;
            }}
          >
            Remove
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
