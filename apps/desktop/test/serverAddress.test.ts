import { describe, expect, it } from "vitest";
import { serverAddressFor } from "../src/main/accounts/serverAddress.ts";

describe("serverAddressFor", () => {
  it("uses the local Worker in a development run", () => {
    expect(serverAddressFor("development", {})).toEqual({
      address: "http://localhost:1337",
      problem: undefined,
    });
    expect(serverAddressFor("development", { ZEKE_SERVER_URL: "" }).address).toBe(
      "http://localhost:1337",
    );
  });

  it("uses ZEKE_SERVER_URL in a development run", () => {
    expect(
      serverAddressFor("development", { ZEKE_SERVER_URL: "https://zeke-test.trycloudflare.com" }),
    ).toEqual({ address: "https://zeke-test.trycloudflare.com", problem: undefined });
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

  it("ignores ZEKE_SERVER_URL in an installed build", () => {
    for (const value of ["https://zeke-test.trycloudflare.com", "not an address"]) {
      expect(serverAddressFor("installed", { ZEKE_SERVER_URL: value })).toEqual({
        address: undefined,
        problem: undefined,
      });
    }
  });
});
