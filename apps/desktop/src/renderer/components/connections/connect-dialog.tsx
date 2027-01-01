import { connectionToolGroups } from "@zeke/shared/connectionRules";
import {
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import type { ConnectingTarget, ConnectionEncoded } from "../../../connectionsIpc.ts";
import { groupAccessOf } from "../../../connectionSummary.ts";
import { type FromSetup, setupChangedWords } from "../../lib/agentSetupWords.ts";
import { copyToClipboard } from "../../lib/clipboard.ts";
import { groupTitles } from "../../lib/connectionWords.ts";
import { useConnecting } from "../../lib/useConnecting.ts";
import { useConnectionChanges, useLeaveOnceSaved } from "../../lib/useConnectionChanges.ts";
import type { ConnectionsScope } from "../../lib/useConnections.ts";
import { Notice } from "../notice.tsx";
import { Button } from "../ui/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from "../ui/dialog.tsx";
import { RadioGroup, RadioGroupItem } from "../ui/radio-group.tsx";
import { AccessPicker } from "./access-picker.tsx";
import { ConnectionMark } from "./connection-mark.tsx";
import { SavingStatus } from "./saving-status.tsx";

/** What the dialog connects: a listed app, or a connection that signs in again. */
export type ConnectSubject = {
  readonly name: string;
  /** What opened the dialog, to give the focus back to. */
  readonly opener: HTMLElement;
} & (
  | {
      readonly appId: string;
      /** The app itself can refuse changes, so there is a choice to make first. */
      readonly canLimitToReading: boolean;
      /** What is picked at first: no more than an agent has there already. */
      readonly startsAt: "all" | "read";
      readonly connectionId: null;
      /** Set when an agent has it already. */
      readonly from?: FromSetup | null;
    }
  /** A connection there already is: its sign-in starts at once. */
  | {
      readonly appId: string | null;
      readonly canLimitToReading: false;
      readonly connectionId: string;
    }
);

/**
 * Connecting, step by step (board 4): how much it may do, the sign-in in the
 * browser, and who is signed in with what agents may do. A press outside never
 * closes it: coming back from the browser starts with a click on this window.
 */
export function ConnectDialog({
  subject,
  scope,
  fallbackFocus,
  onConnected,
  onRefusedLate,
  onClose,
}: {
  subject: ConnectSubject | null;
  scope: ConnectionsScope;
  /** Where the focus goes once what opened the dialog is gone. */
  fallbackFocus: RefObject<HTMLElement | null>;
  onConnected: () => void;
  /** Main refused a rule after the dialog was gone, with the workspace it was in. */
  onRefusedLate: (app: string, message: string) => void;
  onClose: () => void;
}) {
  // Kept while the dialog closes, so its words never change under the animation.
  const [shown, setShown] = useState(subject);
  if (subject !== null && subject !== shown) {
    setShown(subject);
  }
  // Escape leaves the way the step's own button does.
  const leave = useRef<(() => void) | null>(null);
  return (
    <Dialog
      open={subject !== null}
      closeOnOutsidePress={false}
      onOpenChange={(open) => {
        if (!open) {
          (leave.current ?? onClose)();
        }
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="gap-4 p-5 sm:max-w-[432px]"
        finalFocus={() =>
          shown?.opener.isConnected === true ? shown.opener : fallbackFocus.current
        }
      >
        {shown === null ? null : (
          <Steps
            // Another app opened while this one closes starts with its own choice.
            key={`${shown.appId} ${shown.connectionId ?? shown.startsAt}`}
            subject={shown}
            scope={scope}
            leave={leave}
            onConnected={onConnected}
            onRefusedLate={onRefusedLate}
            onClose={onClose}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function Steps({
  subject,
  scope,
  leave,
  onConnected,
  onRefusedLate,
  onClose,
}: {
  subject: ConnectSubject;
  scope: ConnectionsScope;
  leave: RefObject<(() => void) | null>;
  onConnected: () => void;
  onRefusedLate: (app: string, message: string) => void;
  onClose: () => void;
}) {
  const { name, appId, canLimitToReading, connectionId } = subject;
  const from = (subject.connectionId === null ? subject.from : null) ?? null;
  const onlyIn = from?.onlyIn ?? null;
  const candidateId = from?.candidateId;
  const { stage, start, openAgain } = useConnecting(scope);
  const [access, setAccess] = useState(subject.connectionId === null ? subject.startsAt : "all");
  const [notice, setNotice] = useState<string | null>(null);
  const title = useRef<HTMLHeadingElement>(null);

  const begin = useCallback(() => {
    const target: ConnectingTarget =
      connectionId === null
        ? {
            kind: "app",
            appId,
            access,
            ...(candidateId === undefined ? {} : { candidateId }),
          }
        : { kind: "connection", connectionId };
    setNotice(null);
    return start(target);
  }, [access, appId, candidateId, connectionId, start]);
  const isAgain = connectionId !== null;
  useEffect(() => {
    // Not at once: a mount that is undone straight away must not open a page.
    const soon = isAgain ? window.setTimeout(() => void begin()) : undefined;
    return () => window.clearTimeout(soon);
  }, [isAgain, begin]);

  const isConnected = stage.kind === "connected";
  useEffect(() => {
    if (isConnected) {
      onConnected();
    }
  }, [isConnected, onConnected]);
  // Each step takes the place of the one before, and of the button that had the focus.
  const step = stage.kind === "starting" ? "browser" : stage.kind;
  const previousStep = useRef(step);
  useEffect(() => {
    if (previousStep.current !== step) {
      title.current?.focus();
    }
    previousStep.current = step;
  }, [step]);

  const heading = (words: string, mark = true) => (
    <div className="flex items-center gap-3">
      {mark ? <ConnectionMark appId={appId} /> : null}
      <DialogTitle ref={title} tabIndex={-1} className="wrap-anywhere outline-hidden">
        {words}
      </DialogTitle>
    </div>
  );

  if (stage.kind === "connected") {
    return (
      <Connected
        name={name}
        appId={appId}
        title={title}
        scope={scope}
        first={stage.connection}
        leave={leave}
        onRefusedLate={onRefusedLate}
        onClose={onClose}
      />
    );
  }
  if (stage.kind === "stopped") {
    if (stage.reason === "needs_admin") {
      return (
        <>
          {heading(`${name} needs an admin’s approval`, false)}
          <DialogDescription className="text-foreground">
            Your company chooses which apps can connect to {name}. Send this to a {name} admin, then
            try again.
          </DialogDescription>
          <CopyRequest name={name} onClose={onClose} />
        </>
      );
    }
    return (
      <>
        {heading(`${name} isn’t connected`, false)}
        <DialogDescription className="text-foreground">
          {stage.message ??
            (stage.reason === "declined"
              ? `${name} didn’t get your agreement. Nothing was saved.`
              : stage.reason === "nothing_answered"
                ? `${name} didn’t answer. Nothing was saved.`
                : stage.reason === "setup_changed"
                  ? setupChangedWords
                  : `Something went wrong with ${name}. Nothing was saved.`)}
        </DialogDescription>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Close
          </Button>
          <Button onClick={begin}>Try again</Button>
        </DialogFooter>
      </>
    );
  }
  if (stage.kind !== "idle" || isAgain) {
    return (
      <>
        {heading("Finish in your browser")}
        <DialogDescription className="text-foreground">
          Sign in to {name} there, and check which {name} workspace it shows before you agree. Zeke
          carries on by itself.
        </DialogDescription>
        <Notice text={notice} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="outline"
            disabled={stage.kind !== "browser"}
            onClick={async () => setNotice(await openAgain())}
          >
            Open the page again
          </Button>
        </DialogFooter>
      </>
    );
  }
  const opens = `${name} opens in your browser and asks you to agree.${onlyIn === null ? "" : ` Agents will use it ${onlyIn.words}.`}`;
  return (
    <>
      {heading(`Connect ${name}`)}
      {canLimitToReading ? <HowMuch name={name} access={access} onChange={setAccess} /> : null}
      <DialogDescription className={canLimitToReading ? "text-detail" : "text-foreground"}>
        {opens}
      </DialogDescription>
      <DialogFooter>
        <Button variant="outline" onClick={onClose}>
          Cancel
        </Button>
        <Button onClick={begin}>Open {name}</Button>
      </DialogFooter>
    </>
  );
}

function HowMuch({
  name,
  access,
  onChange,
}: {
  name: string;
  access: "all" | "read";
  onChange: (access: "all" | "read") => void;
}) {
  const baseId = useId();
  const choices = [
    ["all", "Look up and change", "Agents ask you before they change anything"],
    ["read", "Look up only", `${name} itself will refuse any change`],
  ] as const;
  return (
    <RadioGroup
      aria-label="How much it may do"
      value={access}
      onValueChange={(next) => onChange(next === "read" ? "read" : "all")}
    >
      {choices.map(([value, words, more]) => (
        <label
          key={value}
          className="flex items-center gap-3 rounded-lg border bg-card px-3 py-2.5 has-data-checked:border-control-border"
        >
          <RadioGroupItem
            value={value}
            aria-labelledby={`${baseId}-${value}`}
            aria-describedby={`${baseId}-${value}-more`}
          />
          <span className="flex min-w-0 flex-col">
            <span id={`${baseId}-${value}`} className="text-sm font-medium">
              {words}
            </span>
            <span
              id={`${baseId}-${value}-more`}
              className="text-detail leading-5 text-muted-foreground"
            >
              {more}
            </span>
          </span>
        </label>
      ))}
    </RadioGroup>
  );
}

function CopyRequest({ name, onClose }: { name: string; onClose: () => void }) {
  const [result, setResult] = useState<"copied" | "failed" | null>(null);
  return (
    <>
      <Notice text={result === "failed" ? "Zeke could not copy that. Try again." : null} />
      <span role="status" className="sr-only">
        {result === "copied" ? "Copied" : ""}
      </span>
      <DialogFooter>
        <Button variant="outline" onClick={onClose}>
          Close
        </Button>
        <Button
          onClick={async () => {
            const ok = await copyToClipboard(
              `Could you allow Zeke to connect to ${name}? I’d like the agents I use in Zeke, on my computer, to work with ${name} as me.`,
              "Copying a request to an app's admin failed.",
            );
            setResult(ok ? "copied" : "failed");
          }}
        >
          {result === "copied" ? "Copied" : "Copy the request"}
        </Button>
      </DialogFooter>
    </>
  );
}

function Connected({
  name,
  appId,
  title,
  scope,
  first,
  leave,
  onRefusedLate,
  onClose,
}: {
  name: string;
  appId: string | null;
  title: RefObject<HTMLHeadingElement | null>;
  scope: ConnectionsScope;
  first: ConnectionEncoded;
  /** Filled with this step's way out, which waits for what is being saved. */
  leave: RefObject<(() => void) | null>;
  onRefusedLate: (app: string, message: string) => void;
  onClose: () => void;
}) {
  const [connection, setConnection] = useState(first);
  const refusedLate = useCallback(
    (message: string) => onRefusedLate(name, message),
    [onRefusedLate, name],
  );
  const { shown, notice, setGroup, saved } = useConnectionChanges({
    scope,
    connection,
    onSaved: setConnection,
    onEnded: onClose,
    onRefusedLate: refusedLate,
  });
  // Zeke sorts only the tools of the apps it lists.
  const groups = connectionToolGroups.flatMap((group) => {
    const access = groupAccessOf(shown, group);
    return access === "none" || shown.appId === null ? [] : [{ group, access }];
  });
  const { waiting, leave: close } = useLeaveOnceSaved(saved, onClose);
  useImperativeHandle(leave, () => () => void close(), [close]);
  return (
    <>
      <div className="flex items-center gap-3">
        <ConnectionMark appId={appId} />
        <div className="flex min-w-0 flex-col">
          <DialogTitle ref={title} tabIndex={-1} className="wrap-anywhere outline-hidden">
            {name} is connected
          </DialogTitle>
          <DialogDescription className="text-detail leading-5">
            {shown.accountLabel ?? "Choose what agents may do."}
          </DialogDescription>
        </div>
      </div>
      {groups.length === 0 ? null : (
        <ul className="flex flex-col divide-y rounded-lg border bg-card px-3">
          {groups.map(({ group, access }) => (
            <li key={group} className="flex items-center gap-3 py-2.5">
              <span className="min-w-0 flex-1 truncate text-sm font-medium">
                {groupTitles[group]}
              </span>
              <AccessPicker
                label={groupTitles[group]}
                value={access === "mixed" ? null : access}
                onChoose={(rule) => setGroup(group, rule)}
              />
            </li>
          ))}
        </ul>
      )}
      <Notice text={notice} />
      <SavingStatus waiting={waiting} isQuiet />
      <DialogFooter>
        {/* Not given the Promise, which would hold the button however long main takes. */}
        <Button disabled={waiting === "saving"} focusableWhenDisabled onClick={() => void close()}>
          {waiting === null ? "Done" : waiting === "slow" ? "Close" : "Saving…"}
        </Button>
      </DialogFooter>
    </>
  );
}
