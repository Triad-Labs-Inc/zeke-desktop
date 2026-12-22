import * as Cloudflare from "@alchemy.run/cloudflare";
import { productionServerOrigin } from "@zeke/shared";
import * as Output from "alchemy/Output";
import { Config, Effect } from "effect";

/**
 * The production server's public address, `productionServerOrigin`, served
 * through Cloudflare for SaaS. Declared by `alchemy.run.ts` for the
 * deployed `prod` stage only.
 *
 * The DNS of the address's domain is not on Cloudflare, so the Worker
 * cannot have a native custom domain there. Instead, another zone of the
 * Cloudflare account (the SaaS zone) gets:
 *
 * - an originless, proxied `AAAA 100::` record, its fallback origin;
 * - the public hostname as a custom hostname, whose certificate Cloudflare
 *   issues by HTTP validation once the hostname points at the fallback
 *   origin;
 * - a Workers route for that hostname alone, so the zone's own hostnames
 *   are untouched.
 *
 * The domain's own DNS then needs one record, by hand: a `CNAME` from the
 * hostname to the fallback origin, which the Stack prints as
 * `publicHostnameCname`. See `docs/operations/production-deploy.md`.
 */

/** The hostname people reach the production server at. */
const productionHostname = new URL(productionServerOrigin).hostname;

/**
 * The setting that names the SaaS zone, such as `example.com`. It comes from
 * the deploy workflow's environment, so the zone's name stays out of the
 * repository. Required: without it the `prod` plan fails before anything
 * changes.
 */
const saasZoneConfigName = "ZEKE_SAAS_ZONE";

/** The first label of the fallback origin's record in the SaaS zone. */
const fallbackOriginLabel = "zeke-fallback";

export const declareProductionDomain = (workerName: Output.Output<string>) =>
  Effect.gen(function* () {
    const saasZoneName = yield* Config.String(saasZoneConfigName);
    const zone = Cloudflare.Zone.Zone.lookup({ name: saasZoneName });
    const fallbackRecord = yield* Cloudflare.DNS.Record("ProductionFallbackRecord", {
      zoneId: zone.zoneId,
      name: `${fallbackOriginLabel}.${saasZoneName}`,
      type: "AAAA",
      content: "100::",
      proxied: true,
    });
    const fallbackOrigin = yield* Cloudflare.CustomHostname.FallbackOrigin(
      "ProductionFallbackOrigin",
      { zoneId: zone.zoneId, origin: fallbackRecord.name },
    );
    const customHostname = yield* Cloudflare.CustomHostname.CustomHostname("ProductionHostname", {
      zoneId: zone.zoneId,
      hostname: productionHostname,
      ssl: {
        method: "http",
        type: "dv",
        settings: {
          minTlsVersion: "1.2",
          tls_1_3: "on",
          http2: "on",
        },
      },
    });
    yield* Cloudflare.Zone.Setting("ProductionAlwaysUseHttps", {
      zoneId: zone.zoneId,
      settingId: "always_use_https",
      value: "on",
    });
    yield* Cloudflare.Zone.Setting("ProductionSecurityHeader", {
      zoneId: zone.zoneId,
      settingId: "security_header",
      value: {
        strict_transport_security: {
          enabled: true,
          max_age: 31536000,
          include_subdomains: false,
          preload: false,
          nosniff: true,
        },
      },
    });
    yield* Cloudflare.Workers.WorkerRoute("ProductionRoute", {
      zoneId: zone.zoneId,
      // Cloudflare accepts a route for a hostname outside the zone only once
      // it is a custom hostname of the zone, so the route's pattern comes
      // from the custom hostname: the route is created after it.
      pattern: Output.map(customHostname.hostname, (hostname) => `${hostname}/*`),
      script: workerName,
    });
    return {
      serverUrl: productionServerOrigin,
      publicHostnameCname: Output.map(fallbackOrigin.origin, (target) => ({
        type: "CNAME",
        host: productionHostname,
        value: target,
      })),
      publicHostnameStatus: customHostname.status,
      publicCertificateStatus: customHostname.sslStatus,
    };
  });
