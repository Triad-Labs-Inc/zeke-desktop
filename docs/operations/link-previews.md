# Link previews

The server reads the pages a message links to and serves their pictures;
the desktop app never fetches a page, so a reader's address never reaches
a linked site. The rules are in the code: the address rule in
`packages/shared/src/linkPreviewAddresses.ts`, what a message keeps in
`packages/db/src/linkPreviews.ts`, the fetching in
`apps/server/src/LinkPreviews.ts`. This page is what to know to run it.

## What it reaches

- **Linked sites**, over `http` or `https` on the default port, as
  `ZekeLinkPreview/1.0 (+https://work.zeke.so)`, asking for HTML, then for
  the page's image and the site's icon when a reader's app asks for them.
- **Cloudflare's DNS over HTTPS** at `https://cloudflare-dns.com/dns-query`
  (the JSON API), once for `A` and once for `AAAA` per host name and per
  redirect. A name is refused unless it resolves, and only to public
  addresses, every one of them (a name with one private address among
  public ones is refused). The resolver is fixed in the code
  (`apps/server/src/linkPreviews/dnsOverHttps.ts`); a self-hoster who must
  use another changes it there.

Never fetched: Zeke's own zone (`zeke.so` and every name under it,
derived from `productionServerOrigin`) and the server's own public
origin's host with the names under it, at every hop, redirects and
pictures included. Cloudflare's `caches.default` is shared with fetches
of the same zone, so a link to our own addresses could reach what the
server keeps for another workspace. A self-hoster whose Worker shares a
zone with other hosts should know that only the public origin's host and
the names under it are refused, not its whole zone.

Never fetched either, only shown as the links they are: one-time links
(`looksLikeOneTimeLink` in `packages/shared/src/linkPreviewRules.ts`: a
path word such as `reset`, `password`, `verify`, `confirm`, `magic`,
`login`, `signin`, `auth`, `sso`, `token`, `otp`, `unsubscribe`, `unsub`,
`invite`, `invitation`, `accept`, `activate` or `onetime`, or a query or
fragment key such as `token`, `access_token`, `code`, `otp`, `key`,
`apiKey`, `signature`, `X-Amz-Signature`, `sig`, `hash`, `secret`,
`ticket`, `jwt`, `nonce`, `passcode` or `pwd`), and
every link in someone's notes (their conversation with only
themselves). The rule errs towards no preview.

`http://` and `https://` of one page, and a host with a trailing dot,
are one link: a preview is kept and read under `https://` only, so a site
that answers only over plain http shows no preview.

Nothing in the Stack changed: no binding, secret or resource. The
migration `link_preview_limits_and_sweep` adds `link_preview_user_reads`,
a column and an index on `link_preview_pages`, and a GIN index of the
messages with previews.

## Limits

| What                               | Limit                                                                       |
| ---------------------------------- | --------------------------------------------------------------------------- |
| Previews per message               | 3, its first different links                                                |
| Redirects                          | 3, each address checked again                                               |
| Time per page, resolving included  | 5 seconds                                                                   |
| Bytes read of a page               | 512 KiB, and never past `</head>`                                           |
| Page read starts per author        | 30 per 5 minutes per workspace (the room), and across all workspaces        |
| Pictures the cache misses          | 120 per 5 minutes per reader per workspace, and across all workspaces       |
| Waiting for another message's read | 4 seconds                                                                   |
| Picture                            | 2 MiB, 40 megapixels by its own header; PNG, JPEG, GIF or WebP by its bytes |
| Icon                               | 256 KiB, same kinds                                                         |
| Title, description, site name      | 200, 300 and 100 characters                                                 |

A page over a person's limit is not read: its link shows no preview. The
message is never refused. A picture over the reader's limit is not served
that time (the one 404; the window offers Try again).

Each limit is counted twice: by the workspace's room, in memory, per
person per workspace (`apps/server/src/live/windowLimits.ts`; a room
that wakes from hibernation starts fresh windows), and, for what the
room lets through, per person across every workspace in Postgres
(`link_preview_user_reads`, `packages/db/src/linkPreviewUserReads.ts`:
one upsert per page read or picture cache miss, one row per person and
kind). The second is what bounds a person in many workspaces, and links
that differ only in their query string, each its own page and picture.
Its rows are deleted an hour after their window ended.

Icons: a page's `<link rel="icon">` whose `type` or extension says ICO or
SVG is passed over, since the picture route serves only PNG, JPEG, GIF
and WebP. Any other icon that turns out to be of no served kind answers
the one 404, and the window falls back to the site's initial.

## Caching

- A page's read is kept per workspace, never shared between workspaces,
  so no workspace learns from a fast answer that another linked the page.
  A ready read is read again for a new message after a day, an empty one
  after an hour, and a read that never ended (the Worker stopped) after a
  minute; a message sent meanwhile shows what the last read gave. A
  message is never read again because someone views it. The hourly
  sweep deletes, at most 500 a run, the rows that expired over a day ago
  and that no message of their workspace links; a message that links the
  page later reads it again.
- Pictures are kept in Cloudflare's cache of the data centre
  (`caches.default`) for a day, keyed by the workspace and a digest of the
  picture's address under `https://picture-cache.invalid`, a host no
  request can name; a refused fetch is kept five minutes. Under
  `alchemy dev` there is no such cache, and each request fetches again.
- A page's head is decoded by the answer's `content-type` charset, else
  the page's own `<meta charset>` in its first 1024 bytes, else UTF-8. A charset the runtime's
  `TextDecoder` does not know is passed over (whether the deployed
  Workers runtime knows the legacy encodings is not yet confirmed).

## The workspace's switch

Owners and admins turn "Show link previews" off with
`PUT /api/workspaces/<id>/link-previews` and `{ "on": false }`. Off, the
server reads no page for the workspace, answers no preview and serves no
picture. Messages sent while it was off never had their pages read and
show none when it is turned on again (known limit: nothing reads them
afterwards).

## Known limits

- DNS rebinding: the fetch resolves a name again after the check, so a
  name whose answer changes between the two could lead it elsewhere.
  Deployed Workers cannot reach private addresses; under `alchemy dev`
  the developer's own network is the exposure, accepted for development.
- No back-fill: messages sent while the switch was off, or whose page was
  over a limit, keep no preview.

## Debugging

The server logs only fixed sentences, never a link, a title or a page's
text: "Reading a message's link previews failed." for a read that broke
(the database, or a room that could not be told), and the room's own
sentences for its count. Slack's unfurl changes carry no version: the last
one the live queue works wins. A preview that never shows is, in order: the
switch, someone's notes, the person's limit (per workspace, or across
workspaces), an address the rule refuses (a private or local host,
another port, Zeke's own zone), a one-time link, a name that does not resolve to public
addresses, a page that answered no `200`, not HTML, or with neither a
title nor a description in its head.
