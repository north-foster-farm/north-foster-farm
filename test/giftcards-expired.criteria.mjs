// Criteria test for "Gift cards: drop an expired kept code on every
// page, not only the redeem page" (#1167): its third "Done when" box,
// "docs/gift-cards.md says the same thing in both places". The first
// two boxes need a browser: e2e/giftcards-expired.criteria.mjs.
//
// Held out by its name until the change is built. Run it now with
//   node --import ./test/setup.mjs --test test/giftcards-expired.criteria.mjs
// and turn it on by renaming it to giftcards-expired.test.mjs.
//
// The two places are the list of what drops the code and the sentence
// on a session that ended with no order draft. Read here as: each
// statement about the code's time running out says that a page load
// drops it, in words such as "the next page", "any page" or "every
// page", and there are still two of them. A dated note of what the doc
// used to say is not a statement.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const DOC = readFileSync(new URL("../docs/gift-cards.md", import.meta.url),
  "utf8");

const RUNS_OUT = /\btime (?:runs|has run|is) (?:out|up)\b|\bexpire[sd]?\b/i;
const ANY_PAGE = /\b(?:any|every|each|a|next|all) (?:\w+ ){0,2}pages?\b/i;

// The passage on the kept code: from the storage key's name to the
// endpoint that adds the card.
const passage = () => {
  const start = DOC.indexOf("`nff-gift-code`");
  const end = DOC.indexOf("`POST /api/gift-cards/redeem`", start);

  assert.ok(start > 0 && end > start, "the doc's passage on the kept code");

  return DOC.slice(start, end);
};

// Its sentences and list items, one line each, dated notes left out.
const statements = () => passage()
  .replace(/\(\d{4}-\d{2}-\d{2}:[^)]*\)/g, "")
  .split(/\n\n|\n(?=- )|(?<=[.;:])\s+/)
  .map((part) => part.replace(/\s+/g, " ").trim());

describe("the docs on an expired gift card code (#1167)", () => {
  it("3. docs/gift-cards.md says the same thing in both places", () => {
    const ends = statements().filter((part) => RUNS_OUT.test(part));

    assert.ok(ends.length >= 2, `both places say what happens: ${
      JSON.stringify(ends)}`);
    assert.deepEqual(ends.filter((part) => !ANY_PAGE.test(part)), [],
      "statements that don't say the next page to load drops the code");
  });
});
