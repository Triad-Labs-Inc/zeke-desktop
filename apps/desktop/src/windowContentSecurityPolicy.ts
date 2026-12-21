import { type TelemetryBuildSettings, telemetryConnectOrigins } from "./telemetryBuild.ts";

/**
 * The built window's Content Security Policy, which
 * `electron.vite.config.ts` adds to the page as a `<meta>` tag.
 */

// ui-sdk adds a small <style> element at runtime, hence 'unsafe-inline' for
// styles only. Scripts stay 'self'. Images may be `blob:`: the message box
// draws an attached image from an object URL of its own bytes
// (`attachments-provider.tsx`), never a remote address. `zeke-file:` is the
// main process's own scheme for the pictures of message files
// (`messageFileUrls.ts`), which fetches them with the account's token: the
// page never reaches the server. Videos and sounds play from the same scheme
// (`zeke-file://media/…`), the only `media-src` besides `blob:`, which the
// message box uses to read a video's poster and length from the person's own
// file before it is sent; nothing else may play. Workers may start only
// from `blob:`: the PDF worker (`lib/pdf.ts`), built inline so it takes this
// policy, whose `script-src 'self'` then holds inside it.
const baseContentSecurityPolicy =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: zeke-file:; media-src blob: zeke-file:; worker-src blob:";

/**
 * The window's policy. A build with telemetry (`src/telemetryBuild.ts`)
 * may also send to the server's `/ingest` (and a development override's
 * origin): `connect-src` only, never `script-src`, since the PostHog
 * bundle is compiled in and loads nothing from anywhere. A build without
 * it keeps the policy above exactly.
 */
export const contentSecurityPolicyFor = (telemetry: TelemetryBuildSettings) => {
  const origins = telemetryConnectOrigins(telemetry);
  return origins.length === 0
    ? baseContentSecurityPolicy
    : `${baseContentSecurityPolicy}; connect-src 'self' ${origins.join(" ")}`;
};
