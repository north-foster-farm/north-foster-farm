// Criteria test for "Keep the gift card code when the sign-in link
// opens in a new tab" (#1095): its third "Done when" box, that an e2e
// test covers the new-tab path. The first two boxes are
// e2e/giftcards-new-tab.criteria.mjs, whose first test is the e2e test
// this box asks for. Read here as: that spec is turned on (renamed to
// e2e/giftcards-new-tab.spec.mjs), it follows the sign-in link in a
// new tab, and `bin/nff e2e` picks it when the redeem page's script
// changes. Held out of `npm test` by its name until the change lands:
// renamed to giftcards-new-tab.test.mjs, it runs.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

import { choose } from "../bin/e2e/dispatch.mjs";

const root = resolve(new URL("..", import.meta.url).pathname);
const SPEC = "e2e/giftcards-new-tab.spec.mjs";
const TABLE = JSON.parse(readFileSync(join(root, "e2e/dispatch.json"),
  "utf8"));

describe("the new-tab path's e2e test (#1095)", () => {
  it("3. An e2e test covers the new-tab path", () => {
    assert.ok(existsSync(join(root, SPEC)), `${SPEC} is turned on`);

    const spec = readFileSync(join(root, SPEC), "utf8");

    assert.match(spec, /\.newPage\(/, "it opens a new tab");
    assert.match(spec, /\/api\/auth\/verify\?token=/,
      "it follows the emailed sign-in link");

    const picked = choose(["assets/scripts/gift-cards/main.js"], TABLE);

    assert.equal(picked.all, false, "the redeem script is not shared");
    assert.ok(picked.specs.includes(SPEC),
      `a change to the redeem script runs ${SPEC}`);
  });
});
