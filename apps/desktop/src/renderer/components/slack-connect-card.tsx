import { maxPastedSlackCodeLength } from "@zeke/shared/desktopSlackLinks";
import { ChevronRightIcon } from "lucide-react";
import { type FormEvent, type RefObject, useEffect, useId, useRef, useState } from "react";
import type { SlackController, SlackWorkspace } from "../lib/useSlack.ts";
import { SlackMark } from "./slack-mark.tsx";
import { Button } from "./ui/button.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "./ui/collapsible.tsx";
import { Input } from "./ui/input.tsx";
import { Label } from "./ui/label.tsx";

/**
 * The card before Slack is connected (or after it was disconnected). When
 * it replaces the connected rows after Disconnect (`focusOnMountRef`), and the
 * focus went with them, it takes the focus: its Connect button, else its
 * heading.
 */
export function ConnectCard({
  view,
  slack,
  canManage,
  connectButtonRef,
  focusOnMountRef,
}: {
  view: SlackWorkspace;
  slack: SlackController;
  canManage: boolean;
  connectButtonRef: RefObject<HTMLButtonElement | null>;
  focusOnMountRef: RefObject<boolean>;
}) {
  const titleId = useId();
  const titleRef = useRef<HTMLHeadingElement>(null);
  const connection = view.connection;
  const removedBySlack = connection?.workspace?.disconnectedBy === "slack";
  const waiting = view.connecting === "waiting" || view.connecting === "finishing";
  useEffect(() => {
    if (!focusOnMountRef.current) {
      return;
    }
    focusOnMountRef.current = false;
    const focused = document.activeElement;
    if (focused === null || focused === document.body) {
      (connectButtonRef.current ?? titleRef.current)?.focus();
    }
  }, [focusOnMountRef, connectButtonRef]);
  return (
    <section
      aria-labelledby={titleId}
      className="flex flex-col items-start gap-4 rounded-[10px] border bg-card p-6"
    >
      <div className="flex size-10 items-center justify-center rounded-lg border bg-background">
        <SlackMark className="size-5 text-foreground" />
      </div>
      <div className="flex flex-col gap-1">
        <h2 id={titleId} ref={titleRef} tabIndex={-1} className="font-display text-lg/6 font-bold">
          Bring your Slack channels into Zeke
        </h2>
        <p className="text-sm/5 text-muted-foreground">
          You choose which channels. Nothing is copied until you link one.
        </p>
        <p className="text-[13px]/[18px] text-muted-foreground">
          Zeke Sync carries messages both ways between the channels you link.
        </p>
        {removedBySlack ? (
          <p className="text-sm/5 text-muted-foreground">
            Slack ended Zeke Sync's access, so {connection?.workspace?.teamName} is no longer
            connected.
          </p>
        ) : null}
      </div>
      {connection?.available === false ? (
        <p className="text-[13px]/[18px] text-muted-foreground">
          Slack is not set up on this server.
        </p>
      ) : !canManage ? (
        <p className="text-[13px]/[18px] text-muted-foreground">Ask an admin to connect Slack.</p>
      ) : waiting ? (
        <WaitingForBrowser view={view} slack={slack} purpose="workspace" />
      ) : (
        <>
          <Button
            ref={connectButtonRef}
            size="lg"
            disabled={view.connecting === "opening"}
            onClick={() =>
              slack.act(() => window.zeke.connectSlack(view.accountId, view.workspaceId))
            }
          >
            {removedBySlack ? "Connect Slack again" : "Connect Slack"}
          </Button>
          {/* Folded away until asked for: the page's fallback when Zeke did not open. */}
          <Collapsible className="w-full">
            <CollapsibleTrigger variant="disclosure">
              <ChevronRightIcon aria-hidden="true" />
              Have a code?
            </CollapsibleTrigger>
            <CollapsiblePanel>
              <CodeForm
                slack={slack}
                purpose="workspace"
                disabled={view.connecting === "opening"}
                label="Code from Slack's page"
                help="If you approved Zeke Sync in your browser and Zeke did not open, paste the code Slack's page shows."
              />
            </CollapsiblePanel>
          </Collapsible>
        </>
      )}
    </section>
  );
}

/**
 * The field that takes the code Slack's page shows, with its Continue
 * button. The main process reads the code out of what was pasted (a whole
 * link too) and finishes with it; `purpose` says what this field's row
 * connects, for a code this run did not start.
 */
export function CodeForm({
  slack,
  purpose,
  disabled,
  label,
  help,
}: {
  slack: SlackController;
  purpose: "workspace" | "own";
  disabled: boolean;
  label: string;
  help: string;
}) {
  const [code, setCode] = useState("");
  const codeId = useId();
  const helpId = useId();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void slack.act(() => window.zeke.pasteSlackCode(code, purpose));
  };
  return (
    <form onSubmit={submit} className="flex w-full flex-col gap-1.5">
      <Label htmlFor={codeId}>{label}</Label>
      <p id={helpId} className="text-xs/[18px] text-muted-foreground">
        {help}
      </p>
      <div className="flex gap-2">
        <Input
          id={codeId}
          aria-describedby={helpId}
          value={code}
          onValueChange={setCode}
          autoComplete="off"
          spellCheck={false}
          maxLength={maxPastedSlackCodeLength}
        />
        <Button type="submit" variant="outline" disabled={disabled || code.trim() === ""}>
          Continue
        </Button>
      </div>
    </form>
  );
}

/**
 * A connection waiting for the browser: it says so, takes the code
 * Slack's page shows when Zeke did not open by itself, and can be
 * cancelled. After a finish that could not reach the server, Try again
 * sends the same code.
 */
export function WaitingForBrowser({
  view,
  slack,
  purpose,
}: {
  view: SlackWorkspace;
  slack: SlackController;
  purpose: "workspace" | "own";
}) {
  const finishing = view.connecting === "finishing";
  return (
    <div className="flex w-full flex-col gap-3">
      <p role="status">
        {finishing
          ? "Finishing connecting Slack…"
          : "Your browser is open at Slack. Approve Zeke Sync there, and Zeke opens again by itself."}
      </p>
      <CodeForm
        slack={slack}
        purpose={purpose}
        disabled={finishing}
        label="Paste code"
        help="If Zeke did not open, copy the code Slack's page shows and paste it here."
      />
      <div className="flex gap-2">
        {/* Only a finish the main process holds a code for can go again. */}
        {!view.canRetryFinish ? null : (
          <Button
            variant="outline"
            disabled={finishing}
            onClick={() => slack.act(() => window.zeke.retrySlackConnect())}
          >
            Try again
          </Button>
        )}
        <Button
          variant="ghost"
          disabled={finishing}
          onClick={() => slack.act(() => window.zeke.cancelSlackConnect())}
        >
          Cancel
        </Button>
      </div>
    </div>
  );
}
