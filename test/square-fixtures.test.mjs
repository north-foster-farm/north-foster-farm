// Square's own answers, recorded from the sandbox (test/fixtures/
// square/, each with its source and date), replayed against what the
// site sends and expects: every faked response comes from a real one
// (James, 2026-10-26).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import catalog from "../data/catalog.json" with { type: "json" };
import terms from "../data/delivery.json" with { type: "json" };
import { indexCatalog } from "../assets/scripts/order/lib/catalog.mjs";
import { computeTotals } from "../assets/scripts/order/lib/totals.mjs";
import {
  buildOrder, settings,
} from "../netlify/functions/lib/square.mjs";
import { differences } from "./recorded.mjs";

const fixture = (name) => JSON.parse(readFileSync(
  new URL(`./fixtures/square/${name}.json`, import.meta.url), "utf8",
));
const index = indexCatalog(catalog);
const { money } = terms;
const cfg = settings({
  SQUARE_ACCESS_TOKEN: "tok", SQUARE_LOCATION_ID: "<LOCATION_ID>",
  SQUARE_ENV: "sandbox",
});
const CHICKEN = "NFF-CHK-WHL-35-39";

describe("store credit larger than the products, on a delivery", () => {
  const { request, response } = fixture("order-create-store-credit");
  const sq = response.order;
  // The same order on our side: two whole chickens at $30, less the $5
  // bulk discount, delivered with the $5 fee, and $100 of store credit
  // on the account, chosen.
  const totals = computeTotals({
    lines: [{ sku: CHICKEN, qty: 2 }], method: "delivery", index, money,
    zipStatus: "approved", credit: 10_000, use: { credit: true },
  });

  it("is what buildOrder sends, lines, fee and discounts alike", () => {
    const built = buildOrder({
      id: "NFF-2610-FIXT",
      customer: { name: "Pat Fixture", email: "pat@example.com",
        phone: "401-555-0100", contact: "text" },
      fulfilment: { method: "delivery", date: "2026-12-22", onfarm: null,
        delivery: { address1: "1 Example Way", town: "Providence",
          state: "RI", zip: "02903", cooler: "yes" } },
      lines: [{ sku: CHICKEN, label: "Whole Chicken, 3.5 - 3.9 lbs",
        name: "Whole Chicken (per each), 3.5 - 3.9 lbs", unitPrice: 30,
        qty: 2, lineTotal: 60, squareVariationId: null }],
      totals, notes: "", source: "",
      flags: { zipUnlisted: false, totalMismatch: false },
    }, "<CUSTOMER_ID>", cfg);
    const sent = request.body.order;

    for (const field of ["location_id", "reference_id", "line_items",
      "discounts", "service_charges"]) {
      assert.deepEqual(differences(sent[field], built[field], field), []);
    }
    // The site caps the credit at the products' net itself: $55, so
    // Square applies all of it.
    assert.deepEqual(built.discounts.find((d) => d.name === "Store credit")
      .amount_money, { amount: totals.credit, currency: "USD" });
    assert.equal(totals.credit, 5_500);
  });

  it("is applied by Square to the products only, the fee whole", () => {
    const credit = sq.discounts.find((d) => d.name === "Store credit");

    assert.equal(sq.state, "OPEN");
    assert.equal(credit.applied_money.amount, totals.credit);
    assert.equal(sq.line_items[0].total_money.amount, 0);
    assert.equal(sq.service_charges[0].name, "Delivery fee");
    assert.equal(sq.service_charges[0].total_money.amount,
      totals.deliveryFee);
    assert.equal(sq.total_money.amount, totals.total);
    assert.equal(sq.net_amount_due_money.amount, 500);
  });
});
