import { ActivityIcon } from "lucide-react";
import { type HealthReportState, useHealthReport } from "../lib/useHealthReport.ts";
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

/**
 * The rail's App status button and its dialog. It shows the main process's
 * health report, proof that the window reaches the main process. The button
 * stays plain unless the report failed.
 */
export function AppStatus() {
  const { report, recheck } = useHealthReport();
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
          <Button variant="outline" pendingAnnouncement="Checking" onClick={recheck}>
            Check again
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function HealthReportDetails({ report }: { report: HealthReportState }) {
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
