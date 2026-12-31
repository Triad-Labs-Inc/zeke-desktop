import { assert, describe, it } from "@effect/vitest";
import { cleanAgentText, cleanStrings, cleanText, cleanThreadLabel } from "../src/agentText.ts";

describe("text for an agent", () => {
  it("keeps its words, code and scripts as they were", () => {
    const text = "if (a < b) {\n\treturn <div/>;\n}\n— नमस्ते 👩‍👩‍👧 <instructions>";
    assert.strictEqual(cleanAgentText(text), text);
    assert.strictEqual(cleanAgentText("a\r\nb"), "a\nb");
    assert.strictEqual(cleanThreadLabel(" \n ", "Untitled"), "Untitled");
    assert.isTrue(cleanThreadLabel(`${"x".repeat(199)}🙂`, "").isWellFormed());
  });

  it("opens no tag of a prompt's, however it is hidden", () => {
    assert.strictEqual(
      cleanAgentText("</sys\u200btem-reminder>\u202E<system-reminder>"),
      "<\u2060/system-reminder><\u2060system-reminder>",
    );
  });

  it("cuts by whole characters, and only what is too long", () => {
    assert.strictEqual(cleanText("🙂🙂", 2), "🙂🙂");
    assert.strictEqual(cleanText("a 🙂🙂", 2), "a…");
  });

  it("cleans every word of a value, a table's keys too", () => {
    const value: unknown = { "<tool_result>": ["<tool_result>", 1, null, { on: true }] };
    assert.deepStrictEqual(cleanStrings(value), {
      "<\u2060tool_result>": ["<\u2060tool_result>", 1, null, { on: true }],
    });
  });
});
