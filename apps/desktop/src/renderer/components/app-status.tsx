import type { HealthReportEncoded } from "@zeke/shared";
import { ActivityIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "./ui/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "./ui/dialog.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";

/** Asks the main process for its HealthReport; logs and returns "failed" if that fails. */
async function fetchHealthReport(): Promise<HealthReportEncoded | "failed"> {
  try {
    return await window.zeke.getHealthReport();
  } catch (error) {
    console.error("Could not get the health report", error);
    return "failed";
  }
}

/**
 * The rail's App status button and its dialog. It shows the main process's
 * health report, proof that the window reaches the main process. The button
 * stays plain unless the report failed.
 */
export function AppStatus() {
  const [report, setReport] = useState<HealthReportEncoded | "failed">();

  useEffect(() => {
    void fetchHealthReport().then(setReport);
  }, []);

  const failed = report === "failed";

  return (
    <Dialog>
      <Tooltip>
        {/* One button is both the tooltip's trigger and the dialog's. */}
        <TooltipTrigger
          render={
            <DialogTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon"
                  className="relative hover:bg-sidebar-accent"
                  aria-label={failed ? "App status: problem" : "App status"}
                />
              }
            />
          }
        >
          <ActivityIcon aria-hidden="true" />
          {failed ? (
            <span
              aria-hidden="true"
              className="absolute top-1 right-1 size-2 rounded-full bg-destructive"
            />
          ) : null}
        </TooltipTrigger>
        <TooltipContent side="right">App status</TooltipContent>
      </Tooltip>

      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>App status</DialogTitle>
          <DialogDescription>
            What the main process reported when the window asked.
          </DialogDescription>
        </DialogHeader>

        <HealthReportDetails report={report} />

        <DialogFooter>
          {/* Returning the promise keeps the button pending (data-pending) until it settles. */}
          <Button
            variant="outline"
            pendingAnnouncement="Checking"
            onClick={async () => setReport(await fetchHealthReport())}
          >
            Check again
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function HealthReportDetails({ report }: { report: HealthReportEncoded | "failed" | undefined }) {
  if (report === undefined) {
    return <p>Checking…</p>;
  }
  if (report === "failed") {
    return <p className="text-destructive">The main process did not answer.</p>;
  }
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
      <dt>Status</dt>
      <dd className="font-mono text-xs/[18px] self-center">{report.status}</dd>
      <dt>Database</dt>
      <dd className="font-mono text-xs/[18px] self-center">{report.database}</dd>
      <dt>Checked at</dt>
      <dd className="font-mono text-xs/[18px] self-center">{report.checkedAt}</dd>
    </dl>
  );
}
