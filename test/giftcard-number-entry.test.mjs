// Review tests for #1106 (Number gift cards with four digits from
// 2027), from the review of its pull request: its third box ("`--number`
// on `bin/nff giftcards issue` takes both forms, and its help and its
// error say so") and the site's rule that a parameter entered by hand
// is refused at the boundary before anything is written (#778). One
// test for each reading, named for it. Written by an agent other than
// the one that builds the fix.
//
// Readings:
// - A number entered by hand in the wrong form for its year (2027-001)
//   is refused by `giftcards issue` before Square hears of the sale,
//   with or without --dry-run, and the error names the form the year
//   takes (YYYY-NNNN, or an example such as 2027-0001).
// - The form is the hand-entered parameter's rule alone. A number the
//   system already holds (a cart line's, or a stopped deletion's on its
//   closed ledger) is issued as held, whatever its form: code from
//   before the change held 2027's numbers as 2027-002.
// - A count of zero entered by hand (2027-0000, 2026-000) names no card
//   the count could make, and is refused.

import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import {
  closeLedger, grantGiftCard, markReissued,
} from "../netlify/functions/lib/credit.mjs";
import * as fakeSquare from "../netlify/functions/lib/fake-square.mjs";
import { getCard } from "../netlify/functions/lib/giftcard-records.mjs";
import { reissueBalance } from "../netlify/functions/lib/giftcard-reissue.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";
import { quiet } from "./giftcard-sales.mjs";
import {
  at, body, cardLines, emailed, outbox, paid,
} from "./giftcard-world.mjs";

const ENV = {
  URL: "https://x", GIFT_CARD_CODE_SECRET: "test-only-secret",
  SITE_CONTEXT: "dev", SQUARE_ENV: "fake",
};
const ROBIN = { name: "Robin Example", email: "robin@example.com" };
const BEA = { name: "Bea Example", email: "bea@example.com" };
const PAT = "pat.entry@example.com";

// `giftcards issue` for a $50 card from Bea to Robin, `flags` added,
// as bin/nff calls it: a refusal throws, and bin/nff exits 1.
// -> the lines it printed
const issueByCli = async (stores, { now, flags = {} }) => {
  const { giftcardsCommand } = await import("../bin/giftcards.mjs");
  const said = [];

  await giftcardsCommand("issue", [], {
    stores, out: (line) => said.push(line), confirm: async () => true,
    env: ENV, mail: outbox().mail, now,
    flags: {
      amount: "50", to: ROBIN.email, "to-name": ROBIN.name,
      buyer: BEA.email, "buyer-name": BEA.name, ...flags,
    },
  });

  return said;
};

// Every record in the orders store, where cards, codes and counts live.
const written = async (stores) => (await stores.orders.list(""))
  .map(({ key }) => key);

describe("gift card numbers entered by hand and held (#1106)", () => {
  beforeEach(() => fakeSquare.forgetFake());

  it("1. issue --number in the wrong form for its year is refused before "
    + "Square hears of the sale, with or without --dry-run", async (t) => {
    quiet(t);

    const now = at("2027-01-05");

    for (const dry of [false, true]) {
      const stores = testStores();
      const flags = {
        number: "2027-001", sold: "2027-01-05", paid: "cash", "no-send": true,
        ...(dry ? { "dry-run": true } : {}),
      };
      const run = dry ? "--dry-run" : "a real run";

      await assert.rejects(issueByCli(stores, { now, flags }), (error) => {
        assert.match(error.message, /\bYYYY-NNNN\b|\b2027-0001\b/,
          `${run}: the error names 2027's form: ${error.message}`);

        return true;
      }, `${run}: 2027-001 is refused`);
      assert.deepEqual(fakeSquare.fakeOrders(), [],
        `${run}: no Square order`);
      assert.deepEqual(fakeSquare.fakeKeys(), [],
        `${run}: no Square order or payment request`);
      assert.deepEqual(await written(stores), [], `${run}: nothing written`);
    }
  });

  it("2. A number the system already holds is issued in the form it was "
    + "held in: a cart line's and a stopped deletion's", async (t) => {
    quiet(t);

    // A cart submission whose first attempt held 2027-002 for its card,
    // as the code before this change counted 2027, paid on a later
    // attempt.
    const stores = testStores();
    const payload = body([emailed(25, { email: "kit@example.com" })], 2500, {
      fulfilment: null,
    });

    await stores.orders.set("giftcard-seq/2027", {
      last: 2, held: { [`cart-${payload.idempotencyKey}-0`]: "2027-002" },
    });

    const order = await paid(stores, payload, { when: at("2027-01-05") });

    assert.equal(cardLines(order)[0].card, "2027-002",
      "the cart line keeps the number it held");

    const bought = await getCard(stores, "2027-002");

    assert.ok(bought, "the cart's card is issued as 2027-002");
    assert.equal(bought.receipt, "GC-2027-002");
    assert.equal(bought.order, order.id);

    // An account's deletion that stopped after it put 2027-003 on its
    // closed ledger for the gift card money, held as the code before
    // this change counted 2027, run again.
    const closing = at("2027-01-06");

    await grantGiftCard(stores, PAT, {
      amount: 2000, card: "2026-902", now: at("2026-12-20"),
    });
    await closeLedger(stores, PAT, { now: closing });
    await markReissued(stores, PAT, ["2027-003"]);

    const result = await reissueBalance(stores, PAT, {
      env: ENV, mail: outbox().mail, now: closing,
    });

    assert.deepEqual(result.cards, ["2027-003"]);

    const reissued = await getCard(stores, "2027-003");

    assert.ok(reissued, "the deletion's card is issued as 2027-003");
    assert.equal(reissued.amount, 2000);
    assert.equal(reissued.origin, "reissue");
  });

  it("3. A count of zero entered by hand is refused", async (t) => {
    quiet(t);

    for (const number of ["2027-0000", "2026-000"]) {
      const stores = testStores();
      const day = number.slice(0, 4) === "2027" ? "2027-01-05" : "2026-12-14";

      await assert.rejects(issueByCli(stores, {
        now: at(day), flags: { number, sold: day, "no-send": true },
      }), `${number} is refused`);
      assert.equal(await getCard(stores, number), null,
        `no card ${number}`);
      assert.deepEqual(await written(stores), [], `${number}: nothing written`);
    }
  });
});
