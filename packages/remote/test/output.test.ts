import { expect, test } from "vitest";
import { readFrames, readReports } from "../src/output.ts";

const readInParts = (parts: ReadonlyArray<string>) => {
  let output = "";
  const reported: Array<string> = [];
  const reports = readReports("abc", {
    output: (text) => (output += text),
    report: (report) => reported.push(report),
  });
  for (const part of parts) {
    reports.push(part);
  }
  reports.end();
  return { output, reported, preparing: reports.preparing() };
};

test("the command's output comes out exactly, wherever the stream is cut", () => {
  const command = "one\n\n<<not ours>>\nno newline at the end";
  const all = `getting ready\n<<abc start>>\n${command}\n<<abc exit 3>>\n`;
  for (let cut = 0; cut <= all.length; cut += 1) {
    expect(readInParts([all.slice(0, cut), all.slice(cut)])).toEqual({
      output: command,
      reported: ["start", "exit 3"],
      preparing: "getting ready",
    });
  }
  expect(readInParts(all.split("")).output).toBe(command);
});

test("a stream that ends early keeps what came, without an exit", () => {
  expect(readInParts(["\n<<abc start>>\nhalf\n<<ab"])).toMatchObject({
    output: "half\n<<ab",
    reported: ["start"],
  });
});

const readLines = (parts: ReadonlyArray<string>) => {
  const seen: Array<string> = [];
  const frames = readFrames((frame) => seen.push(`${frame.type}:${frame.data}`));
  for (const part of parts) {
    frames.push(part);
  }
  frames.end();
  return seen;
};

test("frames become output, wherever they are cut", () => {
  expect(
    readLines([
      '{"type":"started"}\n{"type":"stdout","da',
      'ta":"a\\n"}\n{"type":"stderr","data":"b"}\n{"type":"exit","exitCode":0}\n',
    ]),
  ).toEqual(["stdout:a\n", "stderr:b"]);
});

test("a stream without frames passes through, also where the command prints JSON", () => {
  expect(readLines(["\n<<abc sta", 'rt>>\n{"data":"mine"}\nlast'])).toEqual([
    "stdout:\n",
    "stdout:<<abc start>>\n",
    'stdout:{"data":"mine"}\n',
    "stdout:last",
  ]);
});
