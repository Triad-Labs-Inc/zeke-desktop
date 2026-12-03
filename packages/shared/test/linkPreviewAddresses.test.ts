import { assert, describe, it } from "@effect/vitest";
import {
  ipv6Groups,
  isPublicHostName,
  isOwnZoneHost,
  isPublicIpAddress,
  isUnderHost,
  ownZone,
  publicWebAddress,
} from "../src/linkPreviewAddresses.ts";

describe("isPublicIpAddress", () => {
  it("allows public IPv4 addresses", () => {
    for (const address of [
      "8.8.8.8",
      "1.1.1.1",
      "93.184.216.34",
      "100.63.255.255",
      "100.128.0.1",
    ]) {
      assert.isTrue(isPublicIpAddress(address), address);
    }
  });

  it("refuses every reserved IPv4 range", () => {
    for (const address of [
      "0.0.0.0",
      "0.1.2.3",
      "10.0.0.1",
      "10.255.255.255",
      "100.64.0.1",
      "100.100.100.200",
      "100.127.255.255",
      "127.0.0.1",
      "127.255.255.254",
      "169.254.169.254",
      "169.254.0.1",
      "172.16.0.1",
      "172.31.255.255",
      "192.0.0.8",
      "192.0.2.1",
      "192.88.99.1",
      "192.168.1.1",
      "198.18.0.1",
      "198.19.255.255",
      "198.51.100.7",
      "203.0.113.9",
      "224.0.0.1",
      "239.255.255.250",
      "240.0.0.1",
      "255.255.255.255",
    ]) {
      assert.isFalse(isPublicIpAddress(address), address);
    }
  });

  it("allows the edges just outside the private ranges", () => {
    for (const address of [
      "172.15.255.255",
      "172.32.0.0",
      "11.0.0.0",
      "126.255.255.255",
      "128.0.0.0",
    ]) {
      assert.isTrue(isPublicIpAddress(address), address);
    }
  });

  it("refuses IPv4 text that is not written plainly", () => {
    for (const address of [
      "127.1",
      "0x7f.0.0.1",
      "017.0.0.1",
      "2130706433",
      "1.2.3.4.5",
      "256.1.1.1",
      "",
      " 8.8.8.8",
    ]) {
      assert.isFalse(isPublicIpAddress(address), address);
    }
  });

  it("allows global unicast IPv6, with or without brackets", () => {
    for (const address of [
      "2606:4700:4700::1111",
      "[2606:4700:4700::1111]",
      "2a00:1450:4001:80b::200e",
    ]) {
      assert.isTrue(isPublicIpAddress(address), address);
    }
  });

  it("refuses every reserved IPv6 block", () => {
    for (const address of [
      "::",
      "::1",
      "[::1]",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:10.0.0.1",
      "::ffff:169.254.169.254",
      "::ffff:a9fe:a9fe",
      "64:ff9b::7f00:1",
      "64:ff9b::192.168.0.1",
      "64:ff9b:1::1",
      "::127.0.0.1",
      "::7f00:1",
      "100::1",
      "2001::1",
      "2001:0:4136:e378:8000:63bf:3fff:fdd2",
      "2001:db8::1",
      "2002:7f00:1::1",
      "3fff::1",
      "fc00::1",
      "fd00:ec2::254",
      "fe80::1",
      "fec0::1",
      "ff02::1",
      "ff00::",
    ]) {
      assert.isFalse(isPublicIpAddress(address), address);
    }
  });

  it("judges IPv4-mapped and NAT64 addresses by the address they carry", () => {
    assert.isTrue(isPublicIpAddress("::ffff:8.8.8.8"));
    assert.isTrue(isPublicIpAddress("64:ff9b::8.8.8.8"));
  });

  it("refuses text that is not an address", () => {
    for (const address of [
      "example.com",
      "::g",
      "1:2:3:4:5:6:7:8:9",
      "1::2::3",
      "[::1",
      "fe80::1%eth0",
    ]) {
      assert.isFalse(isPublicIpAddress(address), address);
    }
  });
});

describe("ipv6Groups", () => {
  it("reads every form of an IPv6 address", () => {
    assert.deepStrictEqual(ipv6Groups("::1"), [0, 0, 0, 0, 0, 0, 0, 1]);
    assert.deepStrictEqual(ipv6Groups("::ffff:1.2.3.4"), [0, 0, 0, 0, 0, 0xffff, 0x0102, 0x0304]);
    assert.deepStrictEqual(ipv6Groups("1:2:3:4:5:6:7:8"), [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.deepStrictEqual(ipv6Groups("1:2:3:4:5:6:1.2.3.4"), [1, 2, 3, 4, 5, 6, 0x0102, 0x0304]);
    assert.deepStrictEqual(ipv6Groups("1::"), [1, 0, 0, 0, 0, 0, 0, 0]);
    assert.isUndefined(ipv6Groups("1:2:3:4:5:6:7"));
    assert.isUndefined(ipv6Groups("1:2:3:4:5:6:7:8::"));
    assert.isUndefined(ipv6Groups("12345::"));
  });
});

describe("isPublicHostName", () => {
  it("allows ordinary names", () => {
    for (const host of [
      "zeke.so",
      "docs.zeke.so",
      "example.co.uk",
      "xn--bcher-kva.example.net",
      "a.b",
      "zeke.so.",
    ]) {
      assert.isTrue(isPublicHostName(host), host);
    }
  });

  it("refuses single labels, local and reserved names", () => {
    for (const host of [
      "localhost",
      "intranet",
      "printer",
      "foo.localhost",
      "localhost.",
      "nas.local",
      "db.internal",
      "router.home.arpa",
      "1.0.0.127.in-addr.arpa",
      "box.lan",
      "app.test",
      "x.invalid",
      "www.example",
      "hidden.onion",
      "ad.corp",
      "",
      ".",
      "a..b",
      "1.2.3.999",
    ]) {
      assert.isFalse(isPublicHostName(host), host);
    }
  });
});

describe("publicWebAddress", () => {
  it("normalises an allowed address", () => {
    assert.strictEqual(
      publicWebAddress("https://News.dev/Path?q=1#x"),
      "https://news.dev/Path?q=1#x",
    );
    assert.strictEqual(publicWebAddress("http://news.dev:80/"), "http://news.dev/");
    assert.strictEqual(publicWebAddress("https://news.dev:443/"), "https://news.dev/");
    assert.strictEqual(publicWebAddress("https://8.8.8.8/"), "https://8.8.8.8/");
    assert.strictEqual(
      publicWebAddress("https://[2606:4700::1111]/"),
      "https://[2606:4700::1111]/",
    );
  });

  it("refuses schemes other than http and https", () => {
    for (const address of [
      "ftp://news.dev/",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "data:text/html,hi",
      "gopher://news.dev/",
      "ws://news.dev/",
      "mailto:a@news.dev",
      "zeke-desktop://auth",
    ]) {
      assert.isUndefined(publicWebAddress(address), address);
    }
  });

  it("refuses credentials and other ports", () => {
    for (const address of [
      "https://user@news.dev/",
      "https://user:pass@news.dev/",
      "https://news.dev:8080/",
      "https://news.dev:80/",
      "http://news.dev:443/",
      "http://news.dev:22/",
    ]) {
      assert.isUndefined(publicWebAddress(address), address);
    }
  });

  it("refuses every odd way of writing a private IPv4 address, as the parser reads them", () => {
    for (const address of [
      "http://127.0.0.1/",
      "http://127.1/",
      "http://0x7f.1/",
      "http://0x7f000001/",
      "http://2130706433/",
      "http://017700000001/",
      "http://0177.0.0.1/",
      "http://0/",
      "http://0.0.0.0/",
      "http://10.1/",
      "http://169.254.169.254/latest/meta-data/",
      "http://[::1]/",
      "http://[::ffff:127.0.0.1]/",
      "http://[::ffff:169.254.169.254]/",
      "http://[fd00:ec2::254]/",
      "http://[fe80::1]/",
      "http://100.100.100.200/",
    ]) {
      assert.isUndefined(publicWebAddress(address), address);
    }
  });

  it("refuses local names and text that is not a URL", () => {
    for (const address of [
      "http://localhost/",
      "http://LOCALHOST:80/",
      "http://app.localhost/",
      "http://nas.local/",
      "http://metadata.google.internal/",
      "http://printer/",
      "news.dev",
      "/relative",
      "",
      `https://news.dev/${"a".repeat(2000)}`,
    ]) {
      assert.isUndefined(publicWebAddress(address), address);
    }
  });

  it("refuses Zeke's own zone at any depth, however it is written", () => {
    assert.strictEqual(ownZone, "zeke.so");
    for (const address of [
      "https://zeke.so/",
      "https://work.zeke.so/link-preview-pictures/w/image/x",
      "https://WORK.Zeke.SO./api/me",
      "http://a.b.zeke.so/",
      "https://zeke.so./invite#code=x",
    ]) {
      assert.isUndefined(publicWebAddress(address), address);
    }
    // A name that only ends in the same letters is someone else's.
    assert.strictEqual(publicWebAddress("https://notzeke.so/"), "https://notzeke.so/");
  });
});

describe("isUnderHost", () => {
  it("matches the host and the names under it, ignoring case and a trailing dot", () => {
    assert.isTrue(isUnderHost("work.zeke.so", "work.zeke.so"));
    assert.isTrue(isUnderHost("a.Work.Zeke.So.", "work.zeke.so"));
    assert.isTrue(isOwnZoneHost("zeke.so."));
    assert.isFalse(isUnderHost("otherwork.zeke.so", "work.zeke.so"));
    assert.isFalse(isUnderHost("zeke.so", "work.zeke.so"));
    assert.isFalse(isUnderHost("a.example.com", ""));
  });
});
