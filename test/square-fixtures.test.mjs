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

// The same order on our side: two whole chickens at $30, less the $5
// bulk discount, delivered with the $5 fee, and `credit` cents of store
// credit on the account, chosen. Store credit covers the products,
// then the fee (2026-12-15, criteria 4 and 5 of
// test/one-credit.test.mjs).
const delivered = (credit) => computeTotals({
  lines: [{ sku: CHICKEN, qty: 2 }], method: "delivery", index, money,
  zipStatus: "approved", credit, use: { credit: true },
});

const build = (totals) => buildOrder({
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

// The recording's request is what buildOrder sends for `totals`, and
// its Store credit discount is the store credit less what went to the
// fee. -> the order built.
const sendsRecorded = (request, totals) => {
  const built = build(totals);
  const sent = request.body.order;

  for (const field of ["location_id", "reference_id", "line_items",
    "discounts", "service_charges"]) {
    assert.deepEqual(differences(sent[field], built[field], field), []);
  }
  assert.deepEqual(built.discounts.find((d) => d.name === "Store credit")
    .amount_money, { amount: totals.credit - totals.creditFee,
    currency: "USD" });

  return built;
};

const storeCredit = (sq) => sq.discounts
  .find((d) => d.name === "Store credit").applied_money.amount;

describe("store credit larger than the products and the fee", () => {
  const { request, response } = fixture("order-create-store-credit");
  const sq = response.order;
  const totals = delivered(10_000);

  it("is what buildOrder sends, with no delivery charge", () => {
    const built = sendsRecorded(request, totals);

    assert.deepEqual([totals.credit, totals.creditFee, totals.total],
      [6_000, 500, 0]);
    assert.ok(!built.service_charges?.length, "no delivery charge");
  });

  it("is applied by Square to the products, the fee left off", () => {
    assert.equal(sq.state, "OPEN");
    assert.equal(storeCredit(sq), totals.credit - totals.creditFee);
    assert.equal(sq.line_items[0].total_money.amount, 0);
    assert.ok(!sq.service_charges?.length, "no delivery charge");
    assert.equal(sq.total_money.amount, totals.total);
    assert.equal(sq.net_amount_due_money.amount, 0);
  });
});

describe("store credit past the products, short of the fee", () => {
  const { request, response } = fixture("order-create-store-credit-fee");
  const sq = response.order;
  const totals = delivered(5_800);

  it("lowers the delivery charge by the store credit spent on it", () => {
    const built = sendsRecorded(request, totals);

    assert.deepEqual([totals.credit, totals.creditFee, totals.total],
      [5_800, 300, 200]);
    assert.deepEqual(built.service_charges.map((c) =>
      [c.name, c.amount_money.amount]), [["Delivery fee", 200]]);
    assert.equal(sq.state, "OPEN");
    assert.equal(storeCredit(sq), 5_500);
    assert.equal(sq.line_items[0].total_money.amount, 0);
    assert.deepEqual(sq.service_charges.map((c) =>
      [c.name, c.total_money.amount]), [["Delivery fee", 200]]);
    assert.equal(sq.total_money.amount, totals.total);
    assert.equal(sq.net_amount_due_money.amount, 200);
  });
});
