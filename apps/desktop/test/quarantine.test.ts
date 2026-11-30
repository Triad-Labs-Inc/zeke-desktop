import { afterEach, describe, expect, it, vi } from "vitest";

type ExecFile = (
  file: string,
  args: ReadonlyArray<string>,
  options: unknown,
  done: (error: Error | null) => void,
) => void;

const execFile = vi.hoisted(() => vi.fn<ExecFile>());
vi.mock("node:child_process", () => ({ execFile }));

const { markQuarantined, quarantineAttribute, quarantineValue } =
  await import("../src/main/messageFiles/quarantine.ts");

const realPlatform = process.platform;
const setPlatform = (platform: NodeJS.Platform) =>
  Object.defineProperty(process, "platform", { value: platform, configurable: true });

afterEach(() => {
  setPlatform(realPlatform);
  execFile.mockReset();
});

describe("the quarantine mark", () => {
  it("is macOS's attribute, with flags, the time in hex seconds, the agent and an id", () => {
    expect(quarantineAttribute).toBe("com.apple.quarantine");
    const now = Date.UTC(2026, 10, 30, 12, 0, 0);
    const value = quarantineValue(now, "1b4e28ba-2fa1-11d2-883f-0016d3cca427");
    expect(value).toBe(
      `0081;${Math.floor(now / 1000).toString(16)};Zeke;1B4E28BA-2FA1-11D2-883F-0016D3CCA427`,
    );
    expect(value).toBe("0081;6b0d6540;Zeke;1B4E28BA-2FA1-11D2-883F-0016D3CCA427");
    // A fresh id each time, in macOS's upper-case form.
    expect(quarantineValue(now)).toMatch(
      /^0081;[0-9a-f]{8};Zeke;[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/,
    );
    expect(quarantineValue(now)).not.toBe(quarantineValue(now));
  });

  it("is written with xattr on macOS, and says whether that worked", async () => {
    setPlatform("darwin");
    execFile.mockImplementationOnce((_file, _args, _options, done) => done(null));
    const now = Date.UTC(2026, 10, 30, 12, 0, 0);
    await expect(markQuarantined("/tmp/x/.report.pdf.zeke-download", now)).resolves.toBe(true);
    const [file, args = []] = execFile.mock.calls[0] ?? [];
    expect(file).toBe("/usr/bin/xattr");
    expect(args.slice(0, 2)).toEqual(["-w", "com.apple.quarantine"]);
    expect(args[2]).toMatch(/^0081;6b0d6540;Zeke;[0-9A-F-]{36}$/);
    expect(args[3]).toBe("/tmp/x/.report.pdf.zeke-download");

    execFile.mockImplementationOnce((_file, _args, _options, done) => done(new Error("no")));
    await expect(markQuarantined("/tmp/x/y", now)).resolves.toBe(false);
  });

  it("does nothing elsewhere than macOS", async () => {
    setPlatform("linux");
    await expect(markQuarantined("/tmp/x/y")).resolves.toBe(true);
    expect(execFile).not.toHaveBeenCalled();
  });
});
