// The implementer's own tests for #1106 (Number gift cards with four
// digits from 2027), beside its criteria tests in
// test/giftcard-numbers.test.mjs. The criteria leave open what
// becomes of a number entered by hand in the other year's form. It is
// refused, so no card is ever filed under two numbers (2027-001 and
// 2027-0001). The choice is the implementer's and James's to overturn.
// Entered by hand means `giftcards issue --number`: a number the
// system holds already is issued as held (the review tests,
// test/giftcard-number-entry.test.mjs, 2).

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { giftcardsCommand } from "../bin/giftcards.mjs";
import { getCard } from "../netlify/functions/lib/giftcard-records.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";

const FORM = /YYYY-NNN through 2026 and YYYY-NNNN from 2027/;

const enter = (stores, number) => giftcardsCommand("issue", [], {
  stores, out: () => {}, confirm: async () => true,
  env: { URL: "https://x", GIFT_CARD_CODE_SECRET: "test-only-secret" },
  mail: async () => ({ id: "m1", driver: "test" }),
  now: new Date("2027-01-05T15:00:00Z"),
  flags: {
    amount: "50", to: "robin@example.com", "to-name": "Robin Example",
    number, "no-send": true,
  },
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

    await enter(stores, "2026-1000");
    await enter(stores, "2027-10000");
    assert.equal((await getCard(stores, "2026-1000")).number, "2026-1000");
    assert.equal((await getCard(stores, "2027-10000")).number,
      "2027-10000");
  });
});
