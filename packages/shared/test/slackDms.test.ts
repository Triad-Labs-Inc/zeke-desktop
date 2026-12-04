import { assert, describe, it } from "@effect/vitest";
import {
  grantsDmReadMarks,
  grantsDmSync,
  slackDmReadScopes,
  slackDmWriteScopes,
} from "../src/slackDms.ts";

describe("Slack DM scopes", () => {
  it("requires all four DM read scopes for grantsDmSync", () => {
    assert.isTrue(grantsDmSync(slackDmReadScopes.join(",")));
    assert.isTrue(grantsDmSync(`channels:read, ${slackDmReadScopes.join(", ")}, chat:write`));
    for (const missing of slackDmReadScopes) {
      const partial = slackDmReadScopes.filter((scope) => scope !== missing).join(",");
      assert.isFalse(grantsDmSync(partial));
    }
    assert.isFalse(grantsDmSync(""));
  });

  it("requires both DM write scopes for grantsDmReadMarks", () => {
    assert.isTrue(grantsDmReadMarks(slackDmWriteScopes.join(",")));
    assert.isTrue(grantsDmReadMarks([...slackDmReadScopes, ...slackDmWriteScopes].join(",")));
    assert.isFalse(grantsDmReadMarks("im:write"));
    assert.isFalse(grantsDmReadMarks("mpim:write"));
    assert.isFalse(grantsDmReadMarks(slackDmReadScopes.join(",")));
  });
});
