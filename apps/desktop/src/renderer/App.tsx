import { Button } from "@ui-sdk/react/button";
import type { HealthReportEncoded } from "@zeke/shared";
import { useEffect, useState } from "react";

/** Asks the main process for its HealthReport; logs and returns "failed" if that fails. */
async function fetchHealthReport(): Promise<HealthReportEncoded | "failed"> {
  try {
    return await window.zeke.getHealthReport();
  } catch (error) {
    console.error("Could not get the health report", error);
    return "failed";
  }
}

export function App() {
  const [report, setReport] = useState<HealthReportEncoded | "failed">();

  useEffect(() => {
    void fetchHealthReport().then(setReport);
  }, []);

  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-6 bg-neutral-50 p-8 text-neutral-900">
      <h1 className="text-3xl font-semibold">Zeke</h1>
      <p className="text-neutral-600">A workspace for people and agents. Nothing to see yet.</p>

      <section className="w-80 rounded-lg border border-neutral-200 bg-white p-4 text-sm">
        <h2 className="mb-2 font-medium">Main process</h2>
        {report === undefined ? (
          <p className="text-neutral-500">Checking…</p>
        ) : report === "failed" ? (
          <p className="text-red-700">The main process did not answer.</p>
        ) : (
          <p>
            Status <span className="font-mono">{report.status}</span>, database{" "}
            <span className="font-mono">{report.database}</span>, checked at{" "}
            <span className="font-mono">{report.checkedAt}</span>
          </p>
        )}
      </section>

      {/* Returning the promise keeps the button pending (data-pending) until it settles. */}
      <Button
        onClick={async () => setReport(await fetchHealthReport())}
        pendingAnnouncement="Checking"
        className="h-9 rounded-md bg-neutral-900 px-4 text-sm font-medium text-white hover:bg-neutral-700 focus-visible:outline-2 focus-visible:outline-offset-2 data-pending:opacity-60"
      >
        Check again
      </Button>
    </main>
  );
}
