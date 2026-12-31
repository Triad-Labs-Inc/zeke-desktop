import { useEffect, useState } from "react";
import {
  type AddAgentApp,
  addAgentApps,
  type AddAgentSteps,
  addAgentSteps,
} from "../../lib/addAgentSteps.ts";
import { copyToClipboard } from "../../lib/clipboard.ts";
import { Notice } from "../notice.tsx";
import { Button } from "../ui/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/tabs.tsx";

/**
 * "Add an agent" (board 1): how to connect each app, with what to copy.
 * Signing in and choosing what it may do happen in the browser after.
 */
export function AddAgentDialog({
  open,
  address,
  onOpenChange,
}: {
  open: boolean;
  /** This server's own address for apps. */
  address: string;
  onOpenChange: (open: boolean) => void;
}) {
  const [app, setApp] = useState<AddAgentApp>("claude-code");
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[480px]">
        <DialogHeader>
          <DialogTitle>Add an agent</DialogTitle>
          <DialogDescription>
            Use Zeke from an agent you already have. It acts as you and sees only what you can see.
          </DialogDescription>
        </DialogHeader>
        <Tabs<AddAgentApp>
          value={app}
          onValueChange={(next) => setApp(next ?? "claude-code")}
          className="min-w-0 gap-5"
        >
          <TabsList aria-label="App" className="-mx-1 flex-wrap gap-0.5">
            {addAgentApps.map(({ id, name }) => (
              <TabsTrigger
                key={id}
                value={id}
                className="h-7.5 rounded-md border-b-0 px-2 text-detail data-selected:bg-accent"
              >
                {name}
              </TabsTrigger>
            ))}
          </TabsList>
          {addAgentApps.map(({ id }) => (
            // As tall as the longest, so the dialog stays still between tabs.
            <TabsContent key={id} value={id} className="min-h-[236px] min-w-0">
              <Steps steps={addAgentSteps(id, address)} />
            </TabsContent>
          ))}
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}

function Steps({ steps }: { steps: AddAgentSteps }) {
  const { label, copied, copiedName, after, note } = steps;
  const List = after.length > 1 ? "ol" : "div";
  const Step = after.length > 1 ? "li" : "p";
  return (
    <div className="flex flex-col gap-2.5 text-detail">
      <p className="font-medium text-foreground">
        <WithCode text={label} />
      </p>
      <CopyBox text={copied} name={copiedName} />
      <List
        className={
          after.length > 1
            ? "flex list-decimal flex-col gap-1.5 pl-5 text-muted-foreground"
            : "text-muted-foreground"
        }
      >
        {after.map((step) => (
          <Step key={step}>
            <WithCode text={step} />
          </Step>
        ))}
      </List>
      {note === undefined ? null : <p className="text-muted-foreground">{note}</p>}
    </div>
  );
}

function CopyBox({ text, name }: { text: string; name: string }) {
  const [result, setResult] = useState<"copied" | "failed" | null>(null);
  useEffect(() => {
    if (result !== "copied") {
      return undefined;
    }
    const timer = window.setTimeout(() => setResult(null), 2_000);
    return () => window.clearTimeout(timer);
  }, [result]);
  return (
    <>
      <div className="flex items-center gap-3 rounded-lg border border-border-strong bg-background py-2.5 pr-2.5 pl-3">
        <pre className="min-w-0 flex-1 font-mono text-xs leading-[19px] wrap-anywhere whitespace-pre-wrap text-foreground select-text">
          {text}
        </pre>
        <Button
          aria-label={`Copy ${name}`}
          className="w-[70px]"
          onClick={async () => {
            const ok = await copyToClipboard(text, "Copying how to add an agent failed.");
            setResult(ok ? "copied" : "failed");
          }}
        >
          {result === "copied" ? "Copied" : "Copy"}
        </Button>
      </div>
      <span role="status" className="sr-only">
        {result === "copied" ? "Copied" : ""}
      </span>
      <Notice
        text={result === "failed" ? "Zeke could not copy that. Select it and copy it." : null}
      />
    </>
  );
}

/** `text`, with its parts between backticks as code. */
function WithCode({ text }: { text: string }) {
  return text.split("`").map((part, index) =>
    index % 2 === 1 ? (
      <code key={part} className="font-mono text-xs text-foreground">
        {part}
      </code>
    ) : (
      part
    ),
  );
}
