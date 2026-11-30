import { readMessageFileUrl } from "@zeke/shared";
import { fileContentTypes, type FileKind } from "@zeke/shared/messageFileRules";
import { Effect } from "effect";
import { type FileAnswer, MessageFiles } from "./MessageFiles.ts";

/**
 * The answers of the app's own scheme for message images
 * (`messageFileScheme`, the addresses in `@zeke/shared`'s
 * `messageFileUrls.ts`), without Electron: `electronServices.ts` hands
 * each request of the scheme here, and tests call it directly.
 *
 * The scheme is registered on the window's session only, which loads
 * nothing but the app's own page (no other page, no pop-up, no
 * navigation: see `index.ts`), so only that page can ask. A request that
 * names another page as its referrer is refused all the same, and so is
 * anything but a `GET` of an address read back strictly. The answer
 * carries the picture's bytes and nothing else: never a token, a server
 * address or a name. Its `content-type` is only ever one of the four image
 * types, from the kind the server detected; `nosniff` keeps the page from
 * reading it as anything else, and nothing is cached by the browser.
 */

/** The headers of every picture the scheme answers. */
export const pictureHeaders = (kind: FileKind, size: number) => ({
  "content-type": fileContentTypes[kind],
  "content-length": String(size),
  "x-content-type-options": "nosniff",
  "cache-control": "no-store",
  "content-security-policy": "default-src 'none'; sandbox",
});

/**
 * Whether `referrer` is the app's own page, at `appPageUrl` (a file in the
 * packaged app, the development server in a development run), or says
 * nothing: an image's request may carry none.
 */
export const isAppReferrer = (referrer: string | null, appPageUrl: string) => {
  if (referrer === null || referrer === "") {
    return true;
  }
  let from: URL;
  let page: URL;
  try {
    from = new URL(referrer);
    page = new URL(appPageUrl);
  } catch {
    return false;
  }
  return page.protocol === "file:"
    ? from.protocol === "file:" && from.pathname === page.pathname
    : from.origin === page.origin;
};

const statusOf = (answer: Exclude<FileAnswer, { readonly status: "ok" }>) =>
  answer.status === "not-found" ? 404 : 503;

/** The response to one request of the scheme from the window. */
export const answerFileRequest = (
  request: { readonly method: string; readonly url: string; readonly headers: Headers },
  appPageUrl: string,
) =>
  Effect.gen(function* () {
    const read = readMessageFileUrl(request.url);
    if (
      request.method !== "GET" ||
      !isAppReferrer(request.headers.get("referer"), appPageUrl) ||
      read === undefined
    ) {
      return new Response(null, { status: 404 });
    }
    const answer = yield* (yield* MessageFiles).serve(read.rendition, read.place);
    if (answer.status !== "ok") {
      return new Response(null, { status: statusOf(answer) });
    }
    return new Response(answer.body as ConstructorParameters<typeof Response>[0], {
      status: 200,
      headers: pictureHeaders(answer.kind, answer.size),
    });
  }).pipe(
    // Nothing here may fail the request with an error page.
    Effect.catchCause(() => Effect.succeed(new Response(null, { status: 404 }))),
  );
