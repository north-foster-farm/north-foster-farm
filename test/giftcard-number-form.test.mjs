// The implementer's own tests for #1106 (Number gift cards with four
// digits from 2027), beside its criteria tests in
// test/giftcard-numbers.test.mjs. The criteria leave open what
// becomes of a number entered by hand in the other year's form. It is
// refused, so no card is ever filed under two numbers (2027-001 and
// 2027-0001). The choice is the implementer's and James's to overturn.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { issueCard } from "../netlify/functions/lib/giftcard-records.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";

const FORM = /YYYY-NNN through 2026 and YYYY-NNNN from 2027/;

const enter = (stores, number) => issueCard(stores, {
  amount: 5000, origin: "farm", number,
  recipient: { name: "Robin Example", email: "robin@example.com" },
  now: new Date("2027-01-05T15:00:00Z"),
});

describe("a gift card number entered by hand (#1106)", () => {
  for (const number of ["2027-001", "2026-0007", "2028-012", "2027-00001"]) {
    it(`refuses ${number}, the wrong form for its year`, async () => {
      const stores = testStores();

      await assert.rejects(enter(stores, number), FORM);
      assert.deepEqual(await stores.orders.list("giftcard/"), []);
    });
  }

  it("takes a count that has outgrown its year's width", async () => {
    const stores = testStores();

    assert.equal((await enter(stores, "2026-1000")).card.number, "2026-1000");
    assert.equal((await enter(stores, "2027-10000")).card.number,
      "2027-10000");
  });
});
