import { useEffect, useState } from "react";
import { RowsCard } from "./connection-parts.tsx";

const momentMs = 300;

/** The shape of two rows, and only once reading takes longer than a moment. */
export function LoadingRows({ isGoing }: { isGoing: boolean }) {
  const [isLate, setLate] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setLate(true), momentMs);
    return () => window.clearTimeout(timer);
  }, []);
  if (!isGoing) {
    return null;
  }
  const status = (
    <span role="status" className="sr-only">
      {isLate ? "Loading…" : ""}
    </span>
  );
  return !isLate ? (
    status
  ) : (
    <>
      {status}
      <RowsCard>
        {["w-24 w-65", "w-18 w-52"].map((widths) => {
          const [title, detail] = widths.split(" ");
          return (
            <div key={widths} aria-hidden="true" className="flex h-17 items-center gap-3">
              <span className="size-9 rounded-md bg-inset" />
              <span className="flex flex-col gap-2">
                <span className={`h-3 rounded-sm bg-inset ${title ?? ""}`} />
                <span className={`h-2.5 max-w-full rounded-sm bg-inset ${detail ?? ""}`} />
              </span>
            </div>
          );
        })}
      </RowsCard>
    </>
  );
}
