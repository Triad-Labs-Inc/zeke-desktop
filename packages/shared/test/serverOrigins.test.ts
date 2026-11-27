import { assert, describe, it } from "@effect/vitest";
import { serverOriginProblem } from "../src/index.ts";

describe("serverOriginProblem", () => {
  it("accepts an https origin, and http only on this machine", () => {
    for (const origin of ["https://zeke.example", "http://localhost:1337", "http://127.0.0.1:1"]) {
      assert.isUndefined(serverOriginProblem("SETTING", origin), origin);
    }
  });

  it("names the setting in what it says is wrong", () => {
    for (const value of [
      "",
      "http://zeke.example",
      "https://zeke.example/",
      "https://a@b.example",
    ]) {
      assert.include(serverOriginProblem("SETTING", value) ?? "", "SETTING must be an origin");
    }
  });
});
