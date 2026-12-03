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
  addresses. The resolver is fixed in the code
  (`apps/server/src/linkPreviews/dnsOverHttps.ts`); a self-hoster who must
  use another changes it there.

Nothing in the Stack changed: no binding, secret or resource.

## Limits

| What                               | Limit                                                                       |
| ---------------------------------- | --------------------------------------------------------------------------- |
| Previews per message               | 3, its first different links                                                |
| Redirects                          | 3, each address checked again                                               |
| Time per page, resolving included  | 5 seconds                                                                   |
| Bytes read of a page               | 512 KiB, and never past `</head>`                                           |
| Page read starts per author        | 30 per 5 minutes per workspace (the room counts them)                       |
| Pictures the cache misses          | 120 per 5 minutes per reader per workspace                                  |
| Waiting for another message's read | 4 seconds                                                                   |
| Picture                            | 2 MiB, 40 megapixels by its own header; PNG, JPEG, GIF or WebP by its bytes |
| Icon                               | 256 KiB, same kinds                                                         |
| Title, description, site name      | 200, 300 and 100 characters                                                 |

A page over a person's limit is not read: its link shows no preview. The
message is never refused. A picture over the reader's limit is not served
that time (the one 404; the window offers Try again).

Accepted limit: every limit is counted by the workspace's room, in memory,
per person per workspace (`apps/server/src/live/windowLimits.ts`).
Someone in many workspaces gets a window in each, and a room that wakes
from hibernation starts fresh windows. A count across workspaces would
need a store of its own, which the Stack does not have.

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
  message is never read again because someone views it. Rows go only
  with their workspace.
- Pictures are kept in Cloudflare's cache of the data centre
  (`caches.default`) for a day, keyed by the workspace and a digest of the
  picture's address; a refused fetch is kept five minutes. Under
  `alchemy dev` there is no such cache, and each request fetches again.

## The workspace's switch

Owners and admins turn "Show link previews" off with
`PUT /api/workspaces/<id>/link-previews` and `{ "on": false }`. Off, the
server reads no page for the workspace, answers no preview and serves no
picture. Messages sent while it was off never had their pages read and
show none when it is turned on again.

## Debugging

The server logs only fixed sentences, never a link, a title or a page's
text: "Reading a message's link previews failed." for a read that broke
(the database, or a room that could not be told), and the room's own
sentences for its count. Slack's unfurl changes carry no version: the last
one the live queue works wins. A preview that never shows is, in order: the
switch, the person's limit, an address the rule refuses (a private or
local host, another port), a name that does not resolve to public
addresses, a page that answered no `200`, not HTML, or with neither a
title nor a description in its head.
