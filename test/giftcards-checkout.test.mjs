// Criteria tests for gift cards, step 2: checkout chooses. Nothing
// applies by itself: store credit and gift card money come off an
// order only when the signed-in customer says so. The criteria come
// word for word from docs/gift-cards.md, "Build order", step 2, and
// issue #1029 (Gift cards and one account balance beside farm
// credit), as the owner revised them on 2026-12-15: the promotional
// balance is called store credit, and gift card money may pay the
// delivery fee and the area fee. One test per criterion, numbered as
// there. Criteria 9, 10 and 11 need a browser and are in
// e2e/giftcards-checkout.criteria.mjs.
//
// Later on 2026-12-15 the owner made the two one balance for the
// customer, "credit", and let store credit pay the fees too. Criteria
// 2, 3, 12, 13, 14, 15 and 20 here follow test/one-credit.test.mjs.
//
// The name keeps this file out of `npm test`, which runs *.test.mjs,
// until the feature is built: the implementer renames it to
// giftcards-checkout.test.mjs then. Written before the implementation,
// by a different agent. What each test expects is the contract.
//
// Step 1's ledger (grantGiftCard, a `kind` on balanceOf, heldBy,
// spendCredit and restoreCredit) and this step's new modules are
// reached through namespace and dynamic imports, so a missing export
// fails the test that needs it, not the whole file.
//
// Assumptions where the contract is silent:
// - tellGrants takes `mail` beside `now`, as every sender in lib does
//   (sendForOrder, notifyFarm), and the test passes one.
// - An order the balances cover in full is sent with payment method
//   "credit", as the page sends a covered order today.
// - A refund of gift card money is recorded with `via: "giftcard"`,
//   as a refund of store credit is recorded with `via: "credit"`.
// - The CLI's log line carries the amount in cents as `amount`.
// - The totals' `deliveryFee` and `areaFee` keep the fees charged.
//   Gift card money that pays them shows in `giftCard`, `giftCardFee`
//   and a lower `total`.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync, readFileSync, readdirSync, rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import catalog from "../data/catalog.json" with { type: "json" };
import terms from "../data/delivery.json" with { type: "json" };
import { indexCatalog } from "../assets/scripts/order/lib/catalog.mjs";
import {
  computeTotals, dollars,
} from "../assets/scripts/order/lib/totals.mjs";
import { instant } from "../assets/scripts/order/lib/zoned.mjs";
import { handle as placeOrder } from "../netlify/functions/orders.mjs";
import {
  cancelOrder, refundOrder,
} from "../netlify/functions/lib/admin.mjs";
import { createSession } from "../netlify/functions/lib/auth.mjs";
import { PAGE_GRACE } from "../netlify/functions/lib/checkout.mjs";
import * as credit from "../netlify/functions/lib/credit.mjs";
import { editOrder } from "../netlify/functions/lib/edit.mjs";
import {
  joinGroup, setGroupCode, setGroupHost,
} from "../netlify/functions/lib/groups.mjs";
import { runJobs } from "../netlify/functions/lib/jobs.mjs";
import { workRounds } from "../netlify/functions/lib/rounds.mjs";
import siteTerms from "../netlify/functions/lib/terms.mjs";
import { maskEmail } from "../netlify/functions/lib/mask.mjs";
import {
  allOrders, getOrder, paymentsOf, saveOrder,
} from "../netlify/functions/lib/records.mjs";
import {
  buildOrder, refundPayment, settings,
} from "../netlify/functions/lib/square.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";
import { reply } from "./recorded.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const TZ = terms.timeZone;
const ny = (iso, h = 9, m = 0) => instant(iso, h, m, TZ);
const now = ny("2026-11-02");
const index = indexCatalog(catalog);
const { money } = terms;
// $30 each: two are $60, less the $5 tier, $55 of products.
const SKU = "NFF-CHK-WHL-35-39";
const EMAIL = "pat@example.com";
const CARD = "GC-4M7Q-2K9D";
const HOST = { group: "vff", round: "2026-10-25", kind: "host" };
const FARM = "farm@x.com";
const env = {
  FARM_NOTIFICATIONS_EMAIL: FARM,
  DEV_NOTIFICATIONS_EMAIL: "dev@x.com",
  URL: "https://x",
  PICKUP_SCHEDULE: process.env.PICKUP_SCHEDULE,
};
const KEYS = [
  "0f7c1e3a-9c9b-4b3a-8e9d-1a2b3c4d5e6f",
  "1f7c1e3a-9c9b-4b3a-8e9d-1a2b3c4d5e6f",
  "2f7c1e3a-9c9b-4b3a-8e9d-1a2b3c4d5e6f",
];
const BOTH = { credit: true, giftCard: true };

// A signed-in account holding `owned` cents of store credit and `gift`
// cents of gift card money, a member of the group whose round the
// order is for.
const account = async ({ owned = 0, gift = 0 } = {}) => {
  const stores = testStores();

  await setGroupCode(stores, "vff", { code: "GYM-2026", now });

  const session = await createSession(stores, EMAIL, { now });

  await joinGroup(stores, EMAIL, "vff", { now });
  if (owned) {
    await credit.grantCredit(stores, EMAIL, {
      amount: owned, from: HOST, now, timeZone: TZ,
    });
  }
  if (gift) {
    await credit.grantGiftCard(stores, EMAIL, {
      amount: gift, card: CARD, now,
    });
  }

  return { stores, cookie: { cookie: `nff_session=${session.id}` } };
};

const balances = async (stores) => ({
  credit: await credit.creditBalance(stores, EMAIL, now),
  giftCard: await credit.creditBalance(stores, EMAIL, now, "giftcard"),
});

const held = async (stores, orderId) => {
  const ledger = await credit.getLedger(stores, EMAIL);

  return {
    credit: credit.heldBy(ledger, orderId, "credit"),
    giftCard: credit.heldBy(ledger, orderId, "giftcard"),
  };
};

const failure = (message, props) => Object.assign(new Error(message), props);

// The faults a fake payment can have.
const FAULTS = {
  declined: () => failure("Declined", {
    declined: true, code: "CARD_DECLINED",
  }),
  broken: () => failure("Square 400 on /v2/payments", {
    retryable: false, detail: [{ code: "BAD_REQUEST" }],
  }),
  timeout: () => failure("/v2/payments did not finish answering", {
    retryable: true, code: "timeout",
  }),
};

// Our own Square module's interface, as test/group-credit.test.mjs
// fakes it. `state.fault` names a fault from FAULTS, or none.
const fakeSquare = (fault = null) => {
  const calls = [];
  const state = { fault };
  const square = {
    createOrder: async (order) => {
      calls.push(["order", order.totals.total]);

      return { squareOrderId: "SQO", customerId: "CUST" };
    },
    createPayment: async (args) => {
      if (state.fault) {
        calls.push([state.fault]);
        throw FAULTS[state.fault]();
      }
      calls.push(["payment", args.amount || args.order.totals.total]);

      return {
        squarePaymentId: "PAY", status: "COMPLETED", receiptUrl: null,
        brand: "VISA", last4: "4242", wallet: null,
      };
    },
    payZeroOrder: async (id) => {
      calls.push(["zero", id]);

      return { squareOrderId: id };
    },
    refundPayment: async ({ amount }) => {
      calls.push(["refund", amount]);

      return { squareRefundId: "REF", status: "COMPLETED" };
    },
    cancelOrder: async (id) => ({ id, cancelled: true }),
    findPaid: async () => null,
  };

  return { square, calls, state };
};

const body = (overrides = {}) => ({
  idempotencyKey: KEYS[0],
  attempt: 1,
  customer: {
    firstName: "Pat", lastName: "Example", email: EMAIL,
    phone: "401-555-0100", contact: "call",
  },
  lines: [{ sku: SKU, qty: 2 }],
  fulfilment: { method: "scheduled", occurrence: "36TS-261122" },
  claimedTotal: 5500,
  payment: { method: "card", sourceId: "cnon:tok" },
  ...overrides,
});

const mailbox = () => {
  const sent = [];

  return {
    sent,
    mail: async (m) => {
      sent.push(m);

      return { id: `m${sent.length}`, driver: "test" };
    },
  };
};

const send = async (stores, square, payload, {
  headers = {}, mail = async () => ({}), paypal,
} = {}) => {
  const res = await placeOrder(
    new Request("http://x/api/orders", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(payload),
    }),
    {
      stores, square, now, env, mail, sleep: async () => {},
      ...(paypal ? { paypal } : {}),
    }
  );

  return { status: res.status, data: await res.json() };
};

const viaAmounts = (list) => list.map((p) => [p.via || "square", p.amount]);

// $55 of products on the farm, or delivered with the $5 fee, and for
// an address outside the published towns the $3 area fee on top.
const totals = (extra = {}) => computeTotals({
  lines: [{ sku: SKU, qty: 2 }], method: "onfarm", index, money, ...extra,
});
const DELIVERED = { method: "delivery", zipStatus: "approved" };
const OUTSIDE = { method: "delivery", zipStatus: "unlisted" };
// The same order delivered in a published town: $55 and the $5 fee.
const DELIVERY = {
  method: "delivery", date: "2026-11-05",
  delivery: { address1: "1 Main St", town: "Foster", zip: "02825",
    cooler: "Porch" },
};

test("1. `computeTotals` applies store credit only when `use.credit` is " +
  "true and gift card money only when `use.giftCard` is true. With " +
  "neither, the total is the same as for a customer with no balance.",
() => {
  const holds = { credit: 1_000, giftCard: 2_500 };
  const none = totals();

  assert.equal(none.total, 5_500);
  // Balances held and no `use`, or `use` saying neither: nothing.
  for (const use of [undefined, {}, { credit: false, giftCard: false }]) {
    assert.deepEqual(totals({ ...holds, use }), none, JSON.stringify(use));
  }

  const creditOnly = totals({ ...holds, use: { credit: true } });

  assert.equal(creditOnly.credit, 1_000);
  assert.equal(creditOnly.giftCard, undefined);
  assert.equal(creditOnly.total, 4_500);

  const giftOnly = totals({ ...holds, use: { giftCard: true } });

  assert.equal(giftOnly.credit, undefined);
  assert.equal(giftOnly.giftCard, 2_500);
  assert.equal(giftOnly.total, 3_000);
});

test("2. With both, store credit comes off first, on products after " +
  "discounts only. Gift card money then covers what is left of the " +
  "products, then the delivery fee and the area fee, and the total " +
  "never goes below zero. (2026-12-15: store credit pays the fees too, " +
  "criterion 4 of test/one-credit.test.mjs.)", () => {
  // [what, store credit held, gift card money held, the way, and the
  // totals' credit, giftCard, giftCardFee and total]. $55 of products,
  // a $5 fee delivered, and $5 plus the $3 area fee outside the towns.
  const cases = [
    ["room for both", 1_000, 2_500, {}, [1_000, 2_500, undefined, 2_000]],
    ["a pickup, gift card money over the products", 0, 9_000, {},
      [undefined, 5_500, undefined, 0]],
    ["a pickup, store credit first", 4_000, 9_000, {},
      [4_000, 1_500, undefined, 0]],
    ["a delivery, the products and all of the fee", 0, 9_000, DELIVERED,
      [undefined, 6_000, 500, 0]],
    ["a delivery, the products and part of the fee", 0, 5_800, DELIVERED,
      [undefined, 5_800, 300, 200]],
    ["both and a fee", 3_000, 9_000, DELIVERED, [3_000, 3_000, 500, 0]],
    ["store credit takes the fee too, the gift card money is left",
      9_000, 2_500, DELIVERED, [6_000, undefined, undefined, 0]],
    ["the area fee too", 3_000, 9_000, OUTSIDE, [3_000, 3_300, 800, 0]],
    ["part of the fees", 3_000, 2_700, OUTSIDE, [3_000, 2_700, 200, 600]],
  ];

  for (const [what, held, gift, way, expected] of cases) {
    const t = totals({ credit: held, giftCard: gift, use: BOTH, ...way });
    const products = t.subtotal - t.discountAmount;

    assert.deepEqual([t.credit, t.giftCard, t.giftCardFee, t.total],
      expected, what);
    // The fees stay what they are. The balances pay them.
    assert.equal(t.deliveryFee, { onfarm: 0, approved: 500,
      unlisted: 800 }[way.zipStatus || "onfarm"], what);
    assert.ok((t.credit || 0) <= products + t.deliveryFee, what);
    assert.ok(t.total >= 0, what);
    assert.equal(t.total, products + t.deliveryFee - (t.credit || 0)
      - (t.giftCard || 0), what);
  }
  assert.equal(totals({ credit: 3_000, giftCard: 9_000, use: BOTH,
    ...OUTSIDE }).areaFee, 300);
});

test("3. `POST /api/orders` refuses `use` without a session with \"Sign " +
  "in to use your balance.\" and applies nothing for a session whose " +
  "request has no `use`. (Later on 2026-12-15: \"Sign in to use your " +
  "credit.\")", async () => {
  const { stores, cookie } = await account({ owned: 1_000, gift: 2_500 });

  // Signed out, with the group's code, so the order is otherwise one
  // a guest may place.
  for (const use of [{ credit: true }, { giftCard: true }, BOTH]) {
    const { square, calls } = fakeSquare();
    const { status, data } = await send(stores, square, body({
      groupCode: "GYM-2026", use,
    }));

    assert.equal(status, 422, JSON.stringify(data));
    assert.deepEqual(data.errors,
      { payment: "Sign in to use your credit." });
    assert.deepEqual(calls, [], JSON.stringify(use));
  }

  // Signed in, holding both, saying nothing: the whole $55 by card.
  const { square, calls } = fakeSquare();
  const { status, data } = await send(stores, square, body({
    idempotencyKey: KEYS[1],
  }), { headers: cookie });

  assert.equal(status, 200, JSON.stringify(data));
  assert.equal(data.totals.credit, undefined);
  assert.equal(data.totals.giftCard, undefined);
  assert.equal(data.totals.total, 5_500);
  assert.deepEqual(calls.filter((c) => c[0] === "payment"),
    [["payment", 5_500]]);
  assert.deepEqual(viaAmounts(paymentsOf(await getOrder(stores,
    data.orderId))), [["square", 5_500]]);
  assert.deepEqual(await balances(stores),
    { credit: 1_000, giftCard: 2_500 });
});

test("4. A paid order records `totals.credit` and `totals.giftCard`, and " +
  "its payments in the order money, gift card, store credit, each with " +
  "its amount.", async () => {
  const { stores, cookie } = await account({ owned: 1_000, gift: 2_500 });
  const { square, calls } = fakeSquare();
  const { status, data } = await send(stores, square, body({
    claimedTotal: 2_000, use: BOTH,
  }), { headers: cookie });

  assert.equal(status, 200, JSON.stringify(data));
  assert.deepEqual(calls.filter((c) => c[0] === "payment"),
    [["payment", 2_000]]);

  const order = await getOrder(stores, data.orderId);

  assert.equal(order.totals.credit, 1_000);
  assert.equal(order.totals.giftCard, 2_500);
  assert.equal(order.totals.total, 2_000);
  assert.deepEqual(viaAmounts(paymentsOf(order)),
    [["square", 2_000], ["giftcard", 2_500], ["credit", 1_000]]);
});

test("5. An order both balances cover in full is paid with no card, and " +
  "the ledger holds exactly what the order's totals say of each kind.",
async () => {
  // [what, the way, and the totals' giftCard and giftCardFee, and the
  // gift card money left]. $20 of store credit and $50 of gift card
  // money each time.
  const cases = [
    ["a pickup", {}, 3_500, undefined, 1_500],
    ["a delivery whose fee the gift card money pays",
      { fulfilment: DELIVERY }, 4_000, 500, 1_000],
  ];

  for (const [what, way, gift, fee, left] of cases) {
    const { stores, cookie } = await account({ owned: 2_000, gift: 5_000 });
    const { square, calls } = fakeSquare();
    const { status, data } = await send(stores, square, body({
      claimedTotal: 0, use: BOTH, payment: { method: "credit" }, ...way,
    }), { headers: cookie });

    assert.equal(status, 200, `${what}: ${JSON.stringify(data)}`);
    assert.equal(data.totals.total, 0, what);
    // Gift card money paid part of it.
    assert.equal(data.payment.via, "giftcard", what);
    // Square's order made and paid as zero: no card charged.
    assert.deepEqual(calls.map((c) => c[0]), ["order", "zero"], what);

    const order = await getOrder(stores, data.orderId);

    assert.equal(order.totals.credit, 2_000, what);
    assert.equal(order.totals.giftCard, gift, what);
    assert.equal(order.totals.giftCardFee, fee, what);
    assert.deepEqual(viaAmounts(paymentsOf(order)),
      [["giftcard", gift], ["credit", 2_000]], what);
    assert.deepEqual(await held(stores, order.id), {
      credit: order.totals.credit, giftCard: order.totals.giftCard,
    }, what);
    assert.deepEqual(await balances(stores), { credit: 0, giftCard: left },
      what);
  }
});

test("6. A decline, a refusal or a failure that is not retried returns " +
  "both kinds in full. A retry under the same key spends neither twice.",
async () => {
  const full = { credit: 1_000, giftCard: 2_500 };
  const ends = [
    ["a decline", "declined", {}, 402],
    // Refused before any money moves: no card details.
    ["a refusal", null, { payment: { method: "card" } }, 422],
    ["a failure not retried", "broken", {}, 502],
  ];

  for (const [what, fault, extra, expected] of ends) {
    const { stores, cookie } = await account({ owned: 1_000, gift: 2_500 });
    const { square } = fakeSquare(fault);
    const { status } = await send(stores, square, body({
      claimedTotal: 2_000, use: BOTH, ...extra,
    }), { headers: cookie });

    assert.equal(status, expected, what);
    assert.deepEqual(await balances(stores), full, what);
  }

  // A timeout keeps the spend for the retry, which pays with it once.
  const { stores, cookie } = await account({ owned: 1_000, gift: 2_500 });
  const { square, calls, state } = fakeSquare("timeout");
  const first = await send(stores, square, body({
    claimedTotal: 2_000, use: BOTH,
  }), { headers: cookie });

  assert.equal(first.status, 503, JSON.stringify(first.data));
  assert.deepEqual(await balances(stores), { credit: 0, giftCard: 0 });

  state.fault = null;

  const retry = body({ claimedTotal: 2_000, use: BOTH, attempt: 2 });
  const again = await send(stores, square, retry, { headers: cookie });

  assert.equal(again.status, 200, JSON.stringify(again.data));
  assert.equal(again.data.totals.credit, 1_000);
  assert.equal(again.data.totals.giftCard, 2_500);

  // The answer lost and the same submission sent once more.
  const replay = await send(stores, square, retry, { headers: cookie });

  assert.equal(replay.status, 200, JSON.stringify(replay.data));
  assert.equal(replay.data.orderId, again.data.orderId);
  assert.deepEqual(calls.filter((c) => c[0] === "payment"),
    [["payment", 2_000]]);
  assert.deepEqual(await held(stores, again.data.orderId), full);
  assert.deepEqual(await balances(stores), { credit: 0, giftCard: 0 });
});

const SQUARE = settings({
  SQUARE_ACCESS_TOKEN: "tok", SQUARE_LOCATION_ID: "LOC",
  SQUARE_ENV: "sandbox",
});
const LINES = [{ sku: SKU, label: "Whole", name: "Whole", unitPrice: 30,
  qty: 2, lineTotal: 60, squareVariationId: null }];
const ON_FARM = { method: "onfarm", date: "2026-11-03",
  onfarm: { window: "09:00-12:00", from: "09:00", to: "12:00" },
  delivery: null };

// The order our own buildOrder makes for Square, on the totals given,
// picked up, delivered in a published town or delivered outside them.
const squareOrder = (t, way) => buildOrder({
  id: "NFF-2611-GIFT",
  customer: { name: "Pat Example", email: EMAIL, phone: "",
    contact: "text" },
  fulfilment: way === ON_FARM ? ON_FARM : { ...DELIVERY, onfarm: null },
  lines: LINES, totals: t, notes: "", source: "",
  flags: { zipUnlisted: way === OUTSIDE, totalMismatch: false },
}, "CUST", SQUARE);

const sumOf = (list) => (list || [])
  .reduce((s, x) => s + x.amount_money.amount, 0);

test("7. The Square order carries an order discount named \"Store " +
  "credit\" for credit and one named \"Gift card\" for the gift card " +
  "money spent on products. Gift card money spent on a fee lowers the " +
  "delivery charge by that amount, and Square's total equals the money " +
  "due.", () => {
  // [what, store credit held, gift card money held, the way, then the
  // "Gift card" discount and the delivery charges Square gets]. $45 of
  // products is left after the credit. Gift card money on fees comes
  // off the $5 "Delivery fee" first, then the $3 "Outside-area fee",
  // and a charge at zero is left off.
  const cases = [
    ["a pickup", 1_000, 2_500, ON_FARM, 2_500, []],
    ["the fee covered in full", 1_000, 9_000, DELIVERED, 4_500, []],
    ["part of the fee", 1_000, 4_800, DELIVERED, 4_500,
      [["Delivery fee", 200]]],
    ["outside, under the delivery fee", 1_000, 4_800, OUTSIDE, 4_500,
      [["Delivery fee", 200], ["Outside-area fee", 300]]],
    ["outside, over the delivery fee", 1_000, 5_100, OUTSIDE, 4_500,
      [["Outside-area fee", 200]]],
    ["outside, both fees covered", 1_000, 9_000, OUTSIDE, 4_500, []],
  ];

  for (const [what, held, gift, way, onProducts, charges] of cases) {
    const t = totals({
      credit: held, giftCard: gift, use: BOTH,
      ...(way === ON_FARM ? {} : way),
    });
    const built = squareOrder(t, way);
    const named = (name) => built.discounts.filter((d) => d.name === name)
      .map((d) => [d.amount_money.amount, d.amount_money.currency,
        d.scope]);
    const items = LINES.reduce((s, l) => s + l.lineTotal * 100, 0);

    assert.deepEqual(named("Store credit"), [[1_000, "USD", "ORDER"]], what);
    assert.deepEqual(named("Gift card"), [[onProducts, "USD", "ORDER"]],
      what);
    assert.equal(onProducts, t.giftCard - (t.giftCardFee || 0), what);
    assert.deepEqual(named("Group credit"), [], what);
    assert.deepEqual(named("Farm credit"), [], what);
    assert.deepEqual((built.service_charges || []).map((c) => [c.name,
      c.amount_money.amount]), charges, what);
    assert.equal(items - sumOf(built.discounts)
      + sumOf(built.service_charges), t.total, what);
  }
});

test("8. A full refund returns the store credit, then the gift card " +
  "money, then the money payment, each to where it came from. A " +
  "partial refund takes them in that order.", async () => {
  const paid = async ({ gift = 2_500, claimedTotal = 2_000, ...way } = {}) => {
    const { stores, cookie } = await account({ owned: 1_000, gift });
    const fake = fakeSquare();
    const { status, data } = await send(stores, fake.square, body({
      claimedTotal, use: BOTH, ...way,
    }), { headers: cookie });

    assert.equal(status, 200, JSON.stringify(data));

    return { stores, id: data.orderId, ...fake };
  };
  const refunds = (order) => viaAmounts(order.refunds);

  // A delivery whose $48 of gift card money paid $45 of products and
  // $3 of the fee, and $2 by card: all of the $48 goes back.
  const fee = await paid({ gift: 4_800, claimedTotal: 200,
    fulfilment: DELIVERY });

  assert.equal((await getOrder(fee.stores, fee.id)).totals.giftCardFee, 300);

  const feeBack = await refundOrder(fee.stores, fee.id, {
    now, env, square: fee.square,
  });

  assert.deepEqual(refunds(feeBack),
    [["credit", 1_000], ["giftcard", 4_800], ["square", 200]]);
  assert.deepEqual(await balances(fee.stores),
    { credit: 1_000, giftCard: 4_800 });

  // In full.
  const whole = await paid();
  const done = await refundOrder(whole.stores, whole.id, {
    now, env, square: whole.square,
  });

  assert.deepEqual(refunds(done),
    [["credit", 1_000], ["giftcard", 2_500], ["square", 2_000]]);
  assert.deepEqual(whole.calls.filter((c) => c[0] === "refund"),
    [["refund", 2_000]]);
  assert.deepEqual(await held(whole.stores, whole.id),
    { credit: 0, giftCard: 0 });
  assert.deepEqual(await balances(whole.stores),
    { credit: 1_000, giftCard: 2_500 });

  // In parts: $30 takes the store credit and $20 of the gift card
  // money, and $10 more the last $5 of it and $5 of the money.
  const part = await paid();
  const first = await refundOrder(part.stores, part.id, {
    now, env, amount: 3_000, square: part.square,
  });

  assert.deepEqual(refunds(first), [["credit", 1_000], ["giftcard", 2_000]]);
  assert.deepEqual(await balances(part.stores),
    { credit: 1_000, giftCard: 2_000 });
  assert.deepEqual(part.calls.filter((c) => c[0] === "refund"), []);

  // A minute on, so it is a refund of its own.
  const second = await refundOrder(part.stores, part.id, {
    now: new Date(now.getTime() + 60_000), env, amount: 1_000,
    square: part.square,
  });

  assert.deepEqual(refunds(second), [["credit", 1_000],
    ["giftcard", 2_000], ["giftcard", 500], ["square", 500]]);
  assert.deepEqual(await balances(part.stores),
    { credit: 1_000, giftCard: 2_500 });
  assert.deepEqual(part.calls.filter((c) => c[0] === "refund"),
    [["refund", 500]]);
});

// Every script under assets/scripts.
const scripts = () => readdirSync(join(root, "assets/scripts"), {
  recursive: true,
}).filter((f) => /\.m?js$/.test(f))
  .map((f) => join(root, "assets/scripts", f));

const SPECIFIER = /(?:\bfrom|\bimport)\s*\(?\s*"(\.{1,2}\/[^"]+)"/g;

// Whether `entry`'s relative imports, followed through, reach `target`.
const reaches = (entry, target) => {
  const seen = new Set();
  const todo = [entry];

  while (todo.length && !seen.has(target)) {
    const file = todo.pop();

    if (seen.has(file)) continue;
    seen.add(file);

    const source = readFileSync(file, "utf8");

    todo.push(...[...source.matchAll(SPECIFIER)]
      .map(([, spec]) => resolve(dirname(file), spec)));
  }

  return seen.has(target);
};

test("12. One `paidWith`, shared by the order page and the account " +
  "page, names a gift card payment and a store credit payment, and says " +
  "nothing about a card for an order with no card payment (#732, " +
  "Credit and family orders read \"paid with Card\"). (2026-12-15: both " +
  "name themselves \"Credit\", criterion 7 of test/one-credit.test.mjs.)",
async () => {
  const shared = join(root, "assets/scripts/order/lib/paid-with.mjs");
  const { paidWith } = await import(
    "../assets/scripts/order/lib/paid-with.mjs"
  );

  assert.equal(paidWith({ via: "giftcard", method: "giftcard" }),
    "Credit");
  assert.equal(paidWith({ via: "credit", method: "credit" }),
    "Credit");
  assert.doesNotMatch(paidWith({ via: "family", method: "family" }),
    /card/i);
  // Card, wallet and Venmo payments read as they do today.
  assert.equal(paidWith({ via: "square", method: "card", brand: "VISA",
    last4: "4242" }), "Visa ending 4242");
  assert.equal(paidWith({ via: "square", method: "card",
    brand: "AMERICAN_EXPRESS", last4: "1005" }),
  "American Express ending 1005");
  assert.equal(paidWith({ via: "square", method: "card" }), "Card");
  assert.equal(paidWith({ via: "square", method: "applepay" }),
    "Apple Pay");
  assert.equal(paidWith({ via: "square", method: "googlepay" }),
    "Google Pay");
  assert.equal(paidWith({ via: "square", method: "cashapp" }),
    "Cash App Pay");
  assert.equal(paidWith({ via: "venmo", method: "venmo" }), "Venmo");

  // One copy: no other script declares one of its own, and both pages
  // reach this one.
  const copies = scripts().filter((f) =>
    /\b(?:const|let|var|function)\s+paidWith\b/
      .test(readFileSync(f, "utf8")));

  assert.deepEqual(copies.map((f) => relative(root, f)),
    [relative(root, shared)]);
  for (const page of ["order", "account"]) {
    assert.ok(reaches(join(root, `assets/scripts/${page}/main.js`), shared),
      `the ${page} page uses the shared paidWith`);
  }
});

// A message's lines, the HTML's with its tags taken out.
const linesOf = (message) => [
  ...message.text.split("\n"),
  ...message.html.replace(/<(?:br|\/(?:p|li|tr|div|h\d|table))\b[^>]*>/gi,
    "\n").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").split("\n"),
];

// "$25" and not "$250" or "$25.50".
const amount = (cents) => new RegExp(
  `${dollars(cents).replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}(?![\\d.])`
);

// One body's lines as its reader sees them: no marks, no bullets, no
// blank lines.
const shown = (lines) => lines
  .map((line) => line.replace(/\*\*/g, "").replace(/^\s*[-•]\s+/, "")
    .replace(/\s+/g, " ").trim())
  .filter(Boolean);
const bodies = (message) => [
  ["text", shown(message.text.split("\n"))],
  ["html", shown(linesOf({ text: "", html: message.html }))],
];

// The lines `want`, one after another, somewhere in `lines`.
const runs = (lines, want) => lines.some((_, i) =>
  want.every((line, j) => lines[i + j] === line));

// The email holds `want` as consecutive lines, in text and in HTML.
const holds = (what, message, want) => {
  for (const [body, lines] of bodies(message)) {
    assert.ok(runs(lines, want),
      `${what} (${body}) shows ${JSON.stringify(want)}:\n${
        lines.join("\n")}`);
  }
};

const claimsZero = (message) => linesOf(message).filter((line) =>
  amount(0).test(line)
    && /payment|paid|came through|received/i.test(line));

test("13. The order confirmation and the farm's order notice list each " +
  "balance used, and no email says a payment of $0 came through.",
async () => {
  const placed = async ({ owned, gift, claimedTotal, payment }) => {
    const { stores, cookie } = await account({ owned, gift });
    const { sent, mail } = mailbox();
    const { status, data } = await send(stores, fakeSquare().square, body({
      claimedTotal, use: BOTH, ...(payment ? { payment } : {}),
    }), { headers: cookie, mail });

    assert.equal(status, 200, JSON.stringify(data));

    const confirmation = sent.find((m) => m.to === EMAIL
      && /confirmed/i.test(m.subject));
    const notice = sent.find((m) => [m.to].flat().includes(FARM)
      && /^New order/.test(m.subject));

    assert.ok(confirmation, "the order confirmation was sent");
    assert.ok(notice, "the farm's order notice was sent");

    return { confirmation, notice };
  };
  // Each email's lines in the copy deck's words (2026-12-15, A6 and
  // A7): the confirmation's opening, then one row for both kinds,
  // "Credit" (2026-12-15, criterion 7 of test/one-credit.test.mjs; this
  // was a row per balance, gift card first). The notice's balances sit
  // above the total, store credit first, and its Paid line keeps the
  // record's order.

  // $20 by card, $25 of gift card money and $10 of store credit.
  const part = await placed({ owned: 1_000, gift: 2_500, claimedTotal: 2_000 });

  // (2026-12-16, P2: the total before the credit, the credit and what
  // was paid, in place of a lone "Credit: $35".)
  holds("confirmation", part.confirmation, [
    "Thanks, Pat. Your payment of $20 came through and your order is " +
      "confirmed.",
    "Order total: $55",
    "Credit: −$35",
    "Paid: $20",
  ]);
  holds("farm notice", part.notice, [
    "Store credit −$10", "Gift card −$25", "Total $20",
  ]);
  holds("farm notice", part.notice, [
    "Paid: $20 by Visa ending 4242, $25 from a gift card, and $10 from " +
      "store credit",
  ]);

  // Covered: $20 of store credit and $35 of gift card money, no money.
  const whole = await placed({
    owned: 2_000, gift: 5_000, claimedTotal: 0,
    payment: { method: "credit" },
  });

  holds("confirmation", whole.confirmation, [
    "Thanks, Pat. Your order is confirmed.",
    "Your credit covers this order: $55, nothing to pay.",
    "Order total: $55",
    "Credit: −$55",
  ]);
  for (const [body, lines] of bodies(whole.confirmation)) {
    assert.ok(!lines.some((line) => /^Paid:/.test(line)),
      `covered whole, no Paid line (${body})`);
  }
  holds("farm notice", whole.notice, [
    "Store credit −$20", "Gift card −$35", "Total $0",
  ]);
  holds("farm notice", whole.notice, [
    "Paid: $35 from a gift card and $20 from store credit",
  ]);
  for (const [what, message] of Object.entries(whole)) {
    assert.deepEqual(claimsZero(message), [], `${what}: a payment of $0`);
  }
});

// The grant email in the copy deck's words (2026-12-15, A5): its
// subject, and a farm grant's `from` beside the sentence it prints.
// The four keys are `CREDIT_REASONS`, and "text" is the farm's own.
// (2026-12-15: the customer reads "credit", criterion 1 of
// test/one-credit.test.mjs. These said "store credit".)
const GRANTED = "We added credit to your account";
const FARM_GRANTS = [
  [{ kind: "farm", reason: "late" },
    "It's our thanks for your patience with a late order."],
  [{ kind: "farm", reason: "mistake" },
    "We made a mistake with your order, and this is our way of making " +
      "it right."],
  [{ kind: "farm", reason: "short" },
    "Something was missing from your order, and this makes up for it."],
  [{ kind: "farm", reason: "thanks" },
    "It's our thanks for being a customer."],
  [{ kind: "farm", reason: "text", text: "Thanks for the eggs." },
    "Thanks for the eggs."],
];

test("14. A store credit grant sends its account one email that states " +
  "the amount. A grant already told sends none. (2026-12-15: store " +
  "credit never expires, so the email names no expiry.)",
async () => {
  const { tellGrants } = await import(
    "../netlify/functions/lib/credit-notice.mjs"
  );
  const stores = testStores();
  const { sent, mail } = mailbox();

  await credit.grantCredit(stores, EMAIL, {
    amount: 1_200, from: HOST, now, timeZone: TZ,
  });
  // Gift card money never gets this email.
  await credit.grantGiftCard(stores, EMAIL, {
    amount: 2_500, card: CARD, now,
  });

  assert.equal(await tellGrants(stores, EMAIL, { now, mail }), 1);
  assert.equal(sent.length, 1);

  const [message] = sent;

  assert.deepEqual([message.to].flat(), [EMAIL]);
  assert.equal(message.subject, GRANTED);
  holds("grant email", message, [
    "Orders in The Village Family Fitness earned you $12 in credit.",
  ]);

  // A grant from the farm opens on its reason, by key or typed.
  for (const [from, why] of FARM_GRANTS) {
    const own = testStores();
    const farm = mailbox();

    await credit.grantCredit(own, EMAIL, {
      amount: 1_000, from, now, timeZone: TZ,
    });
    assert.equal(await tellGrants(own, EMAIL, { now, mail: farm.mail }), 1);
    assert.equal(farm.sent.length, 1, JSON.stringify(from));
    holds(JSON.stringify(from), farm.sent[0], [
      `We added $10 in credit to your account. ${why}`,
    ]);
  }

  const { entries } = await credit.getLedger(stores, EMAIL);
  const told = (id) => entries.find((e) => e.id === id).toldAt;

  assert.ok(told(`${HOST.group}/${HOST.round}/${HOST.kind}`));
  assert.equal(told(`giftcard/${CARD}`), undefined);

  // Told already: nothing more.
  assert.equal(await tellGrants(stores, EMAIL, { now, mail }), 0);
  assert.equal(sent.length, 1);
});

// The JSON lines a run printed.
const jsonLines = (output) => output.split("\n")
  .filter((l) => l.trim().startsWith("{"))
  .map((l) => {
    try {
      return JSON.parse(l);
    } catch {
      return null;
    }
  })
  .filter(Boolean);

const GRANTEE = "patricia@example.com";
const REASON_KEYS = ["late", "mistake", "short", "thanks"];

// One run of `bin/nff credit grant GRANTEE ...args`: its exit, its
// output, its `credit.grant` log lines and the mail it wrote to the
// account. Its stores are memory's, gone when it exits: the grant is
// read from its log line and its email.
const grantBy = (args) => {
  const outbox = mkdtempSync(join(tmpdir(), "nff-credit-grant-"));

  try {
    const run = spawnSync(process.execPath, [
      join(root, "bin/nff"), "credit", "grant", GRANTEE, ...args,
    ], {
      cwd: root, encoding: "utf8", timeout: 60_000,
      env: { PATH: process.env.PATH, MAIL_DRIVER: "file", MAIL_OUT: outbox },
    });
    const output = `${run.stdout}${run.stderr}`;

    return {
      status: run.status, output,
      logged: jsonLines(output).filter((l) => l.event === "credit.grant"),
      mails: readdirSync(outbox).filter((f) => f.endsWith(".txt"))
        .map((f) => readFileSync(join(outbox, f), "utf8"))
        .filter((m) => m.startsWith(`To: ${GRANTEE}\n`)),
    };
  } finally {
    rmSync(outbox, { recursive: true, force: true });
  }
};

test("15. `bin/nff credit grant` adds a store credit grant, logs it, " +
  "and sends that email. (2026-12-15: store credit never expires, so " +
  "the grant has no year-end expiry.)", () => {
  // A reason by key (2026-12-15): `--reason late`.
  const keyed = grantBy(["--amount", "12", "--reason", "late"]);

  assert.equal(keyed.status, 0, keyed.output);

  // The log line: the event, the amount, the address masked.
  assert.equal(keyed.logged.length, 1, keyed.output);
  assert.equal(keyed.logged[0].amount, 1_200);
  assert.ok(JSON.stringify(keyed.logged[0]).includes(maskEmail(GRANTEE)));
  assert.ok(!JSON.stringify(keyed.logged[0]).includes(GRANTEE));

  // The email: one, to the account, with the amount and the key's
  // sentence.
  assert.equal(keyed.mails.length, 1, keyed.output);
  assert.match(keyed.mails[0], amount(1_200));
  assert.ok(runs(shown(keyed.mails[0].split("\n")), [
    "We added $12 in credit to your account. It's our thanks " +
      "for your patience with a late order.",
  ]), keyed.mails[0]);

  // The farm's own sentence in its place.
  const typed = grantBy([
    "--amount", "12", "--reason-text", "Thanks for the eggs.",
  ]);

  assert.equal(typed.status, 0, typed.output);
  assert.equal(typed.logged.length, 1, typed.output);
  assert.equal(typed.mails.length, 1, typed.output);
  assert.ok(runs(shown(typed.mails[0].split("\n")), [
    "We added $12 in credit to your account. Thanks for the eggs.",
  ]), typed.mails[0]);

  // An unknown key is refused with the keys listed, and a grant with
  // no reason is refused. Neither grants, logs or sends.
  const unknown = grantBy(["--amount", "12", "--reason", "eggs"]);
  const none = grantBy(["--amount", "12"]);

  for (const key of REASON_KEYS) {
    assert.ok(unknown.output.includes(key), unknown.output);
  }
  for (const refused of [unknown, none]) {
    assert.notEqual(refused.status, 0, refused.output);
    assert.equal(refused.logged.length, 0, refused.output);
    assert.equal(refused.mails.length, 0, refused.output);
  }
});

// Criteria 16 to 20 came from the security and QA reviews of the
// built step (2026-12-15), and are written from their words alone.

// A Venmo checkout the customer approved: our PayPal module's
// interface, as the other Venmo tests fake it, noting each capture.
const fakePayPal = () => {
  const captures = [];
  let created = 0;
  const paypal = {
    createOrder: async (order) => {
      created = order.totals.total;

      return { paypalOrderId: "PPO-1" };
    },
    getOrder: async () => ({
      status: "APPROVED", updatedAt: now.toISOString(), capture: null,
    }),
    captureOrder: async (id) => {
      captures.push(id);

      return {
        paypalOrderId: id, paypalCaptureId: `CAP-${captures.length}`,
        status: "COMPLETED", amount: created,
        payer: { email: null, name: "Pat" },
      };
    },
  };

  return { paypal, captures };
};

const quietMail = async () => ({ id: "m", driver: "test" });

// One jobs run at `at`, the real time with it.
const jobsAt = (run, at, mail = quietMail) => runJobs(run.stores, {
  env, mail, square: run.square, paypal: run.paypal, now: at, realNow: at,
});

const paidBy = (order, kind) => paymentsOf(order)
  .filter((p) => p.via === kind).reduce((s, p) => s + p.amount, 0);

// What a jobs run could change: each order's status and payments,
// what PayPal captured, and what is left of the kind.
const standing = async (run) => ({
  orders: (await allOrders(run.stores))
    .map((o) => [o.id, o.status, viaAmounts(paymentsOf(o))])
    .sort((a, b) => (a[0] < b[0] ? -1 : 1)),
  captured: run.captures.length,
  left: await credit.creditBalance(run.stores, EMAIL, now, run.kind),
});

// Across every order recorded, the kind paid out is no more than the
// ledger gave up, and each order's share is held against it.
const paysOnce = async (run) => {
  const ledger = await credit.getLedger(run.stores, EMAIL);
  const orders = await allOrders(run.stores);
  const paid = orders.reduce((s, o) => s + paidBy(o, run.kind), 0);
  const gaveUp = run.granted - credit.balanceOf(ledger, now, run.kind);

  assert.ok(paid <= gaveUp, `${paid} paid by ${run.kind}, ${gaveUp} given`);
  for (const o of orders) {
    assert.ok(credit.heldBy(ledger, o.id, run.kind) >= paidBy(o, run.kind),
      `${o.id} holds what it says ${run.kind} paid`);
  }
};

// $55 of products: $30 of the balance and $25 by Venmo, then the same
// $30 on a card order before the Venmo payment is captured.
const BALANCE = 3_000;
const DUE = 2_500;
const PAGE = "the page";
const JOBS = "the jobs";
const LATER = new Date(now.getTime() + 3 * PAGE_GRACE);
const LATEST = new Date(now.getTime() + 6 * PAGE_GRACE);

const venmoThenCard = async ({ kind, grant, use }) => {
  const { stores, cookie } = await account(grant);
  const { square } = fakeSquare();
  const { paypal, captures } = fakePayPal();
  const opts = { headers: cookie, paypal };
  const started = await send(stores, square, body({
    claimedTotal: DUE, use, payment: { method: "venmo", stage: "create" },
  }), opts);

  assert.equal(started.status, 200, JSON.stringify(started.data));

  const second = await send(stores, square, body({
    idempotencyKey: KEYS[1], claimedTotal: DUE, use,
  }), opts);

  return {
    stores, square, paypal, captures, opts, kind, use, granted: BALANCE,
    venmo: started.data, second,
  };
};

// The Venmo payment captured by the page, -> its answer, or by the
// jobs once the page's grace has passed, -> null.
const capture = async (run, by) => {
  if (by === JOBS) {
    await jobsAt(run, LATER);

    return null;
  }

  return send(run.stores, run.square, body({
    claimedTotal: DUE, use: run.use, payment: {
      method: "venmo", stage: "capture",
      paypalOrderId: run.venmo.paypalOrderId,
    },
  }), run.opts);
};

// The balance went to the card order: Venmo takes nothing, no other
// order is paid by the balance, and the page says the balance changed.
const venmoRefused = async (run, answer) => {
  const others = (await allOrders(run.stores)).filter((o) =>
    o.id !== run.second.data.orderId && paidBy(o, run.kind) > 0);
  const venmo = await getOrder(run.stores, run.venmo.orderId);

  assert.deepEqual(run.captures, [], "nothing captured from Venmo");
  assert.deepEqual(others.map((o) => o.id), [],
    "no other order paid by the balance");
  assert.notEqual(venmo && venmo.status, "paid", "the Venmo order unpaid");
  if (answer) {
    assert.equal(answer.status, 422, JSON.stringify(answer.data));
    assert.match(Object.values(answer.data.errors || {}).join(" "),
      /changed since this page loaded/);
  }
};

const SPENDS = [
  { what: "store credit", kind: "credit", grant: { owned: BALANCE },
    use: { credit: true } },
  { what: "gift card money", kind: "giftcard", grant: { gift: BALANCE },
    use: { giftCard: true } },
];

describe("16. A balance pays once. When a balance chosen on a Venmo " +
  "order is no longer on the ledger at capture, by the page or by the " +
  "jobs, nothing is captured from Venmo, no order is recorded as paid " +
  "by that balance, the checkout is ended so the jobs never capture it " +
  "later, and the page's answer says the balance changed. Across every " +
  "order recorded, the balance paid out is never more than the ledger " +
  "gave up.", () => {
  const cases = SPENDS.flatMap((spend) => [PAGE, JOBS]
    .map((by) => ({ ...spend, by })));

  for (const { what, by, ...spend } of cases) {
    test(`${what}, captured by ${by}`, async () => {
      const run = await venmoThenCard(spend);
      const answer = await capture(run, by);
      const second = run.second.status === 200
        && await getOrder(run.stores, run.second.data.orderId);

      // Held from the start, the card order is refused the balance and
      // the Venmo order may complete with it: it still pays once.
      if (second && paidBy(second, run.kind) > 0) {
        await venmoRefused(run, answer);
      }

      const before = await standing(run);

      await jobsAt(run, LATEST);
      assert.deepEqual(await standing(run), before,
        "a later jobs run changes nothing");
      await paysOnce(run);
    });
  }
});

test("17. `bin/nff credit grant --reason` takes only a reason the farm " +
  "defined: any other word, `constructor`, `toString` and `__proto__` " +
  "among them, is refused before anything is granted or sent.", () => {
  for (const word of ["constructor", "toString", "__proto__",
    "hasOwnProperty", "valueOf", "eggs"]) {
    const refused = grantBy(["--amount", "12", "--reason", word]);

    assert.notEqual(refused.status, 0, `${word}: ${refused.output}`);
    assert.equal(refused.logged.length, 0, `${word}: ${refused.output}`);
    assert.equal(refused.mails.length, 0, `${word}: ${refused.output}`);
  }
});

// Square takes an idempotency key of 45 characters at most.
const SQUARE_KEY_MAX = 45;
const SQUARE_ENV = {
  SQUARE_ACCESS_TOKEN: "tok", SQUARE_LOCATION_ID: "LOC",
  SQUARE_ENV: "sandbox",
};

// Our Square module's refunds made by the real code, against a fetch
// that notes each request's idempotency key and answers with Square's
// recorded refund. The rest of the module is faked as above.
const keyedSquare = () => {
  const keys = [];
  const fetchImpl = async (url, init) => {
    keys.push(JSON.parse(init.body).idempotency_key);

    return reply("square", "refund-create");
  };
  const square = {
    ...fakeSquare().square,
    refundPayment: (args) => refundPayment(args, {
      env: SQUARE_ENV, fetchImpl,
    }),
    createChangeOrder: async () => ({ squareOrderId: "SQC" }),
    updateFulfillment: async () => ({}),
    cancelFulfillment: async () => ({}),
  };

  return { square, keys };
};

// A $55 card order, paid, under the site's own order id.
const cardOrder = async (square, key = KEYS[0]) => {
  const { stores, cookie } = await account();
  const placed = await send(stores, square, body({ idempotencyKey: key }),
    { headers: cookie });

  assert.equal(placed.status, 200, JSON.stringify(placed.data));

  return { stores, id: placed.data.orderId };
};

test("18. Every idempotency key the site sends Square is at most 45 " +
  "characters: a refund's, a second refund's in the same instant, a " +
  "cancel's, and the refund Change items makes, for the longest order " +
  "id the site makes. Two refunds of one payment in the same instant " +
  "still get different keys.", async () => {
  const { square, keys } = keyedSquare();
  const placed = await cardOrder(square);
  const quiet = { now, env, square, mail: quietMail };

  // Two refunds at one instant, then the cancel of the rest.
  await refundOrder(placed.stores, placed.id, { ...quiet, amount: 500 });
  await refundOrder(placed.stores, placed.id, { ...quiet, amount: 500 });
  await cancelOrder(placed.stores, placed.id, quiet);

  // Change items: one of the two taken off, the difference refunded.
  const changed = await cardOrder(square, KEYS[2]);
  const customer = { email: EMAIL, name: "Pat Example" };
  const change = { idempotencyKey: KEYS[1], lines: [{ sku: SKU, qty: 1 }] };
  const asked = await editOrder(changed.stores, customer, changed.id,
    change, quiet);
  const done = asked.ok ? asked : await editOrder(changed.stores, customer,
    changed.id, { ...change, claimedTotal: asked.totals.total }, quiet);

  assert.equal(done.ok, true, JSON.stringify(done.errors));
  assert.equal(keys.length, 4, JSON.stringify(keys));
  for (const key of keys) {
    assert.ok(key.length <= SQUARE_KEY_MAX, `${key}: ${key.length}`);
  }
  assert.notEqual(keys[0], keys[1], "two refunds at one instant");
});

// [what, the first submission's boxes, the retry's]. $10 of store
// credit and $25 of gift card money on $55 of products.
const RETRIES = [
  ["store credit unchecked", BOTH, { giftCard: true }],
  ["gift card money unchecked", BOTH, { credit: true }],
  ["both unchecked", BOTH, undefined],
  ["gift card money checked", { credit: true }, BOTH],
];
const HELD = { credit: 1_000, giftCard: 2_500 };
const dueWith = (use = {}) => 5_500 - (use.credit ? HELD.credit : 0)
  - (use.giftCard ? HELD.giftCard : 0);

// A first submission that timed out, ended, then its retry under the
// same key with the boxes changed: the ledger agrees with the order.
const retriedWithChange = async ([what, first, retry]) => {
  const { stores, cookie } = await account({
    owned: HELD.credit, gift: HELD.giftCard,
  });
  const { square, state } = fakeSquare("timeout");
  const timedOut = await send(stores, square, body({
    claimedTotal: dueWith(first), use: first,
  }), { headers: cookie });

  assert.equal(timedOut.status, 503, `${what}: the first times out`);
  state.fault = null;

  const again = await send(stores, square, body({
    attempt: 2, claimedTotal: dueWith(retry), use: retry,
  }), { headers: cookie });

  assert.equal(again.status, 200, `${what}: ${JSON.stringify(again.data)}`);

  const order = await getOrder(stores, again.data.orderId);
  const shown = { credit: paidBy(order, "credit"),
    giftCard: paidBy(order, "giftcard") };
  const back = {
    credit: HELD.credit - shown.credit,
    giftCard: HELD.giftCard - shown.giftCard,
  };

  assert.deepEqual(await held(stores, order.id), shown, `${what}: held`);
  assert.deepEqual(await balances(stores), back, `${what}: back`);
  // Still so once the jobs' sweep of stranded holds has run.
  await credit.sweepStrandedCredit(stores, {
    now: new Date(now.getTime() + 2 * 86_400_000),
  });
  assert.deepEqual(await held(stores, order.id), shown, `${what}: swept`);
};

test("19. A retry with a different choice leaves the ledger agreeing " +
  "with the order. When a submission is sent again under the same key " +
  "with a balance box changed, what the recorded order does not show as " +
  "paid by a balance is back on the ledger, for each kind and for both, " +
  "and what it does show is spent once.", async () => {
  for (const retry of RETRIES) await retriedWithChange(retry);
});

// A buying group's rounds, as the jobs close them: $400 of real money
// in the round of November 22 earns its host $40 of store credit, kept
// and settled when the round of December 6 closes.
const HOST_EMAIL = "host@example.com";
const OLD_EMAIL = "old@example.com";
const roundOrder = (id, email, cents, round) => ({
  id, status: "paid", submittedAt: "2026-11-01T12:00:00.000Z",
  customer: { email, name: "Pat" },
  lines: [{ sku: SKU, label: "Whole", qty: 1, unitPrice: cents / 100,
    lineTotal: cents / 100 }],
  totals: { total: cents },
  payments: [{ amount: cents, via: "square" }],
  refunds: [],
  group: { key: "vff", round, viaCode: true },
});
const SETTLES = ny("2026-12-07", 1);

// The rounds worked as the jobs work them, at `at`, and nothing else
// the jobs do: the settlement on its own.
const settle = (run, at, mail) => workRounds(run.stores, {
  now: at, terms: siteTerms, env, mail, square: run.square,
});

// A round's world: its orders, the host on record, the first round
// closed by the rounds alone, with `mail` recording, and a grant from
// before this change on another account, stored as it was then, with
// no `toldAt` field.
const rounds = async (mail) => {
  const stores = testStores();

  await saveOrder(stores, roundOrder("NFF-2611-RDONE1", "a@example.com",
    40_000, "2026-11-22"), ny("2026-11-01"));
  await saveOrder(stores, roundOrder("NFF-2612-RDTWO1", "b@example.com",
    5_000, "2026-12-06"), ny("2026-11-01"));
  await setGroupHost(stores, "vff", HOST_EMAIL);
  await credit.grantCredit(stores, OLD_EMAIL, {
    amount: 1_500, from: HOST, now, timeZone: TZ,
  });

  const ledger = await credit.getLedger(stores, OLD_EMAIL);

  await stores.customers.set(credit.creditKey(OLD_EMAIL), {
    ...ledger,
    entries: ledger.entries.map((entry) => Object.fromEntries(
      Object.entries(entry).filter(([field]) => field !== "toldAt"))),
  });

  const run = { stores, square: fakeSquare().square, paypal: null };

  await settle(run, ny("2026-11-23", 1), mail);

  return run;
};

// The old grant never told and never marked told.
const oldUntold = async (run, box, when) => {
  const { entries } = await credit.getLedger(run.stores, OLD_EMAIL);

  assert.deepEqual(box.toldTo(OLD_EMAIL), [], `${when}: the old grant mailed`);
  assert.ok(entries.every((entry) => !entry.toldAt),
    `${when}: the old grant marked told`);
};

// A mailbox for the jobs, which can refuse to send.
const jobsMail = () => {
  const sent = [];
  const state = { down: false };
  const mail = async (m) => {
    if (state.down) throw new Error("Resend is down");
    sent.push(m);

    return { id: `m${sent.length}`, driver: "test" };
  };
  const toldTo = (email) => sent.filter((m) =>
    [m.to].flat().includes(email) && m.subject === GRANTED);

  return { mail, state, toldTo };
};

test("20. Store credit granted when a round settles is told to its " +
  "customer once, with its amount, by the settlement itself or by the " +
  "next jobs run when the send failed. A " +
  "grant made before this change, which has no `toldAt` field at all, " +
  "is never emailed.", async () => {
  const told = (message) => holds("settlement", message, [
    "Orders in The Village Family Fitness earned you $40 in credit.",
  ]);

  const hour = (n) => new Date(SETTLES.getTime() + n * 3_600_000);

  // Told by the settlement itself, before any jobs run, then once.
  const box = jobsMail();
  const sent = await rounds(box.mail);

  await settle(sent, SETTLES, box.mail);
  assert.equal(await credit.creditBalance(sent.stores, HOST_EMAIL, SETTLES),
    4_000, "the round settled");
  assert.equal(box.toldTo(HOST_EMAIL).length, 1, "told at the settlement");
  told(box.toldTo(HOST_EMAIL)[0]);
  await oldUntold(sent, box, "at the settlement");
  await jobsAt(sent, hour(1), box.mail);
  assert.equal(box.toldTo(HOST_EMAIL).length, 1, "told once");
  await oldUntold(sent, box, "after a jobs run");

  // The settlement's send failed: told by the next jobs run, once.
  const later = jobsMail();
  const failed = await rounds(later.mail);

  later.state.down = true;
  await settle(failed, SETTLES, later.mail);
  later.state.down = false;
  await jobsAt(failed, hour(1), later.mail);
  assert.equal(later.toldTo(HOST_EMAIL).length, 1, "told by the next run");
  told(later.toldTo(HOST_EMAIL)[0]);
  await jobsAt(failed, hour(2), later.mail);
  assert.equal(later.toldTo(HOST_EMAIL).length, 1, "told once");
  await oldUntold(failed, later, "after the jobs");
});

// The cards a held-open Square sees: one that pays and one that is
// declined, each at once or held until the test lets it go.
const CARDS = {
  pays: "cnon:pays", declined: "cnon:declined",
  slowPays: "cnon:slow-pays", slowDeclined: "cnon:slow-declined",
};

// Square with its answer to a slow card held open: `reached` settles
// when a slow card's payment is asked for, and `release` lets it
// answer.
const heldOpenSquare = () => {
  const { square } = fakeSquare();
  const gate = {};
  const opened = new Promise((resolve) => { gate.release = resolve; });
  const reached = new Promise((resolve) => { gate.reach = resolve; });
  const answer = async (args) => {
    const { sourceId } = args.source || {};

    if ([CARDS.slowPays, CARDS.slowDeclined].includes(sourceId)) {
      gate.reach();
      await opened;
    }
    if ([CARDS.declined, CARDS.slowDeclined].includes(sourceId)) {
      throw FAULTS.declined();
    }

    return square.createPayment(args);
  };

  return {
    square: { ...square, createPayment: answer }, reached,
    release: gate.release,
  };
};

// Lets an attempt run for a moment and no longer: one that waits
// behind another attempt is left waiting, not awaited.
const aMoment = (pending) => Promise.race([
  pending, new Promise((resolve) => { setTimeout(resolve, 200); }),
]);

// The answers the page acts on for an attempt: paid, declined, the
// balance changed, a submission in progress, busy or try again.
const HANDLED = [200, 402, 409, 422, 429, 503];

// One attempt of a $55 submission: `use` the boxes ticked, `card`
// the card, `key` and `attempt` the submission's.
const attemptOf = (world, { key = KEYS[0], attempt = 1, use, card }) =>
  send(world.stores, world.square, body({
    idempotencyKey: key, attempt, use, claimedTotal: use ? DUE : 5_500,
    payment: { method: "card", sourceId: card },
  }), { headers: world.cookie });

// $30 of the kind on the account and Square held open.
const overlapWorld = async ({ grant }) => ({
  ...await account(grant), ...heldOpenSquare(),
});

// Attempt 1 holds the balance and waits on Square. Attempt 2, same
// key, no box ticked and a declined card, runs meanwhile, and an
// order under another key asks for the same balance. Then attempt 1's
// payment lands.
const retryWhileWaiting = async (world, use) => {
  const first = attemptOf(world, { use, card: CARDS.slowPays });

  await Promise.race([world.reached, first]);

  const second = attemptOf(world, { attempt: 2, card: CARDS.declined });

  await aMoment(second);

  const other = attemptOf(world, { key: KEYS[2], use, card: CARDS.pays });

  await aMoment(other);
  world.release();

  return Promise.all([first, second, other]);
};

// Attempt 1, a card declined late, waits on Square. Attempt 2, same
// key and boxes, pays. Then attempt 1's decline lands.
const declineAfterPaid = async (world, use) => {
  const first = attemptOf(world, { use, card: CARDS.slowDeclined });

  await Promise.race([world.reached, first]);

  const second = attemptOf(world, { attempt: 2, use, card: CARDS.pays });

  await aMoment(second);
  world.release();

  return Promise.all([first, second]);
};

const OVERLAPS = [
  ["a retry with no balance while the first waits on Square",
    retryWhileWaiting],
  ["a decline that lands after another attempt paid", declineAfterPaid],
];

describe("21. Attempts under one key cannot undo each other. However " +
  "two or more attempts of one submission overlap (a retry while the " +
  "first still waits on Square, a decline that lands after another " +
  "attempt paid, a retry with a different choice of balances or a " +
  "different card), an order is never recorded as paid by a balance " +
  "the ledger does not hold for it, a balance held for a recorded order " +
  "is never released except by a refund or a cancel, and across every " +
  "order recorded the balance paid out is never more than the ledger " +
  "gave up.", () => {
  const cases = SPENDS.flatMap((spend) => OVERLAPS
    .map(([how, overlap]) => ({ ...spend, how, overlap })));

  for (const { what, how, overlap, ...spend } of cases) {
    test(`${what}: ${how}`, async () => {
      const world = await overlapWorld(spend);
      const answers = await overlap(world, spend.use);

      for (const { status, data } of answers) {
        assert.ok(HANDLED.includes(status), `${status}: ${
          JSON.stringify(data)}`);
      }
      await paysOnce({ ...world, kind: spend.kind, granted: BALANCE });
    });
  }

  // Criterion 19's own case beside them: the first attempt ended
  // before the retry with a box changed.
  test("a retry with a box changed after the first ended", async () => {
    for (const retry of RETRIES) await retriedWithChange(retry);
  });
});

// Who sends the retry of a submission whose first try held Pat's
// balances: nobody signed in, with the group's code, or Sam, another
// member with no balance of her own, asking for both.
const SAM = "sam@example.com";
const RETRIERS = [
  ["no session", async () => ({
    headers: {}, extra: { groupCode: "GYM-2026" },
  })],
  ["another customer's session", async (stores) => {
    await joinGroup(stores, SAM, "vff", { now });

    const session = await createSession(stores, SAM, { now });

    return {
      headers: { cookie: `nff_session=${session.id}` }, extra: { use: BOTH },
    };
  }],
];

// The ledger after a recorded retry: what the order shows paid by a
// balance is held for it, and the rest of Pat's is back.
const ledgerAgrees = async (stores, id, what) => {
  const order = await getOrder(stores, id);
  const shown = { credit: paidBy(order, "credit"),
    giftCard: paidBy(order, "giftcard") };

  assert.deepEqual(await held(stores, id), shown, `${what}: held`);
  assert.deepEqual(await balances(stores), {
    credit: HELD.credit - shown.credit,
    giftCard: HELD.giftCard - shown.giftCard,
  }, `${what}: back`);

  return shown;
};

test("22. Whoever sends the retry, the ledger agrees with the order. " +
  "When a submission whose first try held balances is sent again under " +
  "the same key with no session, or with another customer's session, " +
  "the order recorded shows no balance it did not take, and what the " +
  "first try held is back on the first customer's ledger. Another " +
  "customer's session never spends or sees the first customer's " +
  "balance.", async () => {
  for (const [what, retrier] of RETRIERS) {
    const { stores, cookie } = await account({
      owned: HELD.credit, gift: HELD.giftCard,
    });
    const { square, state } = fakeSquare("timeout");
    const first = await send(stores, square, body({
      claimedTotal: dueWith(BOTH), use: BOTH,
    }), { headers: cookie });

    assert.equal(first.status, 503, `${what}: the first times out`);
    state.fault = null;

    const { headers, extra } = await retrier(stores);
    const again = await send(stores, square, body({
      attempt: 2, claimedTotal: 5_500, ...extra,
    }), { headers });
    const seen = again.data.totals || {};

    assert.ok(HANDLED.includes(again.status), `${what}: ${again.status}`);
    // Neither retrier is shown or given Pat's balance.
    assert.ok(!seen.credit && !seen.giftCard, `${what}: Pat's balance seen`);
    assert.equal(await credit.creditBalance(stores, SAM, now), 0);
    if (again.status === 200) {
      assert.deepEqual(await ledgerAgrees(stores, again.data.orderId, what),
        { credit: 0, giftCard: 0 }, `${what}: a balance it did not take`);
    } else {
      // Refused: nothing recorded, and the hold goes back with the
      // sweep of holds no order took.
      await credit.sweepStrandedCredit(stores, {
        now: new Date(now.getTime() + 2 * 86_400_000),
      });
      assert.deepEqual(await balances(stores), HELD, `${what}: back`);
    }
  }
});
