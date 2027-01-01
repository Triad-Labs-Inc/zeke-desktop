import { CheckIcon, LockIcon, PlusIcon, TriangleAlertIcon } from "lucide-react";
import { type ReactNode, type RefObject, useEffect, useId, useRef, useState } from "react";
import type { LocalServerDraft, LocalValue } from "../../../localServersIpc.ts";
import type { ConnectionEncoded } from "../../../connectionsIpc.ts";
import { answerOf, noAnswer } from "../../lib/connectionAnswers.ts";
import {
  nameProblem,
  projectsWords,
  refusalWords,
  valueWords,
} from "../../lib/localServerWords.ts";
import { useConnectionProjects, useCurrentProjectId } from "../../lib/useConnectionProjects.ts";
import type { ConnectionsScope } from "../../lib/useConnections.ts";
import {
  type LocalServerSetup,
  useFocusAfterReview,
  useLocalServerSetup,
} from "../../lib/useLocalServerSetup.ts";
import { useMounted } from "../../lib/useMounted.ts";
import { cn } from "../../lib/utils.ts";
import { Notice } from "../notice.tsx";
import { Button } from "../ui/button.tsx";
import { Input } from "../ui/input.tsx";
import { RadioGroup, RadioGroupItem } from "../ui/radio-group.tsx";
import {
  BackButton,
  ConnectionGroup,
  FactRow,
  QuietNotice,
  RowsCard,
  RowWords,
} from "./connection-parts.tsx";
import { LocalServerReview } from "./local-server-review.tsx";

const mono = "font-mono text-xs";

/**
 * Only in the project the person is in, only in `own` ones that its agent has it in, or in every
 * one. A yes to the second is none to the first, should those projects go meanwhile.
 */
export type LocalServerPlaces = "one" | "own" | "all";

/** A new tool on this computer (board b10K). Nothing runs from here. */
export function AddLocalServer({
  scope,
  setup,
  chosen,
  onChoose,
  onlyInIds,
  leftOut,
  onCancel,
}: {
  scope: ConnectionsScope;
  setup: LocalServerSetup;
  /** Where agents can use it; `null` until the person says so. */
  chosen: LocalServerPlaces | null;
  onChoose: (places: LocalServerPlaces) => void;
  /** The only projects that an agent has it in; `null` for everywhere, and for a new one. */
  onlyInIds: ReadonlyArray<string> | null;
  /** What was not taken from the agent's settings, in words. */
  leftOut: string | null;
  onCancel: () => void;
}) {
  const { projects, error, reload } = useConnectionProjects(scope);
  const currentId = useCurrentProjectId();
  const current = projects?.find(({ projectId }) => projectId === currentId) ?? projects?.[0];
  // Not wider than where its agent had it, unless the person says so.
  const own = projects?.filter(({ projectId }) => onlyInIds?.includes(projectId)) ?? [];
  const some = own.length > 0 ? own : current === undefined ? [] : [current];
  const few = own.length > 0 ? "own" : "one";
  // None of its own is left, and no other project takes their place by itself.
  const isUnplaced = onlyInIds !== null && few === "one" && chosen !== "one";
  // Without a project there is only everywhere, and that the person says themselves. What was
  // chosen before a look at the command counts only while it shows here.
  const place =
    projects === undefined
      ? null
      : chosen === "all"
        ? "all"
        : some.length === 0 || isUnplaced
          ? null
          : few;
  const projectIds = place === few ? some.map(({ projectId }) => projectId) : null;
  const baseId = useId();
  return (
    <div className="flex flex-col gap-7">
      <p className="text-muted-foreground">
        For a tool that runs as a program here. Its help page shows the command to use.
      </p>
      {leftOut === null ? null : (
        <QuietNotice
          icon={LockIcon}
          title="Something is missing in this command"
          detail={leftOut}
        />
      )}
      <LocalServerForm
        scope={scope}
        setup={setup}
        connectionId={null}
        canCheck={place !== null}
        onCheck={() => setup.check({ kind: "new", projectIds })}
        onCancel={onCancel}
      >
        <ConnectionGroup title="Where agents can use it">
          {error === null ? null : (
            <div className="flex flex-col items-start gap-3">
              <Notice text={error} />
              <Button variant="outline" onClick={reload}>
                Try again
              </Button>
            </div>
          )}
          {projects === undefined ? null : (
            <RowsCard>
              <RadioGroup
                aria-label="Where agents can use it"
                disabled={setup.isChecking}
                value={place}
                onValueChange={(next) => onChoose(next === few ? few : "all")}
                className="gap-0 divide-y"
              >
                {some.length === 0 ? null : (
                  <label className="flex items-center gap-3 py-3.5">
                    <RadioGroupItem value={few} aria-labelledby={`${baseId}-one`} />
                    <RowWords
                      titleId={`${baseId}-one`}
                      title={
                        some.length === 1
                          ? `Only in ${some[0]?.name ?? ""}`
                          : `Only in ${projectsWords(some.map(({ name }) => name))}`
                      }
                      detail={
                        some.length === 1 ? "Threads in this project" : "Threads in these projects"
                      }
                    />
                  </label>
                )}
                <label className="flex items-center gap-3 py-3.5">
                  <RadioGroupItem value="all" aria-labelledby={`${baseId}-all`} />
                  <RowWords
                    titleId={`${baseId}-all`}
                    title="In every project"
                    detail="Also in threads without one. It still runs in the folder above."
                    wraps
                  />
                </label>
              </RadioGroup>
            </RowsCard>
          )}
        </ConnectionGroup>
      </LocalServerForm>
    </div>
  );
}

/** Another command, folder or values for a tool there is: checked and trusted anew. */
export function ChangeLocalServer({
  scope,
  connectionId,
  draft,
  titleId,
  title,
  onTrusted,
  onBack,
}: {
  scope: ConnectionsScope;
  connectionId: string;
  /** How it is now. */
  draft: LocalServerDraft;
  titleId: string;
  title: RefObject<HTMLHeadingElement | null>;
  onTrusted: (connection: ConnectionEncoded) => void;
  onBack: () => void;
}) {
  const setup = useLocalServerSetup(scope, connectionId, draft);
  useEffect(() => title.current?.focus(), [title]);
  useFocusAfterReview(setup.review, title);
  if (setup.review !== null) {
    return (
      <LocalServerReview
        setup={setup}
        review={setup.review}
        isChange
        titleId={titleId}
        title={title}
        onTrusted={onTrusted}
        onDecline={onBack}
      />
    );
  }
  return (
    <div className="flex flex-col gap-7">
      <div className="flex flex-col gap-4">
        <BackButton label={`Back to ${draft.name}`} text={draft.name} onBack={onBack} />
        <div className="flex flex-col gap-1">
          <h1
            ref={title}
            id={titleId}
            tabIndex={-1}
            className="font-display text-2xl font-bold wrap-anywhere outline-hidden"
          >
            Change how {draft.name} runs
          </h1>
          <p className="text-muted-foreground">
            You check it again before it starts. Until then it stays as it is.
          </p>
        </div>
      </div>
      <LocalServerForm
        scope={scope}
        setup={setup}
        connectionId={connectionId}
        canCheck
        onCheck={() => setup.check({ kind: "change", connectionId })}
        onCancel={onBack}
      />
    </div>
  );
}

function LocalServerForm({
  scope: { accountId, workspaceId },
  setup,
  connectionId,
  canCheck,
  onCheck,
  onCancel,
  children,
}: {
  scope: ConnectionsScope;
  setup: LocalServerSetup;
  /** `null` for a new one. */
  connectionId: string | null;
  canCheck: boolean;
  onCheck: () => Promise<void>;
  onCancel: () => void;
  /** What only a new one asks, under the fields. */
  children?: ReactNode;
}) {
  const { draft, change, refusal, notice, isChecking } = setup;
  const baseId = useId();
  const command = useRef<HTMLInputElement>(null);
  const folder = useRef<HTMLInputElement>(null);
  const [folderNotice, setFolderNotice] = useState<string | null>(null);
  const mounted = useMounted();
  const words = refusal === null ? null : refusalWords(refusal);
  const [isChoosing, setChoosing] = useState(false);
  // Two presses can come before anything is drawn.
  const choosing = useRef(false);
  const chooseFolder = async () => {
    // The button stays as it is: the focus comes back to it from the system's window.
    if (choosing.current) {
      return;
    }
    choosing.current = true;
    setChoosing(true);
    setFolderNotice(null);
    const answer = await answerOf(
      window.zeke.chooseLocalFolder(accountId, workspaceId),
      noAnswer.notChosen,
    );
    choosing.current = false;
    if (!mounted.current) {
      return;
    }
    setChoosing(false);
    if (answer.status === "done" && answer.value !== null) {
      change({ folder: answer.value });
    } else if ("message" in answer) {
      setFolderNotice(answer.message);
    }
  };
  // A refusal after "Check the command" is far above the button, and one after "Trust and start"
  // comes with the form: its field takes the focus.
  const submit = useRef<HTMLButtonElement>(null);
  const hasPressed = useRef(false);
  const isNew = useRef(true);
  const [checks, setChecks] = useState(0);
  const refusedAt = words?.at;
  useEffect(() => {
    const comesWithForm = isNew.current && document.activeElement === document.body;
    isNew.current = false;
    const wasPressed = hasPressed.current && checks > 0;
    if (comesWithForm || wasPressed) {
      hasPressed.current = false;
      const field = refusedAt === "command" ? command : refusedAt === "folder" ? folder : null;
      if (field !== null) {
        field.current?.focus();
      } else if (wasPressed && document.activeElement === document.body) {
        // What had it was held while main looked.
        submit.current?.focus();
      }
    }
  }, [checks, refusedAt]);

  const canSubmit =
    canCheck &&
    !isChecking &&
    // The folder is about to be another one.
    !isChoosing &&
    draft.name.trim() !== "" &&
    draft.commandLine.trim() !== "" &&
    draft.folder.trim() !== "";
  const refusalAt = (at: "command" | "folder" | "values") => (
    // Empty, it stays there for screen readers and leaves no gap.
    <div
      id={`${baseId}-${at}-refusal`}
      role="status"
      className={words?.at === at ? undefined : "sr-only"}
    >
      {words?.at === at ? (
        <RowsCard>
          <FactRow icon={TriangleAlertIcon} title={words.title} detail={words.detail} wrapsTitle />
        </RowsCard>
      ) : null}
    </div>
  );
  return (
    <form
      className="flex flex-col gap-7"
      onSubmit={(event) => {
        event.preventDefault();
        if (canSubmit) {
          void onCheck().then(() => {
            hasPressed.current = true;
            setChecks((count) => count + 1);
          });
        }
      }}
    >
      <fieldset disabled={isChecking} className="flex min-w-0 flex-col gap-7">
        <Field id={`${baseId}-name`} label="Name">
          <Input
            id={`${baseId}-name`}
            value={draft.name}
            onValueChange={(name) => change({ name })}
            maxLength={100}
            autoComplete="off"
            className="text-sm"
          />
        </Field>
        <Field id={`${baseId}-command`} label="Command">
          <Input
            ref={command}
            id={`${baseId}-command`}
            value={draft.commandLine}
            onValueChange={(commandLine) => change({ commandLine })}
            onBlur={(event) => {
              // What appears here would move a button away from under the pointer that is pressing it.
              if (!(event.relatedTarget instanceof HTMLButtonElement)) {
                setup.readCommand();
              }
            }}
            aria-invalid={words?.at === "command"}
            aria-describedby={`${baseId}-command-refusal`}
            maxLength={32_768}
            autoComplete="off"
            spellCheck={false}
            className={mono}
          />
          {refusalAt("command")}
        </Field>
        <Field id={`${baseId}-folder`} label="Folder it runs in">
          <div className="flex items-center gap-2">
            <Input
              ref={folder}
              id={`${baseId}-folder`}
              value={draft.folder}
              onValueChange={(next) => change({ folder: next })}
              aria-invalid={words?.at === "folder"}
              aria-describedby={`${baseId}-folder-refusal`}
              maxLength={4_096}
              autoComplete="off"
              spellCheck={false}
              className={cn("flex-1", mono)}
            />
            <Button
              type="button"
              variant="outline"
              aria-label="Choose the folder"
              onClick={() => void chooseFolder()}
            >
              Choose
            </Button>
          </div>
          <Notice text={folderNotice} />
          {refusalAt("folder")}
        </Field>
        <ConnectionGroup title="Values it needs">
          <Values setup={setup} />
          {refusalAt("values")}
          <p className="text-detail leading-5 text-muted-foreground">
            {connectionId === null
              ? "A value you type here stays on this computer. Zeke gives it only to this tool, and never shows it again."
              : "Zeke never shows a value again. To change one, type a new one over it."}
          </p>
        </ConnectionGroup>
        {children}
      </fieldset>
      <div className="flex flex-col gap-3">
        <Notice text={notice} />
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" ref={submit} disabled={!canSubmit}>
            Check the command
          </Button>
          <Button type="button" variant="outline" onClick={onCancel}>
            Cancel
          </Button>
          <span role="status" className="pl-4 text-detail text-muted-foreground">
            {isChecking ? "Reading its files. Nothing runs yet." : "Nothing runs yet."}
          </span>
        </div>
      </div>
    </form>
  );
}

function Field({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2">
      <label htmlFor={id} className="text-sm font-semibold">
        {label}
      </label>
      {children}
    </div>
  );
}

function Values({ setup: { draft, change, values, typed, type } }: { setup: LocalServerSetup }) {
  const { environmentNames: names } = draft;
  const [isAdding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const nameField = useRef<HTMLInputElement>(null);
  const problemId = useId();
  const stop = () => {
    setAdding(false);
    setName("");
    setProblem(null);
    requestAnimationFrame(() => addButton.current?.focus());
  };
  const add = () => {
    const wanted = name.trim();
    const wrong = nameProblem(wanted, names);
    if (wrong !== null) {
      setProblem(wrong);
      return;
    }
    change({ environmentNames: [...names, wanted] });
    stop();
  };
  return (
    <RowsCard>
      {names.length === 0 ? null : (
        <ul className="flex flex-col divide-y">
          {names.map((one) => (
            <ValueRow
              key={one}
              name={one}
              value={values.find((value) => value.name === one)}
              typed={typed.get(one) ?? null}
              onType={(value) => type(one, value)}
              onRemove={() => {
                type(one, null);
                change({ environmentNames: names.filter((other) => other !== one) });
                // Once drawn: with the most names there can be, the button was off until now.
                requestAnimationFrame(() => {
                  if (document.activeElement === document.body) {
                    (nameField.current ?? addButton.current)?.focus();
                  }
                });
              }}
            />
          ))}
        </ul>
      )}
      {isAdding ? (
        <div className="flex flex-col gap-2 py-3">
          <div className="flex items-center gap-2">
            <Input
              ref={nameField}
              autoFocus
              aria-label="Name of the value"
              aria-invalid={problem !== null}
              aria-describedby={problemId}
              value={name}
              onValueChange={(next) => {
                setName(next);
                setProblem(null);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  add();
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  stop();
                }
              }}
              placeholder="API_KEY"
              autoComplete="off"
              spellCheck={false}
              className={cn("flex-1", mono)}
            />
            <Button type="button" variant="outline" disabled={name.trim() === ""} onClick={add}>
              Add
            </Button>
            <Button
              type="button"
              variant="ghost"
              className="text-muted-foreground"
              aria-label="Cancel the name"
              onClick={stop}
            >
              Cancel
            </Button>
          </div>
          <div id={problemId}>
            <Notice text={problem} />
          </div>
        </div>
      ) : (
        <button
          ref={addButton}
          type="button"
          disabled={names.length >= 50}
          onClick={() => setAdding(true)}
          className="flex h-11 items-center gap-3 rounded-sm text-left text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-50"
        >
          <PlusIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
          Add a name
        </button>
      )}
    </RowsCard>
  );
}

/** One variable: where its value comes from, and a place to type one that is never shown again. */
function ValueRow({
  name,
  value,
  typed,
  onType,
  onRemove,
}: {
  name: string;
  /** `undefined` until main has looked. */
  value: LocalValue | undefined;
  /** `null` while no value is being typed. */
  typed: string | null;
  onType: (value: string | null) => void;
  onRemove: () => void;
}) {
  const typeButton = useRef<HTMLButtonElement>(null);
  const isMissing = value?.source === "missing" && (typed ?? "") === "";
  const Icon = isMissing ? TriangleAlertIcon : CheckIcon;
  return (
    <li className="flex flex-col gap-2 py-2.5">
      <div className="flex items-center gap-3">
        <Icon
          aria-hidden="true"
          className={cn(
            "size-4 shrink-0",
            isMissing ? "text-destructive" : "text-muted-foreground",
            value === undefined && "invisible",
          )}
        />
        <div className="flex min-w-0 flex-1 flex-col text-detail leading-5">
          <span className="truncate font-mono text-xs leading-5">{name}</span>
          <span className={isMissing ? "text-destructive" : "text-muted-foreground"}>
            {value === undefined
              ? "Looking for it…"
              : (typed ?? "") === ""
                ? valueWords(value)
                : "Saved once you trust the command"}
          </span>
        </div>
        {value?.mayKeep === true && value.source !== "found" && typed === null ? (
          <Button
            ref={typeButton}
            type="button"
            variant="ghost"
            aria-label={
              value.source === "kept" ? `Type a new value for ${name}` : `Add a value for ${name}`
            }
            onClick={() => onType("")}
          >
            {value.source === "kept" ? "Replace" : "Add a value"}
          </Button>
        ) : null}
        <Button
          type="button"
          variant="ghost"
          className="text-muted-foreground"
          aria-label={`Remove ${name}`}
          onClick={onRemove}
        >
          Remove
        </Button>
      </div>
      {typed === null ? null : (
        <div className="flex items-center gap-2 pl-7">
          <Input
            autoFocus
            type="password"
            aria-label={`Value of ${name}`}
            value={typed}
            onValueChange={onType}
            maxLength={32_768}
            autoComplete="off"
            spellCheck={false}
            className={cn("flex-1", mono)}
          />
          <Button
            type="button"
            variant="ghost"
            className="text-muted-foreground"
            aria-label={`Leave the value of ${name}`}
            onClick={() => {
              onType(null);
              requestAnimationFrame(() => typeButton.current?.focus());
            }}
          >
            Clear
          </Button>
        </div>
      )}
    </li>
  );
}
