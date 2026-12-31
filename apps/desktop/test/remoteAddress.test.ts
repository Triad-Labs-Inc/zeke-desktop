import { assert, describe, it } from "@effect/vitest";
import {
  type AddressRules,
  checkAddress,
  isPublicAddress,
  RemoteRequestError,
} from "../src/main/connections/remote/remoteAddress.ts";
import { makeRemoteFetcher } from "../src/main/connections/remote/remoteFetch.ts";

const resolvingTo = (...addresses: ReadonlyArray<string>): AddressRules => ({
  allowsLoopback: false,
  resolve: () =>
    Promise.resolve(
      addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })),
    ),
});

const problemOf = (work: Promise<unknown>) =>
  work.then(
    () => "allowed",
    (error: unknown) => (error instanceof RemoteRequestError ? error.problem : "other"),
  );

const check = (...addresses: ReadonlyArray<string>) =>
  problemOf(checkAddress("https://app.example", resolvingTo(...addresses)));

describe("addresses of apps", () => {
  it.each([
    "0.0.0.0",
    "10.1.2.3",
    "100.64.0.1",
    "127.0.0.1",
    "169.254.169.254",
    "172.16.0.1",
    "192.168.1.1",
    "224.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "::ffff:127.0.0.1",
    "::ffff:8.8.8.8",
    "64:ff9b::a00:1",
    "fc00::1",
    "fd00:ec2::254",
    "fe80::1",
    "fe80::1%en0",
    "ff02::1",
    "2001:db8::1",
    "2002:a00:1::",
    "example.com",
  ])("%s is not public", (address) => {
    assert.isFalse(isPublicAddress(address));
  });

  it.each(["1.1.1.1", "172.32.0.1", "2606:4700:4700::1111", "64:ff9b::808:808"])(
    "%s is public",
    (address) => {
      assert.isTrue(isPublicAddress(address));
    },
  );

  it.each([
    "http://app.example/mcp",
    "ftp://app.example",
    "https://name@app.example",
    "https://name:word@app.example",
    "https://127.0.0.1",
    "https://0x7f.1",
    "https://[::1]",
    "https://[::ffff:10.0.0.1]",
    "http://127.0.0.1",
    "not an address",
  ])("refuses %s", async (address) => {
    assert.strictEqual(
      await problemOf(checkAddress(address, resolvingTo("1.1.1.1"))),
      "address_refused",
    );
  });

  it("goes by what a name resolves to, and refuses it for one bad address", async () => {
    assert.strictEqual(await check("1.1.1.1"), "allowed");
    assert.strictEqual(await check("1.1.1.1", "10.0.0.1"), "address_refused");
    assert.strictEqual(await check(), "unreachable");
  });

  it("checks again as it connects, so a name can't change in between", async () => {
    const answers = ["1.1.1.1", "127.0.0.1"];
    const rules: AddressRules = {
      allowsLoopback: false,
      resolve: () => Promise.resolve([{ address: answers.shift() ?? "", family: 4 }]),
    };
    await checkAddress("https://app.example", rules);
    const fetcher = makeRemoteFetcher(rules, 1_000);
    const progress = { mayHaveRun: false, isTooLarge: false };
    assert.strictEqual(
      await problemOf(fetcher.fetch("https://app.example", {}, progress)),
      "address_refused",
    );
    assert.isFalse(progress.mayHaveRun);
    fetcher.close();
  });
});
