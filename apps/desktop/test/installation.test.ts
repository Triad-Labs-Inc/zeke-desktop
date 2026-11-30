import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { storageFolderFor } from "../src/main/accounts/serverAddress.ts";
import {
  installationFilePath,
  readOrMakeInstallationId,
} from "../src/main/attachments/installation.ts";

/** The installation's id: made once, kept in its file, made again only for a file that holds none. */

const folders: Array<string> = [];
const newFolder = () => {
  const folder = mkdtempSync(path.join(tmpdir(), "zeke-installation-"));
  folders.push(folder);
  return folder;
};

afterEach(() => {
  for (const folder of folders.splice(0)) {
    chmodSync(folder, 0o700);
    rmSync(folder, { recursive: true, force: true });
  }
});

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("the installation's id", () => {
  it("is kept per server, beside its accounts: the build's own server at the root", () => {
    const userData = path.join(tmpdir(), "zeke-user-data");
    expect(installationFilePath(userData, "")).toBe(path.join(userData, "installation.json"));
    const tunnel = storageFolderFor("https://zeke-test.trycloudflare.com");
    expect(installationFilePath(userData, tunnel)).toBe(
      path.join(userData, tunnel, "installation.json"),
    );
    expect(installationFilePath(userData, tunnel)).not.toBe(installationFilePath(userData, ""));
  });

  it("is a different id for each server's folder", async () => {
    const userData = newFolder();
    const tunnel = storageFolderFor("https://zeke-test.trycloudflare.com");
    const own = await readOrMakeInstallationId(installationFilePath(userData, ""));
    const other = await readOrMakeInstallationId(installationFilePath(userData, tunnel));
    expect(other).not.toBe(own);
    expect(await readOrMakeInstallationId(installationFilePath(userData, tunnel))).toBe(other);
  });

  it("is made once and kept in its file, readable by this user only", async () => {
    const filePath = path.join(newFolder(), "installation.json");
    const first = await readOrMakeInstallationId(filePath);
    expect(first).toMatch(uuid);
    expect(statSync(filePath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(filePath, "utf8"))).toEqual({
      version: 1,
      installationId: first,
    });
    expect(await readOrMakeInstallationId(filePath)).toBe(first);
  });

  it("is made afresh for a file that holds none", async () => {
    const filePath = path.join(newFolder(), "installation.json");
    writeFileSync(filePath, JSON.stringify({ version: 1, installationId: "not-a-uuid" }));
    const made = await readOrMakeInstallationId(filePath);
    expect(made).toMatch(uuid);
    expect(await readOrMakeInstallationId(filePath)).toBe(made);
  });

  it("still gives one for the run when its file cannot be written", async () => {
    const folder = newFolder();
    chmodSync(folder, 0o500);
    const filePath = path.join(folder, "installation.json");
    const made = await readOrMakeInstallationId(filePath);
    expect(made).toMatch(uuid);
    expect(await readOrMakeInstallationId(filePath)).not.toBe(made);
  });
});
