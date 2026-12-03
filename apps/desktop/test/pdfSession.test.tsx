// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  makePdfSession,
  type PdfDocument,
  type PdfLibrary,
  type PdfLoading,
  PdfNotOpened,
  PdfOpenFailed,
  type PdfWorkerLike,
} from "../src/renderer/lib/pdf.ts";
import { pdfWorkerRefused } from "../src/renderer/lib/pdfWorkerSignal.ts";

/**
 * The window's pdf.js and its one worker (`makePdfSession` in `pdf.ts`),
 * with a fake pdf.js and fake workers: a dead or hung worker is
 * terminated and the next open starts a new one, and only pdf.js's own
 * verdict on the bytes says a PDF cannot be opened.
 */

afterEach(() => {
  vi.useRealTimers();
});

class FakeWorker implements PdfWorkerLike {
  terminated = false;
  private readonly listeners = new Map<string, Array<(event: { data?: unknown }) => void>>();
  addEventListener(type: "message" | "error", listener: (event: { data?: unknown }) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  terminate() {
    this.terminated = true;
  }
  emit(type: "message" | "error", data?: unknown) {
    for (const listener of this.listeners.get(type) ?? []) {
      listener({ data });
    }
  }
}

const fakeDocument = (
  pageSize: PdfDocument["pageSize"] = () => Promise.resolve({ width: 816, height: 1056 }),
): PdfDocument => ({
  pageCount: 2,
  pageSize,
  draw: () => ({ done: Promise.resolve("drawn"), cancel: () => undefined }),
  drawText: () => ({ done: Promise.resolve("drawn"), cancel: () => undefined }),
  release: () => undefined,
  close: () => Promise.resolve(),
});

const named = (name: string) => Object.assign(new Error(name), { name });

/** A session over a fake pdf.js whose opens answer `answer()` in turn. */
function session(
  answer: () => Promise<PdfDocument>,
  options: { loadFails?: number; workerFails?: number } = {},
) {
  const workers: Array<FakeWorker> = [];
  const ports: Array<FakeWorker | null> = [];
  const destroyed: Array<number> = [];
  let loadsToFail = options.loadFails ?? 0;
  let workersToFail = options.workerFails ?? 0;
  let opens = 0;
  const library: PdfLibrary<FakeWorker> = {
    makeWorker: () => {
      if (workersToFail-- > 0) {
        throw new Error("worker");
      }
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    },
    setWorkerPort: (worker) => ports.push(worker),
    startOpen: (): PdfLoading => {
      const open = opens++;
      return { promise: answer(), destroy: () => Promise.resolve(void destroyed.push(open)) };
    },
  };
  const pdf = makePdfSession({
    loadLibrary: () =>
      loadsToFail-- > 0 ? Promise.reject(new Error("chunk")) : Promise.resolve(library),
    timeLimitMillis: 1000,
  });
  return { pdf, workers, ports, destroyed };
}

const reasonOf = (error: unknown) =>
  error instanceof PdfOpenFailed
    ? error.reason
    : error instanceof PdfNotOpened
      ? "not-opened"
      : error;

describe("the window's pdf.js session", () => {
  it("opens through one worker, handed to pdf.js once, for every document", async () => {
    const { pdf, workers, ports } = session(() => Promise.resolve(fakeDocument()));
    const first = await pdf.open(new Uint8Array(2)).document;
    await pdf.open(new Uint8Array(2)).document;
    expect(await first.pageSize(1)).toEqual({ width: 816, height: 1056 });
    expect(workers).toHaveLength(1);
    expect(ports).toEqual([workers[0]]);
  });

  it("says locked or broken only for pdf.js's own verdict, and keeps the worker", async () => {
    const answers = [
      named("PasswordException"),
      named("InvalidPDFException"),
      named("UnknownErrorException"),
    ];
    const { pdf, workers, destroyed } = session(() => Promise.reject(answers.shift()));
    const results = [];
    for (let open = 0; open < 3; open++) {
      results.push(await pdf.open(new Uint8Array(2)).document.catch(reasonOf));
    }
    expect(results).toEqual(["locked", "broken", "not-opened"]);
    expect(workers).toHaveLength(1);
    expect(workers[0]!.terminated).toBe(false);
    expect(destroyed).toEqual([0, 1, 2]);
  });

  it("terminates a worker that hangs past the time limit, and the next open starts a new one", async () => {
    vi.useFakeTimers();
    const answers: Array<() => Promise<PdfDocument>> = [
      () => new Promise<PdfDocument>(() => undefined),
      () => Promise.resolve(fakeDocument()),
    ];
    const { pdf, workers, ports, destroyed } = session(() => answers.shift()!());
    const hung = pdf.open(new Uint8Array(2)).document.catch(reasonOf);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await hung).toBe("not-opened");
    expect(workers[0]!.terminated).toBe(true);
    expect(destroyed).toEqual([0]);
    await pdf.open(new Uint8Array(2)).document;
    expect(workers).toHaveLength(2);
    expect(ports).toEqual([workers[0], null, workers[1]]);
  });

  it("fails the opens on a worker that errs or whose guard refused, and starts a new one", async () => {
    for (const breakIt of [
      (worker: FakeWorker) => worker.emit("error"),
      (worker: FakeWorker) => worker.emit("message", pdfWorkerRefused),
    ]) {
      let hang = true;
      const { pdf, workers } = session(() =>
        hang ? new Promise<PdfDocument>(() => undefined) : Promise.resolve(fakeDocument()),
      );
      const open = pdf.open(new Uint8Array(2)).document.catch(reasonOf);
      await vi.waitFor(() => expect(workers).toHaveLength(1));
      // Let the open reach the worker before it breaks.
      await Promise.resolve();
      breakIt(workers[0]!);
      expect(await open).toBe("not-opened");
      expect(workers[0]!.terminated).toBe(true);
      hang = false;
      await pdf.open(new Uint8Array(2)).document;
      expect(workers).toHaveLength(2);
      expect(workers[1]!.terminated).toBe(false);
    }
  });

  it("ignores pdf.js's own messages on the worker", async () => {
    const { pdf, workers } = session(() => Promise.resolve(fakeDocument()));
    await pdf.open(new Uint8Array(2)).document;
    workers[0]!.emit("message", { targetName: "main", action: "ready" });
    expect(workers[0]!.terminated).toBe(false);
  });

  it("tries loading pdf.js again after a load that failed", async () => {
    const { pdf, workers } = session(() => Promise.resolve(fakeDocument()), { loadFails: 1 });
    expect(await pdf.open(new Uint8Array(2)).document.catch(reasonOf)).toBe("not-opened");
    expect(workers).toHaveLength(0);
    await pdf.open(new Uint8Array(2)).document;
    expect(workers).toHaveLength(1);
  });

  it("tries starting the worker again after a start that failed", async () => {
    const { pdf, workers } = session(() => Promise.resolve(fakeDocument()), { workerFails: 1 });
    expect(await pdf.open(new Uint8Array(2)).document.catch(reasonOf)).toBe("not-opened");
    expect(workers).toHaveLength(0);
    await pdf.open(new Uint8Array(2)).document;
    expect(workers).toHaveLength(1);
  });

  it("holds page 1's size, read with the open, to the time limit, and later work to none", async () => {
    vi.useFakeTimers();
    const hung = session(() =>
      Promise.resolve(fakeDocument(() => new Promise<never>(() => undefined))),
    );
    const open = hung.pdf.open(new Uint8Array(2)).document.catch(reasonOf);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await open).toBe("not-opened");
    expect(hung.workers[0]!.terminated).toBe(true);

    // Page 1 answers at once, page 2 takes long: a later page's size or a
    // drawing that takes long is no hang.
    const slow = session(() =>
      Promise.resolve(
        fakeDocument((page) =>
          page === 1
            ? Promise.resolve({ width: 816, height: 1056 })
            : new Promise<never>(() => undefined),
        ),
      ),
    );
    const document = await slow.pdf.open(new Uint8Array(2)).document;
    expect(await document.pageSize(1)).toEqual({ width: 816, height: 1056 });
    void document.pageSize(2).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(5000);
    expect(slow.workers[0]!.terminated).toBe(false);
  });

  it("resets nothing when an open is cancelled, even one pdf.js never settles", async () => {
    vi.useFakeTimers();
    // pdf.js's `destroy()` never settles an open already under way.
    const { pdf, workers, destroyed } = session(() => new Promise<PdfDocument>(() => undefined));
    const opening = pdf.open(new Uint8Array(2));
    const answer = opening.document.catch(reasonOf);
    await vi.waitFor(() => expect(workers).toHaveLength(1));
    await Promise.resolve();
    opening.cancel();
    expect(await answer).toBe("not-opened");
    await vi.advanceTimersByTimeAsync(5000);
    expect(workers[0]!.terminated).toBe(false);
    expect(destroyed.length).toBeGreaterThan(0);
  });

  it("fails the work of a document already open once its worker breaks, now and later", async () => {
    const pending = Promise.withResolvers<"drawn" | "cancelled">();
    const { pdf, workers } = session(() =>
      Promise.resolve({
        ...fakeDocument(),
        draw: () => ({ done: pending.promise, cancel: () => undefined }),
      }),
    );
    const document = await pdf.open(new Uint8Array(2)).document;
    const canvas = window.document.createElement("canvas");
    const drawing = document.draw(1, canvas, 1, 1).done.catch(reasonOf);
    workers[0]!.emit("error");
    expect(await drawing).toBe("not-opened");
    expect(await document.draw(2, canvas, 1, 1).done.catch(reasonOf)).toBe("not-opened");
    expect(
      await document.drawText(1, window.document.createElement("div"), 1).done.catch(reasonOf),
    ).toBe("not-opened");
    expect(await document.pageSize(1).catch(reasonOf)).toBe("not-opened");
    expect(await document.pageSize(2).catch(reasonOf)).toBe("not-opened");
  });
});
