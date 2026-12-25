import { stringAt } from "./unknown.ts";

type Frame = { readonly type: "stdout" | "stderr"; readonly data: string };

const parseObject = (line: string): unknown => {
  try {
    return line.startsWith("{") ? JSON.parse(line) : null;
  } catch {
    return null;
  }
};

/**
 * `boat exec --json --stream` prints one JSON frame a line, but its long-running
 * form is not documented to. The first line tells which it is: nothing
 * `machine/job.sh` prints first is JSON. Plain output passes through.
 */
export const readFrames = (onFrame: (frame: Frame) => void) => {
  let rest = "";
  let framed: boolean | null = null;
  const take = (line: string, end: string) => {
    if (framed === null && line.trim() !== "") {
      framed = parseObject(line) !== null;
    }
    if (framed !== true) {
      onFrame({ type: "stdout", data: line + end });
      return;
    }
    const frame = parseObject(line);
    const data = stringAt(frame, "data");
    if (data !== null) {
      onFrame({ type: stringAt(frame, "type") === "stderr" ? "stderr" : "stdout", data });
    }
  };
  return {
    push: (text: string) => {
      const lines = (rest + text).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) {
        take(line, "\n");
      }
    },
    end: () => {
      if (rest !== "") {
        take(rest, "");
      }
      rest = "";
    },
  };
};

/**
 * Splits a job's standard output into what `machine/job.sh` reports and what
 * the command itself printed. Text before `start` belongs to preparing the
 * machine and is kept aside.
 */
export const readReports = (
  token: string,
  on: { readonly report: (report: string) => void; readonly output: (text: string) => void },
) => {
  const opening = `\n<<${token} `;
  let started = false;
  let held = "";
  let preparing = "";
  const pass = (text: string) => {
    if (started) {
      if (text !== "") {
        on.output(text);
      }
    } else {
      preparing = (preparing + text).slice(-8_000);
    }
  };
  return {
    push: (text: string) => {
      held += text;
      for (;;) {
        const start = held.indexOf(opening);
        const end = start === -1 ? -1 : held.indexOf(">>\n", start);
        if (end === -1) {
          break;
        }
        pass(held.slice(0, start));
        const report = held.slice(start + opening.length, end);
        held = held.slice(end + 3);
        started ||= report === "start";
        on.report(report);
      }
      // Keep only what can still turn out to be a report.
      let from = held.indexOf(opening);
      if (from === -1) {
        from = held.length;
        for (let size = Math.min(opening.length - 1, held.length); size > 0; size -= 1) {
          if (opening.startsWith(held.slice(-size))) {
            from = held.length - size;
            break;
          }
        }
      }
      pass(held.slice(0, from));
      held = held.slice(from);
    },
    end: () => {
      pass(held);
      held = "";
    },
    preparing: () => preparing.trim(),
  };
};
