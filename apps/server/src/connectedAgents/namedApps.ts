import { isUnderHost } from "@zeke/shared/linkPreviewAddresses";

/**
 * Well-known apps that register themselves, so that Zeke cannot tell them
 * from another app using their name. One is shown by its name only when
 * people are sent back to that app itself; it stays "not verified".
 */
export interface NamedApp {
  readonly name: string;
  /** Hosts, with every name under them, that are the app's own. */
  readonly sites: ReadonlyArray<string>;
  /** How its other own addresses start. */
  readonly addresses: ReadonlyArray<string>;
  /** Addresses on the person's computer that it adds to its own ones; alone they prove nothing. */
  readonly besides?: ReadonlyArray<string>;
}

/**
 * Editors built on VS Code (Kiro, Trae, Windsurf) hand their link scheme to
 * any extension, named by the host, and their own host is not documented:
 * only their sites count until it is.
 */
export const namedApps: ReadonlyArray<NamedApp> = [
  {
    // https://cursor.com/docs/mcp and Cursor's staff on
    // https://forum.cursor.com/t/171867, both read on 2026-12-30.
    name: "Cursor",
    sites: ["cursor.com"],
    addresses: ["cursor://anysphere.cursor-mcp/"],
    besides: ["http://localhost:8787/callback"],
  },
  { name: "Goose", sites: ["goose-docs.ai"], addresses: ["goose://"] },
  { name: "Kiro", sites: ["kiro.dev"], addresses: [] },
  { name: "Raycast", sites: ["raycast.com"], addresses: ["raycast://", "com.raycast:/"] },
  { name: "Trae", sites: ["trae.ai"], addresses: [] },
  { name: "Warp", sites: ["warp.dev"], addresses: ["warp://"] },
  { name: "Windsurf", sites: ["windsurf.com"], addresses: [] },
  { name: "Zed", sites: ["zed.dev"], addresses: ["zed://"] },
];

/** Whether a web address, such as the one an identity is published at, is on the app's own sites. */
export const isOnSiteOf = (app: NamedApp, address: string): boolean =>
  address.startsWith("https://") &&
  URL.canParse(address) &&
  app.sites.some((site) => isUnderHost(new URL(address).hostname, site));

/** Whether these return addresses all lead to the app itself. */
export const returnsToNamedApp = (app: NamedApp, addresses: ReadonlyArray<string>): boolean => {
  const isOwn = (address: string) =>
    isOnSiteOf(app, address) || app.addresses.some((start) => address.startsWith(start));
  return (
    addresses.some(isOwn) &&
    addresses.every((address) => isOwn(address) || app.besides?.includes(address) === true)
  );
};
