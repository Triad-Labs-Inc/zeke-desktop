import { assert, describe, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { previewOfHead } from "../src/LinkPreviews.ts";
import { dnsOverHttpsResolver, dnsOverHttpsUrl } from "../src/linkPreviews/dnsOverHttps.ts";
import {
  charsetOfContentType,
  mayServeIcon,
  metaCharsetOf,
  readHeadText,
  readPageHead,
} from "../src/linkPreviews/pageHead.ts";
import { decodeEntities, plainPreviewText, stripTags } from "../src/linkPreviews/previewText.ts";
import { fetchPublic, previewRedirects } from "../src/linkPreviews/publicFetch.ts";
import { slackLinkPreviewsOf } from "../src/linkPreviews/slackUnfurls.ts";

/** The parts of link previews that need no database: text, the head, fetching, Slack's unfurls. */

const streamOf = (chunks: ReadonlyArray<string>) => {
  let pulled = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull: (controller) => {
      const chunk = chunks[pulled];
      pulled += 1;
      if (chunk === undefined) {
        controller.close();
      } else {
        controller.enqueue(new TextEncoder().encode(chunk));
      }
    },
    cancel: () => {
      cancelled = true;
    },
  });
  return { stream, pulled: () => pulled, cancelled: () => cancelled };
};

const publicResolve = (host: string) =>
  Effect.succeed(
    host.startsWith("private")
      ? ["192.168.1.2"]
      : host.startsWith("mixed")
        ? ["93.184.216.34", "2606:4700::1111", "10.0.0.7"]
        : ["93.184.216.34"],
  );

/** The server's own public origin's host in these tests: a tunnel's, say. */
const ownHost = "chat.acme-team.com";
const redirectTo = (location: string) => () =>
  new Response(null, { status: 301, headers: { location } });

const answerOf =
  (records: Record<string, unknown>) => (input: Parameters<typeof globalThis.fetch>[0]) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    assert.strictEqual(`${url.origin}${url.pathname}`, dnsOverHttpsUrl);
    const body = records[url.searchParams.get("type") ?? ""];
    return Promise.resolve(
      body === undefined ? new Response(null, { status: 500 }) : Response.json(body),
    );
  };

describe("plainPreviewText", () => {
  it("decodes references once, removes tags, drops invisible characters and collapses spaces", () => {
    assert.strictEqual(
      decodeEntities("A &amp; B &lt;i&gt; &#39;x&#x27; &copy; &unknown; &amp;lt;"),
      "A & B <i> 'x' © &unknown; &lt;",
    );
    assert.strictEqual(decodeEntities("&#0; &#xD800; &#1114112;"), "� � �");
    assert.strictEqual(stripTags("a <b>bold</b> < c <script>x"), "a  bold  < c  x");
    assert.strictEqual(stripTags("cut <scr"), "cut ");
    assert.strictEqual(
      plainPreviewText(
        "  <b>Hello</b>\n\t&lt;script&gt;alert(1)&lt;/script&gt; world‮\u0000​ ",
        200,
      ),
      "Hello alert(1) world",
    );
    assert.strictEqual(plainPreviewText("👩‍💻 dev", 200), "👩‍💻 dev");
    assert.isNull(plainPreviewText(" <br> ", 200));
    assert.isNull(plainPreviewText(undefined, 200));
  });

  it("cuts to whole characters", () => {
    assert.strictEqual(plainPreviewText("😀".repeat(10), 3), "😀😀😀");
    assert.strictEqual(plainPreviewText("a".repeat(250), 200)?.length, 200);
  });

  it("handles hostile text without hanging", () => {
    assert.strictEqual(
      plainPreviewText(`${"&".repeat(5_000)}${"<a".repeat(5_000)}`, 300)?.length,
      300,
    );
    assert.isString(decodeEntities("&#".repeat(20_000)));
    assert.strictEqual(stripTags("<a".repeat(20_000)), "");
  });
});

describe("readPageHead", () => {
  it("reads Open Graph, then Twitter, then the title and description", () => {
    const head = readPageHead(`<!doctype html><HTML><Head>
      <title>The &amp; title</title>
      <!-- <meta property="og:title" content="commented out"> -->
      <script>var x = '<meta property="og:title" content="in a script">';</script>
      <meta name="twitter:title" content="Twitter title">
      <meta property='og:title' content='OG title'>
      <meta name=description content=Plain>
      <meta property="og:image" content="/a.png"><meta property="og:image:width" content="800">
      <link rel="shortcut icon" href="/favicon.png">
      <link rel="apple-touch-icon" href="/apple.png">
      </head><body><meta property="og:description" content="in the body"></body>`);
    assert.deepStrictEqual(head, {
      title: "OG title",
      description: "Plain",
      image: "/a.png",
      imageWidth: "800",
      icon: "/favicon.png",
    });
  });

  it("keeps the title when nothing better comes, and survives broken markup", () => {
    assert.deepStrictEqual(readPageHead("<head><title>Only</title>"), { title: "Only" });
    // A page cut off inside a tag still gives what the tag said.
    assert.deepStrictEqual(readPageHead('<head><meta content="x" property="og:title"'), {
      title: "x",
    });
    assert.deepStrictEqual(readPageHead('<meta property="og:title" content="unclosed'), {});
    assert.deepStrictEqual(readPageHead("<<<>>><!><?xml?><title"), { title: "" });
    assert.deepStrictEqual(readPageHead("no tags at all"), {});
  });

  it("handles hostile input without backtracking", () => {
    assert.deepStrictEqual(readPageHead(`<head>${"<meta a=".repeat(5_000)}`), {});
    assert.deepStrictEqual(readPageHead(`<head>${'<meta content="'.repeat(5_000)}`), {});
    assert.deepStrictEqual(readPageHead(`<head>${"<".repeat(50_000)}`), {});
    assert.isObject(
      readPageHead(`<head><meta content="${"x".repeat(50_000)}" property="og:title">`),
    );
  });
});

describe("the icon a head offers", () => {
  it("passes over ICO and SVG icons, by their type or their address", () => {
    assert.isFalse(mayServeIcon("/favicon.ico", undefined));
    assert.isFalse(mayServeIcon("/logo.SVG?v=2", undefined));
    assert.isFalse(mayServeIcon("/i", "image/svg+xml"));
    assert.isFalse(mayServeIcon("/i", " image/x-icon "));
    assert.isTrue(mayServeIcon("/icon-192.png", "image/png"));
    assert.isTrue(mayServeIcon("/icon?v=2", undefined));
    assert.deepStrictEqual(
      readPageHead(
        '<head><link rel="icon" href="/favicon.ico"><link rel="icon" type="image/svg+xml" href="/a">' +
          '<link rel="icon" href="/icon.png"></head>',
      ),
      { icon: "/icon.png" },
    );
  });
});

/** A head whose title is "Café" with é as windows-1252's single byte 0xE9. */
const latin1Head = (head: string) =>
  new ReadableStream<Uint8Array>({
    start: (controller) => {
      const bytes = Array.from(`<head>${head}<title>Caf\u00e9</title></head>`, (character) =>
        character.charCodeAt(0),
      );
      controller.enqueue(new Uint8Array(bytes));
      controller.close();
    },
  });
const titleOf = (text: string) => readPageHead(text).title;
const bytes = (text: string) => new TextEncoder().encode(text);

describe("readHeadText", () => {
  it("stops at the end of the head, even split across chunks", async () => {
    const source = streamOf(["<head><title>x</title></he", "ad><body>", "never read", "never"]);
    const text = await readHeadText(source.stream, 1024);
    assert.include(text, "</he");
    assert.notInclude(text, "never");
    assert.isTrue(source.cancelled());
  });

  it("cancels the read when its signal aborts", async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => controller.enqueue(new TextEncoder().encode("<head>")),
      cancel: () => {
        cancelled = true;
      },
    });
    const abort = new AbortController();
    const reading = readHeadText(stream, 1024, abort.signal);
    abort.abort();
    await reading.catch(() => undefined);
    assert.isTrue(cancelled);
  });

  it("decodes as the answer's charset says, else as the page's own meta, else UTF-8", async () => {
    assert.strictEqual(
      titleOf(await readHeadText(latin1Head(""), 1024, undefined, "windows-1252")),
      "Caf\u00e9",
    );
    assert.strictEqual(
      titleOf(await readHeadText(latin1Head('<meta charset="ISO-8859-1">'), 1024)),
      "Caf\u00e9",
    );
    assert.strictEqual(
      titleOf(
        await readHeadText(
          latin1Head('<meta http-equiv="Content-Type" content="text/html; charset=windows-1252">'),
          1024,
        ),
      ),
      "Caf\u00e9",
    );
    // An unknown label is passed over; a page naming UTF-16 in ASCII is read as UTF-8.
    assert.strictEqual(
      titleOf(await readHeadText(latin1Head('<meta charset="utf-16">'), 1024, undefined, "nope")),
      "Caf\ufffd",
    );
    // The answer's charset wins over the page's.
    assert.strictEqual(
      titleOf(await readHeadText(latin1Head('<meta charset="utf-8">'), 1024, undefined, "latin1")),
      "Caf\u00e9",
    );
    const utf8 = streamOf(["<head><title>Caf\u00e9 \u{1F600}</title></head>"]);
    assert.strictEqual(titleOf(await readHeadText(utf8.stream, 1024)), "Caf\u00e9 \u{1F600}");
  });

  it("finds the page's own charset in its first 1024 bytes only, past comments", () => {
    assert.strictEqual(metaCharsetOf(bytes('<head><meta charset="Shift_JIS">')), "shift_jis");
    assert.strictEqual(metaCharsetOf(bytes("<head><META CHARSET=koi8-r>")), "koi8-r");
    assert.strictEqual(
      metaCharsetOf(
        bytes('<meta http-equiv="Content-Type" content="text/html; charset=windows-1252">'),
      ),
      "windows-1252",
    );
    assert.strictEqual(
      metaCharsetOf(bytes('<!-- <meta charset="big5"> --><meta charset="euc-kr">')),
      "euc-kr",
    );
    assert.isUndefined(metaCharsetOf(bytes('<meta name="description" content="x">')));
    assert.isUndefined(metaCharsetOf(bytes(`<head>${" ".repeat(1100)}<meta charset="big5">`)));
  });

  it("reads the charset parameter of a content type", () => {
    assert.strictEqual(charsetOfContentType("text/html; charset=Shift_JIS"), "Shift_JIS");
    assert.strictEqual(charsetOfContentType('text/html;charset="utf-8"'), "utf-8");
    assert.isUndefined(charsetOfContentType("text/html"));
    assert.isUndefined(charsetOfContentType(null));
  });

  it("stops at the byte bound", async () => {
    const source = streamOf(Array.from({ length: 100 }, () => "x".repeat(1000)));
    const text = await readHeadText(source.stream, 4096);
    assert.strictEqual(text.length, 4096);
    assert.isBelow(source.pulled(), 10);
  });
});

describe("previewOfHead", () => {
  it("cleans the texts and keeps only pictures the rule allows, resolved against the page", () => {
    assert.deepStrictEqual(
      previewOfHead(
        {
          title: " A <b>title</b> ",
          description: "d",
          siteName: "S",
          image: "/pic.png?a=1&amp;b=2",
          imageWidth: "1200",
          imageHeight: "630",
          icon: "http://127.0.0.1/icon.png",
        },
        "https://site.example.com/page",
      ),
      {
        title: "A title",
        description: "d",
        siteName: "S",
        // The address's references are decoded, as a browser reads it.
        imageUrl: "https://site.example.com/pic.png?a=1&b=2",
        imageWidth: 1200,
        imageHeight: 630,
      },
    );
    assert.isNull(previewOfHead({ image: "/x.png" }, "https://site.example.com/"));
    assert.deepStrictEqual(
      previewOfHead(
        { title: "t", image: "javascript:alert(1)", imageWidth: "99999999" },
        "https://site.example.com/",
      ),
      { title: "t" },
    );
    // A size needs both sides.
    assert.deepStrictEqual(
      previewOfHead({ title: "t", image: "/a.png", imageWidth: "10" }, "https://site.example.com/"),
      { title: "t", imageUrl: "https://site.example.com/a.png" },
    );
  });
});

/** Runs `fetchPublic` of `address` against `answers`: its exit and what it fetched. */
const runFetch = (answers: Record<string, () => Response>, address: string) => {
  const fetched: Array<string> = [];
  const fetch: typeof globalThis.fetch = (input) => {
    const url = input instanceof Request ? input.url : input.toString();
    fetched.push(url);
    const answer = answers[url];
    return Promise.resolve(answer === undefined ? new Response(null, { status: 404 }) : answer());
  };
  return Effect.exit(
    fetchPublic({ fetch, resolve: publicResolve, ownHost }, address, "text/html"),
  ).pipe(Effect.map((exit) => ({ exit, fetched })));
};

describe("fetchPublic", () => {
  it.effect("follows redirects by hand, checking each address", () =>
    Effect.gen(function* () {
      const ok = yield* runFetch(
        {
          "https://a.example.com/": redirectTo("/b"),
          "https://a.example.com/b": () => new Response("hi"),
        },
        "https://a.example.com/",
      );
      assert.isTrue(Exit.isSuccess(ok.exit));
      assert.deepStrictEqual(ok.fetched, ["https://a.example.com/", "https://a.example.com/b"]);

      for (const location of [
        "http://127.0.0.1/",
        "http://[::1]/",
        "http://0x7f.1/",
        "http://localhost/",
        "https://private.example.com/",
        "file:///etc/passwd",
        "https://a.example.com:8443/",
        "https://mixed.example.com/",
        "https://chat.acme-team.com/link-preview-pictures/w/image/x",
        "https://cdn.chat.acme-team.com/",
        "https://work.zeke.so/api/me",
        "https://zeke.so./",
      ]) {
        const refused = yield* runFetch(
          { "https://a.example.com/": redirectTo(location) },
          "https://a.example.com/",
        );
        assert.isTrue(Exit.isFailure(refused.exit), location);
        assert.deepStrictEqual(refused.fetched, ["https://a.example.com/"], location);
      }
    }),
  );

  it.effect("refuses too many redirects, a redirect with no address, and anything but a 200", () =>
    Effect.gen(function* () {
      const loop: Record<string, () => Response> = {};
      for (let hop = 0; hop <= previewRedirects + 1; hop += 1) {
        loop[`https://a.example.com/${String(hop)}`] = redirectTo(`/${String(hop + 1)}`);
      }
      const looped = yield* runFetch(loop, "https://a.example.com/0");
      assert.isTrue(Exit.isFailure(looped.exit));
      assert.strictEqual(looped.fetched.length, previewRedirects + 1);
      const noLocation = yield* runFetch(
        { "https://a.example.com/": () => new Response(null, { status: 302 }) },
        "https://a.example.com/",
      );
      assert.isTrue(Exit.isFailure(noLocation.exit));
      const notOk = yield* runFetch(
        { "https://a.example.com/": () => new Response("x", { status: 500 }) },
        "https://a.example.com/",
      );
      assert.isTrue(Exit.isFailure(notOk.exit));
      const privateName = yield* runFetch({}, "https://private.example.com/");
      assert.isTrue(Exit.isFailure(privateName.exit));
      assert.deepStrictEqual(privateName.fetched, []);
      const credentials = yield* runFetch({}, "https://user:pass@a.example.com/");
      assert.isTrue(Exit.isFailure(credentials.exit));
    }),
  );

  it.effect(
    "never fetches the server's own host, Zeke's zone, or a name with any private address",
    () =>
      Effect.gen(function* () {
        for (const address of [
          "https://chat.acme-team.com/",
          "https://CHAT.acme-team.com./x",
          "https://a.chat.acme-team.com/",
          "https://zeke.so/",
          "https://work.zeke.so/link-preview-pictures/w/image/x",
          "https://mixed.example.com/",
        ]) {
          const refused = yield* runFetch({ [address]: () => new Response("hi") }, address);
          assert.isTrue(Exit.isFailure(refused.exit), address);
          assert.deepStrictEqual(refused.fetched, [], address);
        }
        // Another host of the same parent is someone else's.
        const sibling = yield* runFetch(
          { "https://www.acme-team.com/": () => new Response("hi") },
          "https://www.acme-team.com/",
        );
        assert.isTrue(Exit.isSuccess(sibling.exit));
      }),
  );
});

describe("dnsOverHttpsResolver", () => {
  it.effect("answers every address of both kinds", () =>
    Effect.gen(function* () {
      const resolve = dnsOverHttpsResolver(
        answerOf({
          A: {
            Status: 0,
            Answer: [
              { type: 5, data: "cdn.example.net." },
              { type: 1, data: "93.184.216.34" },
            ],
          },
          AAAA: { Status: 0, Answer: [{ type: 28, data: "2606:4700::1111" }] },
        }),
      );
      assert.deepStrictEqual(yield* resolve("a.example.com"), ["93.184.216.34", "2606:4700::1111"]);
    }),
  );

  it.effect("fails for a name that does not exist, no address, or a resolver that fails", () =>
    Effect.gen(function* () {
      for (const records of [
        { A: { Status: 3 }, AAAA: { Status: 3 } },
        { A: { Status: 0 }, AAAA: { Status: 0 } },
        { A: { Status: 0, Answer: [{ type: 1, data: "1.1.1.1" }] } },
        { A: "not json shape", AAAA: { Status: 0 } },
        // An answer past its bound is never read whole.
        {
          A: { Status: 0, Answer: [{ type: 1, data: "1.1.1.1" }], padding: "x".repeat(70_000) },
          AAAA: { Status: 0 },
        },
      ]) {
        const exit = yield* Effect.exit(dnsOverHttpsResolver(answerOf(records))("a.example.com"));
        assert.isTrue(Exit.isFailure(exit), JSON.stringify(records));
      }
    }),
  );
});

describe("slackLinkPreviewsOf", () => {
  it("reads Slack's unfurls, at most three different links, as plain text", () => {
    const previews = slackLinkPreviewsOf([
      {
        from_url: "https://news.example.com/a",
        title: "*Big* &amp; <https://x.example.com|bold> news",
        text: "Line one\nline <b>two</b>",
        service_name: "News",
        service_icon: "https://news.example.com/icon.png",
        image_url: "https://images.example.com/a.png",
        image_width: 800,
        image_height: 400,
      },
      { from_url: "https://news.example.com/a", title: "duplicate" },
      { title: "no link: an app's attachment, not an unfurl" },
      { original_url: "javascript:alert(1)", title: "refused link" },
      {
        original_url: "https://b.example.com/",
        text: "only a text",
        thumb_url: "http://169.254.169.254/latest",
        service_icon: "file:///etc/passwd",
      },
      {
        from_url: "https://c.example.com/",
        title: "c",
        thumb_url: "https://c.example.com/t.png",
        thumb_width: 80,
        thumb_height: 80,
      },
      { from_url: "https://d.example.com/", title: "past the cap" },
      "not an object",
    ]);
    assert.deepStrictEqual(previews, [
      {
        source: "slack",
        url: "https://news.example.com/a",
        siteName: "News",
        title: "*Big* & bold news",
        description: "Line one line two",
        imageUrl: "https://images.example.com/a.png",
        iconUrl: "https://news.example.com/icon.png",
        imageWidth: 800,
        imageHeight: 400,
      },
      { source: "slack", url: "https://b.example.com/", description: "only a text" },
      {
        source: "slack",
        url: "https://c.example.com/",
        title: "c",
        imageUrl: "https://c.example.com/t.png",
        imageWidth: 80,
        imageHeight: 80,
      },
    ]);
    assert.isNull(slackLinkPreviewsOf(undefined));
    assert.isNull(slackLinkPreviewsOf([{ from_url: "https://e.example.com/" }]));
  });
});
