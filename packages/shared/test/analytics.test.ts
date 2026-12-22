import { describe, expect, it } from "vitest";
import {
  type AnalyticsEventMap,
  type AnalyticsEventName,
  type AnalyticsSuperProperties,
  isAnalyticsEventName,
  postHogIngestPathPrefix,
} from "../src/analyticsEvents.ts";
import {
  isForbiddenPropertyKey,
  parseStackFrames,
  sanitizeErrorMessage,
  sanitizeProperties,
  sanitizeStackTrace,
  sanitizeUrlOrPath,
} from "../src/analyticsSanitize.ts";

describe("analyticsEvents", () => {
  it("names the ingest prefix and every event", () => {
    expect(postHogIngestPathPrefix).toBe("/ingest");
    expect(isAnalyticsEventName("message_sent")).toBe(true);
    expect(isAnalyticsEventName("telemetry_preference_changed")).toBe(true);
    expect(isAnalyticsEventName("server_request_failed")).toBe(false);
    expect(isAnalyticsEventName("toString")).toBe(false);
    expect(isAnalyticsEventName("$pageview")).toBe(false);
    const created: AnalyticsEventMap["doc_created"] = { doc_kind: "sheets", in_space: true };
    expect(created.doc_kind).toBe("sheets");
  });
});

/**
 * One of every event with every property set: the type makes this list
 * name each event and each of its keys, so a new one must be added here.
 */
const everyEvent: { readonly [Name in AnalyticsEventName]: Required<AnalyticsEventMap[Name]> } = {
  app_opened: { cold_start: true },
  screen_viewed: { screen: "/workspaces/:id/channels/:id" },
  user_signed_in: { method: "google" },
  user_signed_out: {},
  account_switched: { account_count: 2 },
  workspace_created: {},
  workspace_switched: { workspace_count: 3 },
  channel_created: { visibility: "private", has_description: true },
  message_sent: {
    conversation_kind: "group-dm",
    file_count: 2,
    has_mentions: true,
    in_thread: false,
    sent_offline: false,
  },
  thread_replied: { conversation_kind: "channel" },
  doc_created: { doc_kind: "slides", in_space: true, seeded: false },
  doc_opened: { doc_kind: "sheets", in_space: false },
  space_created: { member_count: 4 },
  invite_created: { role: "guest", guest_access_ends: true, for_slack_person: false },
  invite_accepted: { already_member: false },
  slack_connected: { bot_approved: true },
  slack_disconnected: { scope: "account" },
  studio_run_started: { harness: "claude-code" },
  studio_run_completed: { harness: "codex", duration_ms: 1200 },
  studio_run_failed: { harness: "pi", duration_ms: 5, failure_kind: "harness-exited" },
  telemetry_preference_changed: { enabled: true },
};

const everySuperProperty: Required<AnalyticsSuperProperties> = {
  platform: "desktop-mac",
  app_version: "1.2.3",
  environment: "production",
  workspace_role: "admin",
  os_version: "15.1",
  locale: "en-GB",
};

describe("the analytics contract and its scrubbing", () => {
  it("keeps every event's every property, so none is dropped by mistake", () => {
    for (const [name, properties] of Object.entries(everyEvent)) {
      expect(isAnalyticsEventName(name)).toBe(true);
      expect({ name, properties: sanitizeProperties(properties) }).toEqual({ name, properties });
    }
  });

  it("keeps every super property", () => {
    expect(sanitizeProperties(everySuperProperty)).toEqual(everySuperProperty);
  });
});

describe("sanitizeErrorMessage", () => {
  it("redacts invite codes, shared-link and Slack icon tokens, however short", () => {
    const token = "Ab3dE6gH9jK2mN5pQ8sT1v";
    expect(token).toHaveLength(22);
    expect(sanitizeErrorMessage(`GET https://work.zeke.so/p/${token} failed`)).toBe(
      "GET https://work.zeke.so/p/:token failed",
    );
    expect(sanitizeErrorMessage(`Could not open https://work.zeke.so/invite/${token}?x=1`)).toBe(
      "Could not open https://work.zeke.so/invite/:code",
    );
    expect(
      sanitizeErrorMessage(`fetch https://work.zeke.so/slack-icons/${token}/icon.png: 404`),
    ).toBe("fetch https://work.zeke.so/slack-icons/:token/icon.png: 404");
    expect(sanitizeErrorMessage(`No route for /invite/${token} or "/p/${token}"`)).toBe(
      'No route for /invite/:code or "/p/:token"',
    );
    expect(sanitizeUrlOrPath(`/slack-icons/${token}`)).toBe("/slack-icons/:token");
  });

  it("keeps ordinary paths in URLs", () => {
    expect(sanitizeErrorMessage("GET https://work.zeke.so/health returned 503")).toBe(
      "GET https://work.zeke.so/health returned 503",
    );
    expect(sanitizeErrorMessage("POST https://api.example.com/v1/things/p failed")).toBe(
      "POST https://api.example.com/v1/things/p failed",
    );
    expect(sanitizeErrorMessage("Cannot find module /app/src/p/index.ts")).toBe(
      "Cannot find module /app/src/p/index.ts",
    );
  });

  it("redacts emails", () => {
    expect(sanitizeErrorMessage("No account for jane.doe+x@example.co.uk, try again")).toBe(
      "No account for [email], try again",
    );
  });

  it("drops URL credentials, queries and hashes but keeps host and path", () => {
    expect(
      sanitizeErrorMessage(
        "fetch https://user:hunter2@api.example.com/v1/things?token=abc&x=1#frag failed",
      ),
    ).toBe("fetch https://api.example.com/v1/things failed");
    expect(sanitizeErrorMessage("GET http://localhost:1337/health?x=1")).toBe(
      "GET http://localhost:1337/health",
    );
  });

  it("redacts auth headers and key assignments", () => {
    expect(sanitizeErrorMessage("Authorization: Bearer abcdefghijklmnop.qrs")).not.toContain(
      "abcdefghijklmnop",
    );
    expect(sanitizeErrorMessage("header Bearer eyJhbGciOiJIUzI1NiJ9.e30.sig")).toBe(
      "header Bearer [redacted]",
    );
    expect(sanitizeErrorMessage('{"api_key": "hello-world", "ok": 1}')).toBe(
      '{"api_key": "[redacted]", "ok": 1}',
    );
    expect(sanitizeErrorMessage("password=swordfish&user=1")).toBe("password=[redacted]&user=1");
  });

  it("redacts PostHog, Slack, OpenAI and Anthropic keys", () => {
    for (const key of [
      "phc_abcDEF123",
      "phs_abcDEF123",
      "phx_abcDEF123",
      "xoxb-123-456-abcdef",
      "xoxp-123-456-abcdef",
      "xoxa-2-abcdef",
      "xapp-1-A0-123-abc",
      "sk-proj-abcdefghijklmnopqrstuvwx",
      "sk-ant-api03-abcdefghijklmnopqrstuv",
    ]) {
      const result = sanitizeErrorMessage(`key ${key} refused`);
      expect(result).toBe("key [redacted] refused");
    }
    expect(sanitizeErrorMessage("scikit sk-learn is fine")).toBe("scikit sk-learn is fine");
  });

  it("redacts long hex and base64-like tokens, not long words", () => {
    expect(sanitizeErrorMessage(`hash ${"a1".repeat(20)} bad`)).toBe("hash [redacted] bad");
    expect(sanitizeErrorMessage("t=Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFiY2RlZg== end")).toBe(
      "t=[redacted] end",
    );
    const word = "ThisIsAVeryLongIdentifierWithoutAnyDigitsAtAll";
    expect(sanitizeErrorMessage(word)).toBe(word);
  });

  it("replaces ids so failures group together", () => {
    expect(sanitizeErrorMessage("Workspace 3f2504e0-4f89-11d3-9a0c-0305e82c3301 not found")).toBe(
      "Workspace [id] not found",
    );
  });

  it("redacts home directory user names on every OS", () => {
    expect(sanitizeErrorMessage("ENOENT: open '/Users/jane/Library/x.db'")).toBe(
      "ENOENT: open '/Users/[user]/Library/x.db'",
    );
    expect(sanitizeErrorMessage("at /home/bob/app/main.js")).toBe("at /home/[user]/app/main.js");
    expect(sanitizeErrorMessage("C:\\Users\\Alice\\AppData\\Zeke")).toBe(
      "C:\\Users\\[user]\\AppData\\Zeke",
    );
    expect(sanitizeErrorMessage("file:///Users/jane/app.asar/index.html?x=1")).toBe(
      "file:///Users/[user]/app.asar/index.html",
    );
  });

  it("is idempotent and bounded", () => {
    const once = sanitizeErrorMessage("jane@example.com at /Users/jane/x phc_abc");
    expect(sanitizeErrorMessage(once)).toBe(once);
    expect(sanitizeErrorMessage("x".repeat(10_000)).length).toBeLessThanOrEqual(2_001);
  });
});

describe("sanitizeStackTrace", () => {
  it("keeps file names and positions, scrubs homes, queries and the message", () => {
    const stack = [
      "Error: could not reach jane@example.com",
      "    at sendInvite (/Users/jane/zeke/apps/server/src/Invites.ts:120:15)",
      "    at async run (file:///Users/jane/zeke/out/main/index-abc123.js?v=2:44:9)",
      "    at https://work.zeke.so/assets/chunk-9f8e.js?token=secret:10:3",
      "onClick@app:///index.android.bundle:1:2345",
    ].join("\n");
    expect(sanitizeStackTrace(stack)).toBe(
      [
        "Error: could not reach [email]",
        "    at sendInvite (/Users/[user]/zeke/apps/server/src/Invites.ts:120:15)",
        "    at async run (file:///Users/[user]/zeke/out/main/index-abc123.js:44:9)",
        "    at https://work.zeke.so/assets/chunk-9f8e.js:10:3",
        "onClick@app:///index.android.bundle:1:2345",
      ].join("\n"),
    );
  });

  it("handles Windows paths and credentials in frame URLs", () => {
    expect(sanitizeStackTrace("    at f (C:\\Users\\Bob\\zeke\\main.js:1:2)")).toBe(
      "    at f (C:\\Users\\[user]\\zeke\\main.js:1:2)",
    );
    expect(sanitizeStackTrace("    at f (https://u:p@host.test/a.js:1:2)")).toBe(
      "    at f (https://host.test/a.js:1:2)",
    );
  });
});

describe("sanitizeUrlOrPath", () => {
  it("replaces route ids with placeholders", () => {
    expect(
      sanitizeUrlOrPath(
        "/workspaces/3f2504e0-4f89-11d3-9a0c-0305e82c3301/channels/general-id/thread/abc",
      ),
    ).toBe("/workspaces/:id/channels/:id/thread/:id");
    expect(sanitizeUrlOrPath("/channel/x/doc/y/docs/z/space/a/spaces/b")).toBe(
      "/channel/:id/doc/:id/docs/:id/space/:id/spaces/:id",
    );
    expect(sanitizeUrlOrPath("/invite/AbCdEf12")).toBe("/invite/:code");
    expect(sanitizeUrlOrPath("/p/some-public-token")).toBe("/p/:token");
    expect(sanitizeUrlOrPath("/api/invites/accept")).toBe("/api/invites/accept");
    expect(sanitizeUrlOrPath("/api/workspaces")).toBe("/api/workspaces");
  });

  it("replaces stray ids, numbers and emails", () => {
    expect(sanitizeUrlOrPath("/files/12345/download")).toBe("/files/:id/download");
    expect(sanitizeUrlOrPath("/x/3f2504e0-4f89-11d3-9a0c-0305e82c3301")).toBe("/x/:id");
    expect(sanitizeUrlOrPath("/users/jane@example.com")).toBe("/users/:redacted");
  });

  it("drops queries, hashes, credentials and local file locations", () => {
    expect(
      sanitizeUrlOrPath("https://u:p@Work.Zeke.so/workspaces/w1/docs/d1?share=abc#heading"),
    ).toBe("https://work.zeke.so/workspaces/:id/docs/:id");
    expect(
      sanitizeUrlOrPath(
        "file:///Users/jane/Applications/Zeke.app/Contents/Resources/app.asar/out/renderer/index.html#/workspaces/w",
      ),
    ).toBe("/index.html");
    expect(sanitizeUrlOrPath("  /settings?tab=account  ")).toBe("/settings");
    expect(sanitizeUrlOrPath("")).toBe("");
  });
});

describe("sanitizeProperties", () => {
  it("drops keys that can hold free text or secrets", () => {
    const forbidden = [
      "email",
      "Email",
      "user_email",
      "name",
      "displayName",
      "display_name",
      "password",
      "token",
      "secret",
      "Authorization",
      "cookie",
      "body",
      "text",
      "content",
      "message",
      "prompt",
      "diff",
      "html",
      "subject",
      "title",
      "doc_title",
      "filename",
      "fileName",
      "filepath",
      "path",
      "url",
      "workspace_name",
    ];
    expect(forbidden.filter((key) => !isForbiddenPropertyKey(key))).toEqual([]);
    const allowed = ["doc_kind", "file_count", "harness", "visibility", "$current_url"];
    expect(allowed.filter((key) => isForbiddenPropertyKey(key))).toEqual([]);
  });

  it("scrubs strings, keeps safe scalars and URL properties as templates", () => {
    expect(
      sanitizeProperties({
        email: "jane@example.com",
        doc_kind: "doc",
        file_count: 3,
        ratio: Number.NaN,
        in_space: false,
        nothing: null,
        missing: undefined,
        fn: () => 1,
        note_kind: "contact jane@example.com",
        $current_url: "https://work.zeke.so/workspaces/w1/channels/c1?x=1",
        when: new Date("2026-01-02T03:04:05.000Z"),
      }),
    ).toEqual({
      doc_kind: "doc",
      file_count: 3,
      ratio: null,
      in_space: false,
      nothing: null,
      note_kind: "contact [email]",
      $current_url: "https://work.zeke.so/workspaces/:id/channels/:id",
      when: "2026-01-02T03:04:05.000Z",
    });
  });

  it("keeps ids in values, which are pseudonymous", () => {
    expect(sanitizeProperties({ space_id: "3f2504e0-4f89-11d3-9a0c-0305e82c3301" })).toEqual({
      space_id: "3f2504e0-4f89-11d3-9a0c-0305e82c3301",
    });
  });

  it("recurses with a depth bound and drops forbidden nested keys", () => {
    expect(
      sanitizeProperties({
        nested: { kind: "a", title: "Secret plans", deeper: { tags: ["x", { name: "n" }] } },
        a: { b: { c: { d: { e: { f: "too deep" } } } } },
      }),
    ).toEqual({
      nested: { kind: "a", deeper: { tags: ["x", {}] } },
      a: { b: { c: { d: {} } } },
    });
  });

  it("never copies __proto__", () => {
    const input = Object.fromEntries<unknown>([
      ["__proto__", { polluted: true }],
      ["ok", 1],
    ]);
    expect(Object.keys(input)).toContain("__proto__");
    const out = sanitizeProperties(input);
    expect(out).toEqual({ ok: 1 });
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  });
});

describe("parseStackFrames", () => {
  it("parses V8 frames oldest first with scrubbed file names", () => {
    const frames = parseStackFrames(
      [
        "TypeError: x is undefined",
        "    at inner (/Users/jane/zeke/src/a.ts:10:5)",
        "    at async Object.outer (/app/node_modules/lib/index.js:20:7)",
        "    at /app/src/main.ts:30:1",
        "    at node:internal/process/task_queues:95:5",
      ].join("\n"),
    );
    expect(frames).toEqual([
      {
        platform: "node:javascript",
        filename: "node:internal/process/task_queues",
        function: "?",
        lineno: 95,
        colno: 5,
        in_app: false,
      },
      {
        platform: "node:javascript",
        filename: "/app/src/main.ts",
        function: "?",
        lineno: 30,
        colno: 1,
        in_app: true,
      },
      {
        platform: "node:javascript",
        filename: "/app/node_modules/lib/index.js",
        function: "Object.outer",
        lineno: 20,
        colno: 7,
        in_app: false,
      },
      {
        platform: "node:javascript",
        filename: "/Users/[user]/zeke/src/a.ts",
        function: "inner",
        lineno: 10,
        colno: 5,
        in_app: true,
      },
    ]);
  });

  it("parses Firefox, Safari and Hermes frames", () => {
    expect(
      parseStackFrames(
        "render@https://work.zeke.so/assets/app.js?v=1:3:9\n@app:///index.bundle:1:2",
        "web:javascript",
      ),
    ).toEqual([
      {
        platform: "web:javascript",
        filename: "app:///index.bundle",
        function: "?",
        lineno: 1,
        colno: 2,
        in_app: true,
      },
      {
        platform: "web:javascript",
        filename: "https://work.zeke.so/assets/app.js",
        function: "render",
        lineno: 3,
        colno: 9,
        in_app: true,
      },
    ]);
  });

  it("answers no frames for no stack", () => {
    expect(parseStackFrames(undefined)).toEqual([]);
    expect(parseStackFrames("")).toEqual([]);
    expect(parseStackFrames("just a message")).toEqual([]);
  });
});
