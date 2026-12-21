// The implementer's own test for #1105 (Greet a gift card's recipient
// without splitting the name), beside its criteria tests in
// test/greeting.test.mjs: the greeting's words, which those tests
// leave open for a record with no name to greet by. The emails that
// open with "Hi" write the line through `greeting`.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { greeting } from "../netlify/functions/lib/greeting.mjs";

describe("the greeting's words (#1105)", () => {
  it("names who it greets, and says \"Hi,\" when there is no name", () => {
    assert.equal(greeting("Mary Ann Example"), "Hi Mary Ann Example,");
    assert.equal(greeting({ firstName: "Mary Ann", lastName: "Example" }),
      "Hi Mary Ann,");
    assert.equal(greeting({ firstName: "", lastName: "Example" }), "Hi,");
    assert.equal(greeting(null), "Hi,");
  });
});
