// The implementer's own tests for one named balance, "credit"
// (2026-12-15), for helpers test/one-credit.test.mjs does not reach.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  deletionCredit,
} from "../assets/scripts/order/lib/balance-words.mjs";
import { balancesUsed } from "../assets/scripts/order/lib/balances.mjs";
import { paidWithLine } from "../assets/scripts/order/lib/paid-with.mjs";
import { sampleOrder } from "../bin/fixtures/request.mjs";
import {
  creditPaid, creditRefunded,
} from "../netlify/functions/lib/records.mjs";
import { buildOrder } from "../netlify/functions/lib/square.mjs";

const VISA = { via: "square", method: "card", brand: "VISA", last4: "4242" };

describe("one credit: the implementer's own", () => {
  it("words the deletion dialog by the parts above zero", () => {
    assert.equal(deletionCredit(5_000, 4_500), "We'll email you a gift " +
      "card for $50 of your credit. The other $45 will be deleted with " +
      "your account.");
    assert.equal(deletionCredit(5_000, 0),
      "We'll email you a gift card for $50 of your credit.");
    assert.equal(deletionCredit(0, 4_500),
      "$45 of your credit will be deleted with your account.");
    assert.equal(deletionCredit(0, 0), "");
  });

  it("names credit once, and keeps two card payments", () => {
    assert.equal(paidWithLine([
      { via: "credit" }, { via: "giftcard" }, VISA, VISA,
    ]), "Credit, then Visa ending 4242, then Visa ending 4242");
  });

  it("adds creditFee only when store credit pays a fee", () => {
    const used = (credit) => balancesUsed({
      products: 5_000, fees: 500, credit, giftCard: 0,
      use: { credit: true },
    });

    assert.equal("creditFee" in used(5_000), false);
    assert.equal(used(5_200).creditFee, 200);
  });

  it("notes each kind that paid fees on the Square order", () => {
    const built = buildOrder(sampleOrder({
      kind: "delivery", email: "pat@example.com",
      totals: { subtotal: 6_000, discountAmount: 500, deliveryFee: 800,
        areaFee: 300, credit: 5_600, creditFee: 100, giftCard: 300,
        giftCardFee: 300, total: 400 },
    }), "CUST", { locationId: "LOC", catalog: false });
    const note = built.fulfillments[0].delivery_details.note;

    assert.match(note, /store credit paid \$1 of the fees/);
    assert.match(note, /gift card paid \$3 of the fees/);
  });

  it("sums the credit paid and given back, both kinds", () => {
    const order = {
      totals: { total: 2_500 },
      payments: [{ via: "credit", amount: 1_000 },
        { via: "giftcard", amount: 2_500 }, { ...VISA, amount: 2_500 }],
      refunds: [{ via: "credit", amount: 1_000 },
        { via: "giftcard", amount: 500, status: "FAILED" },
        { amount: 2_500 }],
    };

    assert.equal(creditPaid(order), 3_500);
    assert.equal(creditRefunded(order), 1_000);
  });
});
