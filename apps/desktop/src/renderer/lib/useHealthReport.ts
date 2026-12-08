import type { HealthReportEncoded } from "@zeke/shared";
import { useEffect, useState } from "react";

/**
 * What the window knows of the main process's HealthReport: `undefined`
 * while the first ask is out, `"failed"` when the main process did not
 * answer. The report proves only that the main process answered; on the
 * desktop its `database` is always `none` (there is no server Postgres)
 * and it says nothing about the local message cache.
 */
export type HealthReportState = HealthReportEncoded | "failed" | undefined;

/** Asks the main process for its HealthReport; logs and returns "failed" if that fails. */
export async function fetchHealthReport(): Promise<HealthReportEncoded | "failed"> {
  try {
    return await window.zeke.getHealthReport();
  } catch (error) {
    console.error("Could not get the health report", error);
    return "failed";
  }
}

/**
 * The main process's HealthReport, asked for once on mount, and `recheck`
 * to ask again (its promise settles with the answer, so a button can stay
 * pending until then). An answer that lands after unmount is dropped.
 */
export function useHealthReport(): {
  report: HealthReportState;
  recheck: () => Promise<void>;
} {
  const [report, setReport] = useState<HealthReportState>();

  useEffect(() => {
    let mounted = true;
    void fetchHealthReport().then((next) => {
      if (mounted) {
        setReport(next);
      }
    });
    return () => {
      mounted = false;
    };
  }, []);

  const recheck = async () => {
    setReport(await fetchHealthReport());
  };
  return { report, recheck };
}
