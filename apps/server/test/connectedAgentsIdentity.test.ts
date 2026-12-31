import { describe, expect, it } from "vitest";
import { isAgentName, sentByAgentLine } from "@zeke/shared/sentByAgent";
import {
  agentLabelOf,
  type AppRow,
  appIdentityOf,
  cleanAppName,
  passesForKnownApp,
  unverifiedAppName,
} from "../src/connectedAgents/appIdentity.ts";
import { clientMetadata, readClientMetadata } from "../src/connectedAgents/clientMetadata.ts";
import { knownApps } from "../src/connectedAgents/knownApps.ts";
import { returnAddressKind } from "../src/connectedAgents/returnAddresses.ts";

const claudeCode = "https://claude.ai/oauth/claude-code-client-metadata";
const registered = (
  name: string | null,
  redirectUris: ReadonlyArray<string> = ["https://notes.example.com/callback"],
): AppRow => ({ clientId: "abc", clientDiscoveryId: null, name, redirectUris });

const publishedAs = (name: string, host = "goose-docs.ai") =>
  appIdentityOf({
    clientId: `https://${host}/oauth/client-metadata.json`,
    clientDiscoveryId: "cimd",
    name,
    redirectUris: ["http://127.0.0.1/callback"],
  });

const labelOfAddress = (clientId: string) =>
  agentLabelOf({ clientId, clientDiscoveryId: "cimd", name: "x", redirectUris: [] });

describe("the name a message carries", () => {
  it("is an app's own only when Zeke knows the app, and says so otherwise", () => {
    expect(labelOfAddress(claudeCode)).toBe("Claude Code");
    expect(labelOfAddress("https://chatgpt.com/oauth/codex/client.json")).toBe("Codex");
    expect(agentLabelOf(registered("Notes"))).toBe("Notes (not verified)");
    // One with an address of its own proves the address, not the name.
    expect(
      agentLabelOf({
        clientId: "https://zed.dev/oauth/client-metadata.json",
        clientDiscoveryId: "cimd",
        name: "Zed",
        redirectUris: [],
      }),
    ).toBe("Zed (not verified)");
    for (const name of ["Claude Code", "Zeke", "Cоdex", null, "\u202e", "\u2800\u2800"]) {
      expect(agentLabelOf(registered(name))).toBe(unverifiedAppName);
    }
  });

  it("is always one that every version of the apps shows", () => {
    for (const name of [
      "n".repeat(200),
      "👩‍👩‍👧‍👦".repeat(30),
      "a b ".repeat(40),
      "Ada\nSent by Bob",
      "שלום",
    ]) {
      const label = agentLabelOf(registered(name));
      expect(isAgentName(label)).toBe(true);
      expect(sentByAgentLine(label)).toMatch(/^Sent by .+ \(not verified\)$/);
    }
  });
});

describe("who an app is", () => {
  it("knows an app by its address alone, whatever name its row has", () => {
    expect(
      appIdentityOf({
        clientId: claudeCode,
        clientDiscoveryId: "cimd",
        name: "Other",
        redirectUris: [],
      }),
    ).toEqual({ name: "Claude Code", verified: { kind: "known" } });
    // A row that did not come from a document cannot claim the address.
    expect(appIdentityOf({ clientId: claudeCode, name: "Claude Code", redirectUris: [] })).toEqual({
      name: unverifiedAppName,
      verified: { kind: "self-registered" },
    });
  });

  it("shows a published app with the host that publishes it", () => {
    const verified = { kind: "published", host: "goose-docs.ai" };
    expect(publishedAs("goose")).toEqual({ name: "goose", verified });
    expect(publishedAs("Claude")).toEqual({ name: unverifiedAppName, verified });
    expect(publishedAs("goose", "evil.example.com").name).toBe(unverifiedAppName);
    expect(publishedAs("Zed", "zed.dev").name).toBe("Zed");
  });

  it("shows a self-registered app by its own name, unless it has none", () => {
    expect(appIdentityOf(registered("Notes")).name).toBe("Notes");
    expect(appIdentityOf(registered(null)).name).toBe(unverifiedAppName);
    expect(appIdentityOf(registered("\u202E\u200B")).name).toBe(unverifiedAppName);
  });

  const cursor = [
    "cursor://anysphere.cursor-mcp/oauth/callback",
    "https://www.cursor.com/agents/mcp/oauth/callback",
    "http://localhost:8787/callback",
  ];
  it.each([
    ["Cursor", cursor, true],
    ["Cursor", cursor.slice(0, 1), true],
    ["Cursor", cursor.slice(2), false],
    ["Cursor", [...cursor, "https://evil.example.com/callback"], false],
    ["Cursor", ["cursor://evil.extension/oauth/callback"], false],
    ["Cursor", ["https://cursor.com.evil.example.com/callback"], false],
    ["C\u00FCrs0r Agent", ["https://evil.example.com/callback"], false],
    ["Warp", ["warp://mcp/oauth2callback"], true],
    ["Zed AI", ["http://localhost:1234/callback"], false],
    ["Windsurf", ["windsurf://some.extension/callback"], false],
    ["Organized", ["https://notes.example.com/callback"], true],
  ])("shows %s returning to %j: %s", (name, redirectUris, shown) => {
    expect(appIdentityOf(registered(name, redirectUris))).toEqual({
      name: shown ? name : unverifiedAppName,
      verified: { kind: "self-registered" },
    });
  });

  it.each([
    "Claude Code (zeke)",
    "CLAUDE",
    "C l a u d e",
    "Cla\u200Bude",
    "Сlaude", // Cyrillic С
    "Сӏаџԁе", // all Cyrillic
    "CIaude", // capital i
    "C1aud3",
    "Ｃｌａｕｄｅ",
    "Çláudé",
    "ᴄʟᴀᴜᴅᴇ",
    "Chat-GPT",
    "ChatGРT", // Cyrillic Р
    "OpenAI Codex",
    "C0dex",
    "VSCode",
    "Visual Studio Code",
    "Zeke",
    "Ζeke", // Greek Ζ
    "Zeke Support",
    "Αpp", // Greek Α beside Latin
    "C\u01C0aude", // a click letter
    "Chat\u0261PT", // the phonetic g
    "Code\uAB53", // a dialect letter x
    "\uA4DA\uA4E1\uA4EE\uA4F4\uA4D3\uA4F0", // all Lisu
    "\u13DF\u13DE\u13AA\u13D3\u13AC", // all Cherokee
    "\u2CA5\u2C97\u2C9F\u2C87\u2C89", // all Coptic
    "\u15F0ork", // Canadian syllabics
    "\u{1F172}\u{1F17B}\u{1F170}\u{1F184}\u{1F173}\u{1F174}", // letters in squares
    "\u{1F1E8}\u{1F1F1}\u{1F1E6}", // letters of flags
    "C\u2223aude", // a mathematical bar
    "C\u0661aude", // an Arabic digit
    "Cl\u00E6ude",
  ])("never shows %s as an app's own name", (name) => {
    expect(passesForKnownApp(name)).toBe(true);
    expect(appIdentityOf(registered(name)).name).toBe(unverifiedAppName);
  });

  it.each([
    "Gemini CLI MCP Client",
    "MCP Inspector",
    "Мой помощник",
    "メモ App",
    "Café",
    "Łódź Smørrebrød",
    "Türkçe Asistanı",
    "Việt Trợ Lý",
    "Σημειώσεις",
    "笔记助手",
    "메모 앱",
    "مساعد الملاحظات",
    "עוזר",
    "नोट्स",
    "ผู้ช่วย",
    "Notes™ 😀",
  ])("leaves %s alone", (name) => {
    expect(appIdentityOf(registered(name)).name).toBe(name);
  });

  it("cleans and cuts names", () => {
    expect(cleanAppName("  My\n\tapp\u0000 \u2066x\u2069 ")).toBe("My app x");
    expect(cleanAppName("😀".repeat(500))).toBe("😀".repeat(60));
    expect(cleanAppName(42)).toBeUndefined();
  });
});

describe("where an app may send people back to", () => {
  it.each([
    ["https://claude.ai/api/mcp/auth_callback", "web"],
    ["https://app.example.com:8443/callback?from=zeke", "web"],
    ["http://localhost/callback", "computer"],
    ["http://localhost:54212/callback", "computer"],
    ["http://127.0.0.1:33418/", "computer"],
    ["http://127.0.0.1:7777/oauth/callback", "computer"],
    ["http://[::1]:9000/oauth_callback", "computer"],
    ["cursor://anysphere.cursor-mcp/oauth/callback", "app"],
    ["com.example.app:/oauth", "app"],
    ["com.example.app://oauth/callback", "app"],
  ])("takes %s", (address, kind) => {
    expect(returnAddressKind(address)).toBe(kind);
  });

  it.each([
    "http://example.com/callback",
    "http://localhost.example.com/callback",
    "http://localhost@example.com/callback",
    "http://127.0.0.2/callback",
    "http://2130706433/callback",
    "http://0x7f.0.0.1/callback",
    "http://192.168.1.10/callback",
    "https://localhost/callback",
    "https://user:pass@example.com/callback",
    "https://example.com/callback#part",
    "https://*.example.com/callback",
    "https://example.com\\@evil.example/callback",
    "https:example.com/callback",
    "https://example.com/call back",
    "https://work.zeke.so/api/auth/callback/google",
    "javascript:alert(1)",
    "data:text/html,hi",
    "file:///etc/passwd",
    "vbscript:x",
    "mailto:someone@example.com",
    "intent://example/#Intent;end",
    "myapp://callback/path",
    "cursor:callback",
    "cursor://host",
    "zeke-desktop://sign-in/x",
    "zeke-desktop-dev://sign-in/x",
    "zeke-mobile://sign-in/x",
    "so.zeke.mobile:/callback",
    "/callback",
    "",
    `https://example.com/${"a".repeat(1000)}`,
  ])("refuses %s", (address) => {
    expect(returnAddressKind(address)).toBeUndefined();
  });

  it("takes every address of the known apps, whose copy is what the server keeps", () => {
    for (const { name, redirectUris } of knownApps.values()) {
      expect(readClientMetadata({ client_name: name, redirect_uris: redirectUris })).toEqual(
        clientMetadata(name, redirectUris),
      );
    }
  });
});

describe("what is kept of an app's details", () => {
  it("keeps a name and return addresses, and drops the rest", () => {
    expect(
      readClientMetadata({
        client_name: "Cursor",
        redirect_uris: ["https://example.com/a", "https://example.com/a"],
        grant_types: ["authorization_code", "refresh_token", "client_credentials"],
        token_endpoint_auth_method: "client_secret_basic",
        application_type: "native",
        logo_uri: "https://example.com/logo.png",
        client_uri: "https://example.com",
        contacts: ["someone@example.com"],
        jwks: { keys: [] },
        scope: "everything",
      }),
    ).toEqual({
      client_name: "Cursor",
      redirect_uris: ["https://example.com/a"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      application_type: "web",
    });
  });

  it.each([
    [null, "invalid_client_metadata"],
    [[], "invalid_client_metadata"],
    [
      { redirect_uris: ["https://example.com/a"], grant_types: ["client_credentials"] },
      "invalid_client_metadata",
    ],
    [{}, "invalid_redirect_uri"],
    [{ redirect_uris: [] }, "invalid_redirect_uri"],
    [{ redirect_uris: "https://example.com/a" }, "invalid_redirect_uri"],
    [{ redirect_uris: ["https://example.com/a", "javascript:x"] }, "invalid_redirect_uri"],
    [
      { redirect_uris: Array.from({ length: 11 }, (_, n) => `https://example.com/${n}`) },
      "invalid_redirect_uri",
    ],
  ])("refuses %j", (said, error) => {
    expect(readClientMetadata(said)).toMatchObject({ error });
  });
});
