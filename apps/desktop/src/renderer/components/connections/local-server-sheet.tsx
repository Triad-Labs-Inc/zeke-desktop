import type { ReactNode } from "react";
import type {
  LocalServerDifference,
  LocalServerSheet,
  LocalValue,
} from "../../../localServersIpc.ts";
import { dayWords } from "../../lib/connectedAgentWords.ts";
import {
  differenceTitles,
  editedWords,
  projectsWords,
  unkeptWords,
} from "../../lib/localServerWords.ts";

const insetClass = "rounded-md bg-notice px-4 py-2.5";

function Line({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[7rem_minmax(0,1fr)] gap-2 py-1">
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd className="font-mono text-xs leading-5 wrap-anywhere whitespace-pre-wrap">{children}</dd>
    </div>
  );
}

/** Exactly what will run (board b10L), as text main read from the files themselves. */
export function LocalServerSheetTable({
  sheet,
  values,
  typed,
  projects,
}: {
  sheet: LocalServerSheet;
  values: ReadonlyArray<LocalValue>;
  /** The names the person typed a value for. */
  typed: ReadonlySet<string>;
  /** `undefined` where that is not the question. */
  projects?: ReadonlyArray<string> | null;
}) {
  const unkept = values.filter(({ source, mayKeep }) => source === "missing" && !mayKeep);
  return (
    <dl className={insetClass}>
      <Line label="Program">{sheet.program}</Line>
      {sheet.interpreters.length === 0 ? null : (
        <Line label="Started by">{sheet.interpreters.join("\n")}</Line>
      )}
      {sheet.scripts.length === 0 ? null : <Line label="Runs">{sheet.scripts.join("\n")}</Line>}
      {sheet.packages.length === 0 ? null : (
        <Line label="Downloads">{sheet.packages.join(", ")}</Line>
      )}
      {sheet.options === "" ? null : <Line label="Options">{sheet.options}</Line>}
      <Line label="Folder">{sheet.folder}</Line>
      {values.length === 0 ? null : (
        <Line label="Values">
          {values
            .map(({ name, source }) =>
              source === "missing" && !typed.has(name) ? `${name} (not set yet)` : name,
            )
            .join(", ")}
          {unkept.length === 0 ? null : (
            <span className="block font-sans text-sm">
              {unkeptWords(unkept.map(({ name }) => name))}
            </span>
          )}
        </Line>
      )}
      {projects === undefined ? null : (
        <Line label="Used in">
          <span className="font-sans text-sm">
            {projects?.length === 0 ? "No project yet" : projectsWords(projects)}
          </span>
        </Line>
      )}
    </dl>
  );
}

const fileLine = (file: string) => (file === "" ? "" : `${file}\n`);

/** What isn't the same any more (board b10M): what the person trusted, and what is there now. */
export function LocalServerDifferences({
  differences,
  trustedAt,
  now,
}: {
  differences: ReadonlyArray<LocalServerDifference>;
  trustedAt: string | null;
  now: number;
}) {
  return (
    <div className={insetClass}>
      <table className="w-full table-fixed border-collapse text-left">
        <colgroup>
          <col className="w-28" />
          <col />
          <col />
        </colgroup>
        <thead>
          <tr className="text-detail leading-5">
            <td />
            <th scope="col" className="py-1 pr-4 font-normal text-muted-foreground">
              You trusted
            </th>
            <th scope="col" className="py-1 font-normal">
              Now
            </th>
          </tr>
        </thead>
        <tbody>
          {differences.map(({ what, before, now: after, editedAt }) => (
            <tr
              key={`${what} ${before} ${after}`}
              className="align-top font-mono text-xs leading-5"
            >
              <th
                scope="row"
                className="py-1 pr-2 font-sans text-sm font-normal text-muted-foreground"
              >
                {differenceTitles[what]}
              </th>
              <td className="py-1 pr-4 wrap-anywhere whitespace-pre-wrap text-muted-foreground">
                {before === after
                  ? `${fileLine(before)}${trustedAt === null ? "as it was" : `as on ${dayWords(trustedAt, now)}`}`
                  : before || "None"}
              </td>
              <td className="py-1 wrap-anywhere whitespace-pre-wrap">
                {before === after
                  ? `${fileLine(after)}${editedAt === null ? "other contents" : editedWords(editedAt, now)}`
                  : after || "None"}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
