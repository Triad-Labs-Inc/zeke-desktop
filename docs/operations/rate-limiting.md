# HTTP Rate Limiting Operations Runbook

This document records the active HTTP rate-limiting controls in `zeke-desktop` for SOC 2 Logical Access (CC6.1, CC6.6) and Availability (A1.1) audit evidence.

## Architecture

Rate limiting is enforced in two complementary layers at the Cloudflare Worker (`apps/server`):

1. **Cloudflare Workers `RateLimit` bindings (`apps/server/src/Server.ts` & `apps/server/src/RateLimit.ts`)**: Enforced centrally in `apps/server/src/handleRequest.ts` before route handlers touch Postgres, Durable Objects, or external APIs.
2. **Better Auth persistent database rate limiting (`apps/server/src/betterAuth.ts` & `packages/db/src/schema.ts`)**: Persists per-endpoint auth counters in the Postgres `rate_limits` table (`storage: "database"`) so brute-force limits hold across stateless Cloudflare Worker isolates.

Existing scoped controls remain unchanged:

- `/ingest/*` PostHog reverse proxy continues to use `INGEST_RATE_LIMIT` (`namespaceId: 4011`, 2,000 req / 60s per IP) plus the manual Cloudflare edge WAF rule (see [posthog-analytics.md](posthog-analytics.md)). Zone-level `http_ratelimit` rulesets are intentionally kept out of Alchemy IaC so deploys never overwrite other `zeke.so` zone rules.
- Durable Object workspace `Room` limits (`apps/server/src/live/Room.ts` and `windowLimits.ts`) continue to throttle WebSocket actions and workspace email invites.

## Active Tiers & Key Scopes

Client IPs are extracted exclusively from Cloudflare's trusted `cf-connecting-ip` header (never from spoofable `x-forwarded-for`). Authenticated routes enforce both a generous per-IP burst cap (supporting shared office NATs) and a per-user quota keyed by authenticated Better Auth user ID.

| Tier                     | Cloudflare Binding    | Namespace ID | Routes                                                                                               | Key Scope                       | Limit           | Store-Failure Policy                            |
| ------------------------ | --------------------- | ------------ | ---------------------------------------------------------------------------------------------------- | ------------------------------- | --------------- | ----------------------------------------------- |
| Auth                     | `AUTH_RATE_LIMIT`     | `4012`       | `/api/auth/*`, `POST /api/auth/sign-out`                                                             | `auth:ip:<cf-connecting-ip>`    | 60 req / 60s    | Fallback to local per-isolate cap + warning log |
| Public Lookups           | `PUBLIC_RATE_LIMIT`   | `4013`       | `GET /p/<token>` (pages & media), `POST /api/invites/preview`, `/api/invites/accept`, `/downloads/*` | `public:ip:<cf-connecting-ip>`  | 120 req / 60s   | Fallback to local per-isolate cap + warning log |
| Authenticated API (User) | `API_USER_RATE_LIMIT` | `4014`       | `/api/me`, `/api/me/*`, `/api/push-devices*`, `/api/workspaces/*`, `POST /api/invites/accept`        | `api:user:<userId>`             | 300 req / 60s   | Fail open + warning log                         |
| Authenticated API (IP)   | `API_IP_RATE_LIMIT`   | `4015`       | Same as Authenticated API (User)                                                                     | `api:ip:<cf-connecting-ip>`     | 1,200 req / 60s | Fail open + warning log                         |
| Webhooks                 | `WEBHOOK_RATE_LIMIT`  | `4016`       | `/api/slack/*`                                                                                       | `webhook:ip:<cf-connecting-ip>` | 600 req / 60s   | Fail open + warning log                         |
| Analytics Proxy          | `INGEST_RATE_LIMIT`   | `4011`       | `/ingest/*`                                                                                          | `<cf-connecting-ip>`            | 2,000 req / 60s | Fail open                                       |

### Better Auth Database-Backed Rules (`rate_limits` table)

| Auth Endpoint              | Key Scope                 | Limit         |
| -------------------------- | ------------------------- | ------------- |
| Default (`/api/auth/*`)    | `cf-connecting-ip` + path | 60 req / 60s  |
| `/api/auth/sign-in/social` | `cf-connecting-ip` + path | 20 req / 60s  |
| `/api/auth/electron/token` | `cf-connecting-ip` + path | 30 req / 60s  |
| `/api/auth/sign-out`       | `cf-connecting-ip` + path | 30 req / 60s  |
| `/api/auth/get-session`    | `cf-connecting-ip` + path | 120 req / 60s |

## Response Format & Logging

Rejected requests receive:

- HTTP `429 Too Many Requests`
- `Retry-After: <seconds>`
- `Cache-Control: no-store`
- JSON body `{ "error": "rate_limited", "retryAfterSeconds": <seconds> }`

Structured rejection warnings are emitted via `Effect.logWarning` with `{ event: "rate_limit_exceeded", tier, scope, route, method, retryAfterSeconds }` using `sanitizeUrlOrPath` and omitting tokens, cookies, and request bodies.

## Override & Incident Procedures

1. **Adjusting a tier limit**: Update `rateLimitTierConfigs` in `apps/server/src/RateLimit.ts` (or `customRules` in `apps/server/src/betterAuth.ts`), verify with `pnpm check`, and deploy via the normal Alchemy pipeline.
2. **Clearing a stuck Better Auth counter**: Delete the affected row from `rate_limits` in Postgres (`DELETE FROM rate_limits WHERE key LIKE '%<ip>%';`) during an incident.
3. **Investigating false positives**: Filter Worker logs for `"event":"rate_limit_exceeded"` or `"event":"rate_limit_store_error"` to identify the affected tier, scope, and sanitized route.
