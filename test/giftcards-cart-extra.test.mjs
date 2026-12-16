// The implementer's own tests for gift cards bought in the cart
// (#1029, step 4), beside the criteria tests in giftcards-cart.test.mjs
// and giftcards-cart-anonymous.test.mjs: the helpers they do not reach,
// and the orders with card lines as Square answered them in the
// sandbox (bin/fixtures/record, "Gift cards bought in the cart").

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { pricedTotals, sampleOrder } from "../bin/fixtures/request.mjs";
import {
  cartOf, withLocalCards,
} from "../assets/scripts/order/lib/cart-sync.mjs";
import {
  NO_PICKUP, cardChange, cardWhere, giftLine, noPickup, readGiftLine,
} from "../assets/scripts/order/lib/gift-lines.mjs";
import { instant } from "../assets/scripts/order/lib/zoned.mjs";
import * as fake from "../netlify/functions/lib/fake-square.mjs";
import { giverOf } from "../netlify/functions/lib/giftcard-mail.mjs";
import {
  CARD_NOTE, scopeToProducts,
} from "../netlify/functions/lib/square-card-lines.mjs";
import { buildOrder } from "../netlify/functions/lib/square.mjs";
import { handle as placeOrder } from "../netlify/functions/orders.mjs";
import { getOrder } from "../netlify/functions/lib/records.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";
import { differences, recorded } from "./recorded.mjs";
import { SCHEDULE } from "./schedule-fixture.mjs";

const CAPS = { min: 1, max: 500 };
const TZ = "America/New_York";
const now = instant("2026-10-06", 9, 0, TZ);
const EMAIL = "customer@example.com";
const CFG = { locationId: "LOCATION_ID_1", catalog: false };

const read = (giftCard) => readGiftLine({ giftCard },
  { now, timeZone: TZ, caps: CAPS });

describe("a card line as the page posts it", () => {
  it("an anonymous card keeps its way and message, and names no giver",
    () => {
      const { line } = read({
        amount: 40, anonymous: true, by: "print", to: "Lee Example",
        message: "From your secret friend",
      });

      assert.deepEqual(line.giftCard, {
        amount: 4000, anonymous: true, by: "print", to: "Lee Example",
        email: null, message: "From your secret friend", on: null,
      });
    });

  it("an amount as typed is refused unless whole and within the caps",
    () => {
      for (const amount of ["", "0", "-5", "12.50", "501"]) {
        assert.ok(read({ amount, by: "print", to: "Sam" }).error, amount);
      }
      assert.equal(read({ amount: "1", by: "print", to: "Sam" }).error,
        undefined);
    });

  it("says where each card goes, and an anonymous card's giver", () => {
    const card = (more) => ({ to: "Robin", email: "r@example.com", ...more });

    assert.equal(cardWhere(card({ by: "print" }), "2026-10-06"),
      "printed for Robin");
    assert.equal(cardWhere(card({ by: "email", on: "2026-10-06" }),
      "2026-10-06"), "to Robin (r@example.com) by email today");
    assert.equal(cardWhere(card({ by: "email", anonymous: true }),
      "2026-10-06"),
    "to Robin (r@example.com) by email today, from an anonymous gifter");
  });

  it("a printed anonymous card says so", () => {
    assert.equal(cardWhere({ by: "print", to: "Sam", anonymous: true },
      "2026-10-06"), "printed for Sam, from an anonymous gifter");
  });

  it("the words in place of pickup, for one card and for more", () => {
    const one = giftLine({ amount: 100, by: "email" });

    assert.equal(noPickup([one]), NO_PICKUP.one);
    assert.equal(noPickup([one, one]), NO_PICKUP.more);
  });
});

describe("a change of a paid order's items keeps its cards", () => {
  const stored = [
    { sku: "A", qty: 1 },
    giftLine({ amount: 5000, by: "print", to: "Sam" }, "2026-001"),
  ];

  it("takes the card lines sent back as stored", () => {
    assert.equal(cardChange(stored, [{ sku: "A", qty: 2 }, stored[1]]),
      null);
  });

  it("refuses another amount, a card dropped and a card added", () => {
    const other = { ...stored[1],
      giftCard: { ...stored[1].giftCard, amount: 100 } };

    assert.ok(cardChange(stored, [stored[0], other]));
    assert.ok(cardChange(stored, [stored[0]]));
    assert.ok(cardChange(stored, [...stored, stored[1]]));
  });
});

describe("the giver a card names", () => {
  it("the buyer by name, an anonymous gifter, or nobody", () => {
    assert.equal(giverOf({ buyer: { name: "Pat Example" } }), "Pat Example");
    assert.equal(giverOf({ anonymous: true, buyer: null }),
      "an anonymous gifter");
    assert.equal(giverOf({ buyer: null }), "");
  });
});

describe("Square's order with card lines", () => {
  const order = (lines, discounts) => ({
    lines, totals: {}, discounts,
  });

  it("splits an order-scope discount across the product lines", () => {
    const lines = [
      { sku: "A", lineTotal: 10, qty: 1 }, { sku: "B", lineTotal: 30, qty: 1 },
      giftLine({ amount: 2500, by: "print", to: "Sam" }, "2026-001"),
    ];
    const built = scopeToProducts(order(lines), {
      "line_items": [{}, {}, { note: CARD_NOTE }],
      discounts: [{ name: "Store credit", scope: "ORDER",
        "amount_money": { amount: 2500, currency: "USD" } }],
    });

    assert.deepEqual(built.discounts.map((d) => [d.uid,
      d.amount_money.amount, d.scope]),
    [["discount-0-0", 1000, "LINE_ITEM"], ["discount-0-1", 1500,
      "LINE_ITEM"]]);
    assert.equal(built.line_items[2].applied_discounts, undefined,
      "nothing off the card");
  });

  it("leaves a product-only order's discounts as they were", () => {
    const built = { "line_items": [{}], discounts: [{ scope: "ORDER" }] };

    assert.equal(scopeToProducts(order([{ sku: "A", lineTotal: 1 }]),
      built), built);
  });
});

// The orders the recorder made, as checkout priced them that day.
const SHAPES = {
  "gift-card-line": {
    kind: "delivery",
    pricing: { credit: 2000, use: { credit: true }, cards: [{
      amount: 2500, by: "print", to: "Sam Fixture", card: "2026-901",
    }] },
  },
  "gift-cards-only": {
    kind: "email",
    pricing: { cards: [
      { amount: 5000, by: "email", to: "Robin Fixture",
        email: "robin@example.com", card: "2026-902" },
      { amount: 2500, by: "email", to: "Kit Fixture",
        email: "kit@example.com", card: "2026-903" },
    ] },
  },
};

const rec = (name) => recorded("square", name);
const shapeOf = (name) => ({
  ...SHAPES[name], pricing: { ...SHAPES[name].pricing,
    day: rec(`order-create-${name}`)._source.recorded },
});

describe("Square's order with card lines, as recorded", () => {
  for (const name of Object.keys(SHAPES)) {
    it(`${name}: buildOrder sends the order recorded`, () => {
      const { kind, pricing } = shapeOf(name);
      const built = JSON.parse(JSON.stringify(buildOrder(sampleOrder({
        kind, email: EMAIL, pricing,
      }), "CUSTOMER_ID_1", CFG)));

      assert.deepEqual(differences(rec(`order-create-${name}`).request.body
        .order, built), [], name);
    });

    it(`${name}: Square's total is the money due and the fake's`, () => {
      const { kind, pricing } = shapeOf(name);
      const { request, response } = rec(`order-create-${name}`);

      assert.equal(response.order.total_money.amount,
        pricedTotals(kind, pricing).total);
      assert.equal(response.order.total_money.amount,
        fake.squareTotal(request.body.order));
    });

    it(`${name}: nothing comes off a card's line`, () => {
      const { response } = rec(`order-create-${name}`);
      const cards = response.order.line_items
        .filter((item) => item.name.startsWith("Gift card No. "));

      assert.ok(cards.length > 0);
      for (const item of cards) {
        assert.equal(item.total_money.amount, item.base_price_money.amount);
        assert.equal(item.total_tax_money.amount, 0);
      }
    });
  }

  for (const name of Object.keys(SHAPES)) {
    it(`${name}: the fake reads the order back as Square did`, async () => {
      const { kind, pricing } = shapeOf(name);
      const amounts = (list) => (list || [])
        .map((x) => [x.name, x.amount_money.amount]);

      fake.forgetFake();

      const { squareOrderId } = await fake.createOrder(sampleOrder({
        kind, email: EMAIL, pricing,
      }), `fx-${name}`, { env: { SQUARE_LOCATION_ID: "LOCATION_ID_1" } });
      const got = await fake.getOrder(squareOrderId);
      const want = rec(`order-get-${name}`).response.order;

      assert.deepEqual(Object.keys(got).sort(), Object.keys(want).sort());
      assert.deepEqual(amounts(got.discounts), amounts(want.discounts));
      assert.equal(got.total_money.amount, want.total_money.amount);
    });
  }

  it("gift-cards-only: the payment completes the order, as in the fake",
    async () => {
      const { kind, pricing } = shapeOf("gift-cards-only");
      const env = { SQUARE_LOCATION_ID: "LOCATION_ID_1" };
      const order = sampleOrder({ kind, email: EMAIL, pricing });

      assert.equal(rec("order-get-paid-gift-cards-only").response.order
        .state, "COMPLETED");
      fake.forgetFake();

      const { squareOrderId } = await fake.createOrder(order, "fx-paid",
        { env });

      await fake.createPayment({
        order, squareOrderId, customerId: "C", key: "fx-pay",
        amount: 7500, source: { sourceId: "cnon:card-nonce-ok" },
      }, { env });
      assert.equal((await fake.getOrder(squareOrderId)).state, "COMPLETED");
    });
});

describe("the writes a cart's cards make, logged", () => {
  it("each card's issue, masked, and the order closing itself",
    async (t) => {
      const logged = [];

      t.mock.method(console, "info", (line) => logged.push(String(line)));

      const stores = testStores();
      const res = await placeOrder(new Request("http://x/api/orders", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          idempotencyKey: "4c2a9e1d-7b3f-4d6a-9e8c-0000000000aa",
          attempt: 1,
          customer: { firstName: "Pat", lastName: "Example",
            email: "pat@example.com", phone: "401-555-0100",
            contact: "call" },
          lines: [{ giftCard: { amount: 50, by: "email",
            to: "Robin Example", email: "robin@example.com" } }],
          claimedTotal: 5000,
          payment: { method: "card", sourceId: "cnon:card-nonce-ok" },
        }),
      }), {
        stores, square: fake, now,
        env: { URL: "https://x", PICKUP_SCHEDULE: SCHEDULE,
          GIFT_CARD_CODE_SECRET: "test-only-secret" },
        mail: async () => ({ id: "m" }), sleep: async () => {},
      });
      const { orderId } = await res.json();
      const events = logged.map((line) => JSON.parse(line));
      const issue = events.find((e) => e.event === "giftcard.issue");
      const closed = events.find((e) => e.event === "order.fulfilled");

      assert.equal((await getOrder(stores, orderId)).status, "fulfilled");
      assert.equal(issue.card, "2026-001");
      assert.ok(!JSON.stringify(issue).includes("pat@example.com"));
      assert.ok(!JSON.stringify(issue).includes("robin@example.com"));
      assert.deepEqual([closed.id, closed.by, closed.before, closed.after],
        [orderId, "jobs", { status: "paid" }, { status: "fulfilled" }]);
    });
});

describe("a cart synced across devices, with gift cards", () => {
  const card = { giftCard: { amount: 50, by: "email", to: "Robin",
    email: "robin@example.com" } };
  const local = { savedAt: 1, payload: {
    lines: [{ sku: "NFF-CHK-WHL-35-39", qty: 1 }, card],
  } };

  it("the copy sent up holds no card line, whole or in part", () => {
    assert.deepEqual(cartOf(local.payload).lines,
      [{ sku: "NFF-CHK-WHL-35-39", qty: 1 }]);
  });

  it("the account's copy, taken, keeps the cards this browser holds",
    () => {
      const remote = { savedAt: 2, payload: { lines: [
        { sku: "NFF-EGG-DOZ", qty: 2 },
      ] } };

      assert.deepEqual(withLocalCards(remote, local).payload.lines,
        [{ sku: "NFF-EGG-DOZ", qty: 2 }, card]);
      assert.deepEqual(withLocalCards({ savedAt: 2, payload: null }, local)
        .payload.lines, [card], "a cart cleared elsewhere");
      assert.equal(withLocalCards(remote, null), remote, "no cards here");
    });
});
