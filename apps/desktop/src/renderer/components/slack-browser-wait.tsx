import { maxPastedSlackCodeLength } from "@zeke/shared/desktopSlackLinks";
import { type FormEvent, useId, useState } from "react";
import type { SlackController, SlackWorkspace } from "../lib/useSlack.ts";
import { WorkingSpinner } from "./onboarding-layout.tsx";
import { Button } from "./ui/button.tsx";
import { Input } from "./ui/input.tsx";
import { Label } from "./ui/label.tsx";

/** Whether the Slack view is waiting on the browser or finishing for `purpose`. */
export function isWaitingForSlack(
  view: SlackWorkspace | undefined,
  purpose: "workspace" | "own",
): boolean {
  return (
    view !== undefined &&
    view.connectingPurpose === purpose &&
    (view.connecting === "waiting" || view.connecting === "finishing")
  );
}

/** Cancels a pending Slack connect in the browser (opening or waiting) for `purpose`. */
export function cancelPendingSlack(
  view: SlackWorkspace | undefined,
  slack: SlackController,
  purpose: "workspace" | "own",
): void {
  if (
    view !== undefined &&
    view.connectingPurpose === purpose &&
    (view.connecting === "opening" || view.connecting === "waiting")
  ) {
    void slack.act(() => window.zeke.cancelSlackConnect());
  }
}

/**
 * A Slack connection waiting for the browser, in the canvas's style: the
 * waiting pill, the code Slack's page shows when Zeke did not open by
 * itself, the browser again, and Cancel. After a finish that could not
 * reach the server, Try again sends the same code. Everything stays off
 * while the code is with the server.
 */
export function SlackBrowserWait({
  view,
  slack,
  purpose,
  waitingLine,
  onReopen,
}: {
  view: SlackWorkspace;
  slack: SlackController;
  purpose: "workspace" | "own";
  waitingLine: string;
  onReopen: () => Promise<boolean>;
}) {
  const [code, setCode] = useState("");
  const codeId = useId();
  const finishing = view.connecting === "finishing";
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (finishing || code.trim() === "") {
      return;
    }
    void slack.act(() => window.zeke.pasteSlackCode(code, purpose));
  };
  return (
    <div className="flex flex-col gap-3">
      <span className="inline-flex w-fit items-center gap-2 rounded-full border border-onboarding-border bg-onboarding-canvas px-2.5 py-1 text-xs/4 font-medium">
        <WorkingSpinner />
        {finishing ? "Finishing" : "Waiting for browser"}
      </span>
      <p role="status" className="text-muted-foreground">
        {finishing ? "Finishing connecting Slack…" : waitingLine}
      </p>
      <form onSubmit={submit} className="flex flex-col gap-2">
        <p className="text-[13px]/5 text-muted-foreground">
          Didn&rsquo;t open automatically?{" "}
          <Label htmlFor={codeId} className="inline text-[13px]/5 text-foreground">
            Paste code
          </Label>
        </p>
        <div className="flex gap-2">
          <Input
            id={codeId}
            value={code}
            onValueChange={setCode}
            autoComplete="off"
            spellCheck={false}
            maxLength={maxPastedSlackCodeLength}
            className="font-mono"
          />
          <Button type="submit" variant="outline" disabled={finishing || code.trim() === ""}>
            Continue
          </Button>
        </div>
      </form>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex gap-2">
          {/* A newer start replaces the waiting one in the main process. */}
          <Button variant="outline" disabled={finishing} onClick={onReopen}>
            Re-open browser
          </Button>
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
        </div>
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
