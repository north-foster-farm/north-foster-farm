// Square's answers for the balances at checkout (#1029, step 2) and
// for its idempotency keys at their limits, recorded in the sandbox
// (bin/fixtures/record, 2026-12-15). What our code sends is what each
// recording was made from, Square's totals are the ones the fake works
// out, and the fake answers as Square did.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { pricedTotals, sampleOrder } from "../bin/fixtures/request.mjs";
import * as fake from "../netlify/functions/lib/fake-square.mjs";
import {
  SquareError, buildOrder, createPayment, getOrder, refundPayment,
} from "../netlify/functions/lib/square.mjs";
import { differences, recorded, serve } from "./recorded.mjs";

const SANDBOX = {
  SQUARE_ENV: "sandbox", SQUARE_ACCESS_TOKEN: "tok",
  SQUARE_LOCATION_ID: "LOCATION_ID_1",
};
const FAKE = { SQUARE_LOCATION_ID: "LOCATION_ID_1" };
const CFG = { locationId: "LOCATION_ID_1", catalog: false };
const EMAIL = "customer@example.com";

const rec = (name) => recorded("square", name);

// Each shape as the recorder priced it: what the account held of each
// balance, and which the customer chose.
const SHAPES = {
  "store-credit": { credit: 10_000, use: { credit: true } },
  "gift-card-fee": { giftCard: 5800, use: { giftCard: true } },
  "gift-card-fee-zero": { giftCard: 10_000, use: { giftCard: true } },
  "both-balances": {
    credit: 2000, giftCard: 1500, use: { credit: true, giftCard: true },
  },
};

// The order checkout priced on the day it was recorded, so the prices
// of a later day (data/delivery.json's `changes`) leave it as it was.
const pricingOf = (name) => ({
  ...SHAPES[name], day: rec(`order-create-${name}`)._source.recorded,
});
const orderOf = (name) => sampleOrder({
  kind: "delivery", email: EMAIL, pricing: pricingOf(name),
});
const totalsOf = (name) => pricedTotals("delivery", pricingOf(name));
const sent = (built) => JSON.parse(JSON.stringify(built));

// A discount or service charge as both sides can be compared: its name
// and its amount, and what Square applied of it.
const amounts = (list) => (list || []).map((x) => ({
  name: x.name, amount: x.amount_money.amount,
  applied: x.applied_money && x.applied_money.amount,
}));

describe("the balances: what our code sends is what was recorded", () => {
  for (const name of Object.keys(SHAPES)) {
    it(`${name}: buildOrder sends the order recorded`, () => {
      const { request } = rec(`order-create-${name}`);
      const built = sent(buildOrder(orderOf(name), "CUSTOMER_ID_1", CFG));

      assert.deepEqual(differences(request.body.order, built), [], name);
    });
  }
});

describe("the balances: Square's totals", () => {
  for (const name of Object.keys(SHAPES)) {
    it(`${name}: Square's total is the money due and the fake's`, () => {
      const { request, response } = rec(`order-create-${name}`);

      assert.equal(response.order.total_money.amount, totalsOf(name).total);
      assert.equal(response.order.total_money.amount,
        fake.squareTotal(request.body.order));
    });

    it(`${name}: Square applies each discount and charge in full`, () => {
      const { request, response } = rec(`order-create-${name}`);
      const asked = amounts(request.body.order.discounts)
        .map(({ name: n, amount }) => ({ name: n, amount, applied: amount }));

      assert.deepEqual(amounts(response.order.discounts), asked);
      assert.deepEqual(
        amounts(response.order.service_charges).map((c) => c.amount),
        amounts(request.body.order.service_charges).map((c) => c.amount),
      );
    });
  }

  it("gift-card-fee: the delivery charge is lowered by the card's part",
    () => {
      const { response } = rec("order-create-gift-card-fee");
      const totals = totalsOf("gift-card-fee");

      assert.equal(totals.giftCardFee, 300);
      assert.deepEqual(amounts(response.order.service_charges)
        .map((c) => [c.name, c.amount]),
      [["Delivery fee", totals.deliveryFee - totals.giftCardFee]]);
    });

  it("gift-card-fee-zero: no charge, and the note says what the card paid",
    () => {
      const { request, response } = rec("order-create-gift-card-fee-zero");
      const note = (order) => order.fulfillments[0].delivery_details.note;

      assert.equal(request.body.order.service_charges, undefined);
      assert.equal(response.order.service_charges, undefined);
      assert.match(note(request.body.order), /gift card paid \$5 of the fees/);
      assert.equal(note(response.order), note(request.body.order));
    });
});

describe("the balances: the fake reads each order back as Square does",
  () => {
    for (const name of Object.keys(SHAPES)) {
      it(`${name}: discounts, charges, total and keys`, async () => {
        fake.forgetFake();
        const { squareOrderId } = await fake.createOrder(orderOf(name),
          `fx-${name}`, { env: FAKE });
        const got = await fake.getOrder(squareOrderId);
        const want = rec(`order-get-${name}`).response.order;

        assert.deepEqual(Object.keys(got).sort(), Object.keys(want).sort());
        assert.deepEqual(amounts(got.discounts), amounts(want.discounts));
        assert.deepEqual(amounts(got.service_charges),
          amounts(want.service_charges));
        assert.equal(got.total_money.amount, want.total_money.amount);
      });
    }
  });

describe("both balances: the card's part, paid and refunded", () => {
  it("createPayment sends the payment recorded, for the money due",
    async () => {
      const { request, response } = rec("payment-both-balances");
      const net = serve("square", "payment-both-balances");
      const paid = await createPayment({
        order: sampleOrder({ kind: "delivery", email: EMAIL }),
        squareOrderId: request.body.order_id,
        customerId: request.body.customer_id, key: "KEY",
        amount: totalsOf("both-balances").total,
        source: { sourceId: "cnon:card-nonce-ok" },
      }, { env: SANDBOX, fetchImpl: net.impl });

      assert.deepEqual(net.problems, []);
      assert.equal(paid.squarePaymentId, response.payment.id);
      assert.equal(request.body.amount_money.amount, 2500);
    });

  it("refundPayment sends the full refund recorded", async () => {
    const { request, response } = rec("refund-create-both-balances");
    const net = serve("square", "refund-create-both-balances");
    const refund = await refundPayment({
      squarePaymentId: request.body.payment_id,
      amount: totalsOf("both-balances").total, key: "KEY",
      reason: request.body.reason,
    }, { env: SANDBOX, fetchImpl: net.impl });

    assert.deepEqual(net.problems, []);
    assert.equal(refund.squareRefundId, response.refund.id);
  });

  it("the order lists the card's payment, its balances unchanged", () => {
    const paid = rec("payment-both-balances").response.payment;
    const read = rec("order-get-refunded-both-balances").response.order;

    assert.deepEqual(read.tenders.map((t) => t.payment_id), [paid.id]);
    assert.deepEqual(amounts(read.discounts),
      amounts(rec("order-get-both-balances").response.order.discounts));
    assert.equal(read.net_amount_due_money.amount, 0);
  });
});

describe("an order read that finds nothing", () => {
  it("getOrder throws Square's 404, NOT_FOUND", async () => {
    const net = serve("square", "order-get-missing");
    const path = rec("order-get-missing").request.path;

    await assert.rejects(
      getOrder(path.split("/").at(-1), { env: SANDBOX, fetchImpl: net.impl }),
      (e) => e instanceof SquareError && e.status === 404
        && e.code === "NOT_FOUND",
    );
    assert.deepEqual(net.problems, []);
  });
});

// The refusal one past a limit, as the recorder kept it.
const tooLong = (name, most) => {
  const { status, response } = rec(name);
  const [error] = response.errors;

  assert.equal(status, 400);
  assert.equal(error.code, "VALUE_TOO_LONG");
  assert.equal(error.field, "idempotency_key");
  assert.equal(error.detail, `Field must not be greater than ${most} length`);
};
// A key that makes `${key}-${suffix}` exactly `length` characters.
const keyFor = (length, suffix) => "k".repeat(length - suffix.length - 1);
const isRefusal = (e) => e instanceof SquareError && e.status === 400
  && e.code === "VALUE_TOO_LONG";

describe("idempotency keys at Square's limit", () => {
  it("CreatePayment takes 45 characters and refuses 46", () => {
    assert.equal(rec("payment-key-45").status, 200);
    tooLong("payment-key-46", 45);
  });

  it("CreateOrder takes 192 characters and refuses 193", () => {
    for (const name of ["order-create-key-45", "order-create-key-46",
      "order-create-key-192"]) {
      assert.equal(rec(name).status, 200, name);
    }
    tooLong("order-create-key-193", 192);
  });

  it("RefundPayment took every length the recorder tried", () => {
    for (const length of [45, 46, 192, 193]) {
      assert.equal(rec(`refund-key-${length}`).status, 200, length);
    }
  });

  it("the fake refuses a payment key over 45 with Square's refusal",
    async () => {
      fake.forgetFake();
      const pay = (key) => fake.createPayment({
        order: sampleOrder({ kind: "pickup", email: EMAIL }),
        squareOrderId: "FAKE-ORDER-KEYS", key, amount: 5500,
        source: { sourceId: "fake:ok-1" },
      });

      await assert.rejects(pay(keyFor(46, "payment")), isRefusal);
      assert.ok((await pay(keyFor(45, "payment"))).squarePaymentId);
    });

  it("the fake refuses an order key over 192 with Square's refusal",
    async () => {
      fake.forgetFake();
      const make = (key) => fake.createOrder(orderOf("store-credit"), key,
        { env: FAKE });

      await assert.rejects(make(keyFor(193, "order")), isRefusal);
      assert.ok((await make(keyFor(192, "order"))).squareOrderId);
    });

  it("the fake takes a refund key of any length, as the sandbox did",
    async () => {
      fake.forgetFake();
      const refund = await fake.refundPayment({
        squarePaymentId: "FAKE-PAYMENT-KEYS", amount: 100,
        key: keyFor(193, "refund"), reason: "test",
      });

      assert.ok(refund.squareRefundId);
    });
});
