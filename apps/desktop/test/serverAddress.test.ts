import { serverOriginProblem } from "@zeke/shared";
import { describe, expect, it } from "vitest";
import {
  installedServerAddress,
  serverAddressFor,
  storageFolderFor,
} from "../src/main/accounts/serverAddress.ts";

const tunnel = "https://zeke-test.trycloudflare.com";

describe("serverAddressFor", () => {
  it("uses the local Worker in a development run", () => {
    expect(serverAddressFor("development", {})).toEqual({
      address: "http://localhost:1337",
      problem: undefined,
      storageFolder: "",
    });
    expect(serverAddressFor("development", { ZEKE_SERVER_URL: "" }).address).toBe(
      "http://localhost:1337",
    );
  });

  it("uses ZEKE_SERVER_URL in a development run", () => {
    expect(serverAddressFor("development", { ZEKE_SERVER_URL: tunnel })).toEqual({
      address: tunnel,
      problem: undefined,
      storageFolder: storageFolderFor(tunnel),
    });
  });

  it.each([
    "http://zeke-test.trycloudflare.com",
    "https://zeke-test.trycloudflare.com/",
    "https://zeke-test.trycloudflare.com/sign-in",
    "zeke-test.trycloudflare.com",
    "https://user:secret@zeke.example",
  ])("talks to no server, and says why, for %s", (value) => {
    const choice = serverAddressFor("development", { ZEKE_SERVER_URL: value });
    expect(choice.address).toBeUndefined();
    expect(choice.problem).toContain("ZEKE_SERVER_URL must be an origin");
    expect(choice.problem).toContain("Zeke is not talking to any server.");
  });

  it("talks to production in an installed build, whatever the environment says", () => {
    const production = {
      address: "https://work.zeke.so",
      problem: undefined,
      storageFolder: "",
    };
    expect(serverAddressFor("installed", {})).toEqual(production);
    for (const value of [
      "",
      tunnel,
      "http://localhost:1337",
      "not an address",
      "https://work.zeke.so.attacker.example",
    ]) {
      expect(serverAddressFor("installed", { ZEKE_SERVER_URL: value })).toEqual(production);
    }
    expect(
      serverAddressFor("installed", { ZEKE_SERVER_URL: tunnel, ZEKE_PUBLIC_URL: tunnel }),
    ).toEqual(production);
  });

  it("has a production address that passes the rule for a server's address", () => {
    expect(serverOriginProblem("installedServerAddress", installedServerAddress)).toBeUndefined();
  });
});

describe("The storage folder", () => {
  it("stays where it always was for the build's own server, even when set explicitly", () => {
    expect(serverAddressFor("development", {}).storageFolder).toBe("");
    expect(
      serverAddressFor("development", { ZEKE_SERVER_URL: "http://localhost:1337" }).storageFolder,
    ).toBe("");
  });

  it("is a folder of its own for every other server", () => {
    const tunnelFolder = serverAddressFor("development", { ZEKE_SERVER_URL: tunnel }).storageFolder;
    const otherFolder = serverAddressFor("development", {
      ZEKE_SERVER_URL: "https://other.trycloudflare.com",
    }).storageFolder;
    const localIpFolder = serverAddressFor("development", {
      ZEKE_SERVER_URL: "http://127.0.0.1:1337",
    }).storageFolder;
    for (const folder of [tunnelFolder, otherFolder, localIpFolder]) {
      expect(folder).toMatch(/^servers\/[0-9a-f]{16}$/);
    }
    expect(new Set([tunnelFolder, otherFolder, localIpFolder]).size).toBe(3);
    // The same server gets the same folder on every run.
    expect(serverAddressFor("development", { ZEKE_SERVER_URL: tunnel }).storageFolder).toBe(
      tunnelFolder,
    );
  });

  it("is the build's own folder when the run has no server, which sends no token", () => {
    expect(
      serverAddressFor("development", { ZEKE_SERVER_URL: "not an address" }).storageFolder,
    ).toBe("");
  });
});
