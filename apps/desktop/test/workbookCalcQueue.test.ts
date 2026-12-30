import { type StudioSheetsWorkbook, studioSheetsSchemaVersion } from "@zeke/shared/studioSheets";
import { describe, expect, it, vi } from "vitest";
import { makeWorkbookCalcQueue } from "../src/renderer/lib/workbookCalcQueue.ts";
import { type WorkbookCalcAnswer, workbookNotCalculated } from "../src/workbookIpc.ts";

/**
 * A Space workbook page's calculations (`workbookCalcQueue.ts`): one at a
 * time, only the newest waiting inputs next, and every answer shown.
 */

const inputs = (b1: string): StudioSheetsWorkbook => ({
  schemaVersion: studioSheetsSchemaVersion,
  sheets: [{ sheetId: "s-1", name: "Sheet1", index: 0, cells: { B1: { input: b1 } } }],
  charts: [],
});
const done = (of: StudioSheetsWorkbook): WorkbookCalcAnswer => ({ status: "done", value: of });

/** A queue whose calculations each wait until the test settles them. */
const controlled = () => {
  const asked: Array<{
    readonly inputs: StudioSheetsWorkbook;
    readonly resolve: (answer: WorkbookCalcAnswer) => void;
    readonly reject: (error: unknown) => void;
  }> = [];
  const answers: Array<WorkbookCalcAnswer> = [];
  const queue = makeWorkbookCalcQueue(
    (of) =>
      new Promise((resolve, reject) => {
        asked.push({ inputs: of, resolve, reject });
      }),
    (answer) => answers.push(answer),
  );
  return { asked, answers, queue };
};

/** Lets settled promises' callbacks run. */
const settle = () => new Promise<void>((resolve) => queueMicrotask(resolve)).then(() => {});
const flush = async () => {
  for (let turn = 0; turn < 5; turn += 1) await settle();
};

describe("A workbook page's calculations", () => {
  it("calculate one at a time and pass the answer on", async () => {
    const { asked, answers, queue } = controlled();
    const first = inputs("1");
    queue.request(first);
    expect(asked.map((call) => call.inputs)).toEqual([first]);
    asked[0]!.resolve(done(first));
    await flush();
    expect(answers).toEqual([done(first)]);
  });

  it("calculate only the newest of the inputs that waited, and show each answer", async () => {
    const { asked, answers, queue } = controlled();
    const [first, second, third] = [inputs("1"), inputs("2"), inputs("3")];
    queue.request(first);
    queue.request(second);
    queue.request(third);
    expect(asked).toHaveLength(1);
    asked[0]!.resolve(done(first));
    await flush();
    expect(answers).toEqual([done(first)]);
    expect(asked.map((call) => call.inputs)).toEqual([first, third]);
    asked[1]!.resolve(done(third));
    await flush();
    expect(answers).toEqual([done(first), done(third)]);
    expect(asked).toHaveLength(2);
  });

  it("keep answering while newer inputs always wait", async () => {
    const { asked, answers, queue } = controlled();
    queue.request(inputs("0"));
    for (let edit = 1; edit <= 20; edit += 1) {
      queue.request(inputs(String(edit)));
      asked.at(-1)!.resolve(done(asked.at(-1)!.inputs));
      await flush();
    }
    expect(answers).toHaveLength(20);
  });

  it("do not calculate again the inputs already calculating", async () => {
    const { asked, answers, queue } = controlled();
    const [first, second] = [inputs("1"), inputs("2")];
    queue.request(first);
    queue.request(second);
    queue.request(first);
    asked[0]!.resolve(done(first));
    await flush();
    expect(asked).toHaveLength(1);
    expect(answers).toEqual([done(first)]);
  });

  it("answer one calm sentence when a call fails, and go on", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const { asked, answers, queue } = controlled();
    const [first, second] = [inputs("1"), inputs("2")];
    queue.request(first);
    asked[0]!.reject(new Error("IPC closed"));
    await flush();
    expect(answers).toEqual([{ status: "error", message: workbookNotCalculated }]);
    expect(quiet).toHaveBeenCalledOnce();
    quiet.mockRestore();
    queue.request(second);
    expect(asked.map((call) => call.inputs)).toEqual([first, second]);
  });

  it("answer an error when a call throws before returning a promise, and go on", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const answers: Array<WorkbookCalcAnswer> = [];
    let throws = true;
    const queue = makeWorkbookCalcQueue(
      (of) => {
        if (throws) throw new Error("IPC bridge gone");
        return Promise.resolve(done(of));
      },
      (answer) => answers.push(answer),
    );
    const [first, second] = [inputs("1"), inputs("2")];
    queue.request(first);
    await flush();
    expect(answers).toEqual([{ status: "error", message: workbookNotCalculated }]);
    expect(quiet).toHaveBeenCalledOnce();
    quiet.mockRestore();
    throws = false;
    queue.request(second);
    await flush();
    expect(answers.at(-1)).toEqual(done(second));
  });

  it("stop once disposed: no answer, nothing waiting, no new calculation", async () => {
    const { asked, answers, queue } = controlled();
    const [first, second] = [inputs("1"), inputs("2")];
    queue.request(first);
    queue.request(second);
    queue.dispose();
    queue.request(inputs("3"));
    asked[0]!.resolve(done(first));
    await flush();
    expect(asked).toHaveLength(1);
    expect(answers).toEqual([]);
  });
});
