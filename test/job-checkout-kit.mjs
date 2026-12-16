/* eslint-disable camelcase -- Square names its fields its way */

// The world of the checkout job's criteria tests (docs/resumable-jobs.md,
// "Checkout", phase 5): orders posted to POST /api/orders as the page
// posts them, the recorded fake Square and PayPal
// (lib/fake-square.mjs, lib/fake-paypal.mjs), an account with gift card
// money, the jobs run and the farm's `jobs` commands, and what a test
// reads back: the answer as sent, the job's record, the ledger, the
// charges the fake holds.
//
// Seams assumed beyond the design's words, each named where it is used:
//
// - the job's record is `job/checkout/<idempotency key>` in the jobs
//   store, as The record has it for any job;
// - a request runs the job on the real clock (no `clock` option is
//   passed to the handler), so a test ages a record by moving its
//   claim's `until` and its `updatedAt` back (`lapse`);
// - the jobs run reaches Square and PayPal through `runJobs`'s own
//   `square` and `paypal` options, as `rescueCheckout` does today.

import assert from "node:assert/strict";

import { instant } from "../assets/scripts/order/lib/zoned.mjs";
import { handle } from "../netlify/functions/orders.mjs";
import { addressHash } from "../netlify/functions/lib/address-key.mjs";
import { createSession } from "../netlify/functions/lib/auth.mjs";
import { attemptKey } from "../netlify/functions/lib/checkout.mjs";
import {
  CREDIT, GIFT_CARD, getLedger, grantGiftCard, heldBy, leftOf,
} from "../netlify/functions/lib/credit.mjs";
import { fakeId, recordedWhere } from "../netlify/functions/lib/fake.mjs";
import { orderOf } from "../netlify/functions/lib/paypal-shapes.mjs";
import { scheduleFor } from "../bin/dev-schedule.mjs";
import * as fakePaypal from "../netlify/functions/lib/fake-paypal.mjs";
import * as fakeSquare from "../netlify/functions/lib/fake-square.mjs";
import { runJobs } from "../netlify/functions/lib/jobs.mjs";
import { getPass, issuePass } from "../netlify/functions/lib/passes.mjs";
import { addPerk } from "../netlify/functions/lib/perks.mjs";
import { getOrder } from "../netlify/functions/lib/records.mjs";
import * as realSquare from "../netlify/functions/lib/square.mjs";
import { getCounts, setCount } from "../netlify/functions/lib/stock.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";
import { jobsCommand } from "../bin/jobs.mjs";
import { faultyStore, mailbox } from "./job-kit.mjs";
import { body as recordedBody } from "./recorded.mjs";
import { MORNING, SCHEDULE } from "./schedule-fixture.mjs";

export const TZ = "America/New_York";
// Tuesday 6 October 2026, 9:00 AM, the business clock of every request.
export const NOW = instant("2026-10-06", 9, 0, TZ);
export const SECOND = 1_000;
export const MINUTE = 60 * SECOND;
export const DAY = 24 * 60 * MINUTE;
export const PAGE_GRACE = 10 * MINUTE;
export const PAT = "pat@example.com";
export const LEE = "lee@example.com";
export const SKU = "NFF-CHK-WHL-35-39";
export const STOCK = 20;
export const ENV = {
  FARM_NOTIFICATIONS_EMAIL: "farm@example.com",
  DEV_NOTIFICATIONS_EMAIL: "dev@example.com",
  URL: "https://x",
  PICKUP_SCHEDULE: SCHEDULE,
  SQUARE_ENV: "fake",
  PAYPAL_ENV: "fake",
  SITE_CONTEXT: "dev",
};

// A submission's idempotency key, a UUID, one per case.
export const keyOf = (n) => `00000000-0000-4000-8000-${String(n)
  .padStart(12, "0")}`;

export const CARD = { method: "card", sourceId: "cnon:card-nonce-ok" };
export const DECLINED = { method: "card", sourceId: "fake:CARD_DECLINED" };
export const WALLET = { method: "applepay", sourceId: "cnon:card-nonce-ok" };
export const CASH_APP = { method: "cashapp", sourceId: "cnon:card-nonce-ok" };
export const COVERED = { method: "credit" };
export const VENMO = { method: "venmo", stage: "create" };
export const captureOf = (paypalOrderId) => ({
  method: "venmo", stage: "capture", paypalOrderId,
});

export const PICKUP = {
  method: "onfarm", date: "2026-10-07", onfarm: { window: MORNING },
};
export const DELIVERY = {
  method: "delivery", date: "2026-10-08",
  delivery: {
    address1: "1 Main St", town: "Foster", zip: "02825", cooler: "Porch",
  },
};

// An order as the page posts it: `qty` chickens at $30.
export const order = (key, {
  qty = 1, claimedTotal = 3_000, payment = CARD, attempt = 1,
  fulfilment = PICKUP, email = PAT, ...rest
} = {}) => ({
  idempotencyKey: key,
  attempt,
  customer: {
    firstName: "Pat", lastName: "Example", email,
    phone: "401-555-0100", contact: "call",
  },
  lines: [{ sku: SKU, qty }],
  fulfilment,
  claimedTotal,
  payment,
  ...rest,
});

// The orders Square was asked to make, by our order id, and every
// PayPal capture asked for, so a test can count charges.
const spies = (w) => {
  const findPaid = (placed, options = {}) => realSquare.findPaid(placed, {
    env: SANDBOX, fetchImpl: searched(w), deadline: options.deadline,
    now: options.now,
  });

  return {
    square: {
      ...fakeSquare,
      createOrder: async (placed, key, options) => {
        const made = await fakeSquare.createOrder(placed, key, options);

        w.made.set(made.squareOrderId, placed.id);

        return made;
      },
      findPaid,
    },
    paypal: {
      ...fakePaypal,
      captureOrder: async (paypalOrderId, ...rest) => {
        w.captures.push(paypalOrderId);

        return fakePaypal.captureOrder(paypalOrderId, ...rest);
      },
    },
  };
};

// Square's search for a paid order (lib/square.mjs findPaid), answered
// from the recordings with what the fake holds put in: each order the
// fake was asked to make, under our order id, with its payments, and
// each payment as Square reads it back. No answer is written by hand.
const SANDBOX = {
  SQUARE_ENV: "sandbox", SQUARE_ACCESS_TOKEN: "test-only-token",
  SQUARE_LOCATION_ID: "LOCATION_ID_1",
};

const reply = (status, data) => new Response(JSON.stringify(data), {
  status, headers: { "Content-Type": "application/json" },
});

const heldOrders = async (w) => {
  const held = [];

  for (const [squareOrderId, id] of w.made) {
    const read = await fakeSquare.getOrder(squareOrderId);
    const tenders = read.tenders || [];

    if (tenders.length) {
      held.push({ squareOrderId, id, tenders,
        total: read.total_money.amount });
    }
  }

  return held;
};

const searched = (w) => async (url) => {
  const path = new URL(url).pathname;
  const held = await heldOrders(w);

  if (path === "/v2/orders/search") {
    const template = recordedBody("square", "orders-search-recent").orders
      .find((o) => o.state === "OPEN" && (o.tenders || []).length === 1);

    return reply(200, { orders: held.map((h) => ({
      ...template, id: h.squareOrderId, reference_id: h.id,
      tenders: h.tenders.map((t) => ({ ...template.tenders[0],
        id: t.id, payment_id: t.payment_id, order_id: h.squareOrderId })),
    })) });
  }

  const paymentId = path.split("/").pop();
  const owner = held.find((h) => h.tenders
    .some((t) => t.payment_id === paymentId));
  const { payment } = recordedBody("square", "payment-get");

  return reply(200, { payment: { ...payment, id: paymentId,
    order_id: owner ? owner.squareOrderId : payment.order_id,
    status: "COMPLETED",
    amount_money: { ...payment.amount_money, amount: owner?.total },
    total_money: { ...payment.total_money, amount: owner?.total } } });
};

// Square that cannot be reached: our own driver (lib/square.mjs), its
// every call refused before it leaves the machine, as a network down.
export const unreachablePayment = (args, options = {}) =>
  realSquare.createPayment(args, {
    ...options, env: SANDBOX, fetchImpl: async () => {
      throw new TypeError("fetch failed");
    },
  });

// The world's Square, unreachable at the payment.
export const down = (w) => ({ ...w.square, createPayment: unreachablePayment });

// Square refusing the payment for good, with its recorded refusal of a
// payment over the order's total (payment-over-total.json).
export const refusedPayment = (args, options) => fakeSquare.createPayment({
  ...args, amount: args.order.totals.total + 100,
}, options);

// The orders store with every write of an order's record failing: the
// payment taken and its record never written, an answer lost.
export const lostRecord = (w) => faultyStore(w.stores.orders,
  (method, key) => (key.startsWith("order/") ? "throw" : null));

// The account's cookie, a fresh session for `email`.
export const cookieOf = async (stores, email) => {
  const session = await createSession(stores, email, { now: NOW });

  return `nff_session=${session.id}`;
};

// A fresh world: the stores, the chicken counted at STOCK, Pat signed
// in at `email` (PAT unless a test says otherwise) with `giftCard`
// cents of gift card money, the family perk when asked, and a pass when
// asked (`pass`, its code), and the fakes with nothing remembered.
export const world = async ({
  giftCard = 0, signedIn = true, family = false, pass = false, email = PAT,
} = {}) => {
  fakeSquare.forgetFake();

  const stores = testStores();
  const box = mailbox();
  const w = { stores, box, made: new Map(), captures: [], cookie: null };

  Object.assign(w, spies(w));
  await setCount(stores, SKU, STOCK);
  if (signedIn) w.cookie = await cookieOf(stores, email);
  if (giftCard) {
    await grantGiftCard(stores, email, {
      amount: giftCard, card: "GC-AAAA-BBBB", now: NOW,
    });
  }
  if (family) {
    await addPerk(stores, PAT, "family", {
      start: "2026-10-01", end: null, by: "james", now: NOW, owner: true,
    });
  }
  if (pass) {
    w.pass = (await issuePass(stores, { waiveFee: true, now: NOW })).code;
  }

  return w;
};

// POST /api/orders. -> { status, text, data }, `text` the body as sent.
export const send = async (w, payload, {
  cookie = w.cookie, square = w.square, paypal = w.paypal, stores = w.stores,
  ...options
} = {}) => {
  const res = await handle(new Request("http://x/api/orders", {
    method: "POST",
    headers: {
      "Content-Type": "application/json", ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(payload),
  }), {
    stores, square, paypal, now: NOW, env: ENV, mail: w.box.mail,
    sleep: async () => {}, ...options,
  });
  const text = await res.text();
  let data;

  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }

  return { status: res.status, text, data };
};

// An answer as a test compares it: its status and its body as sent.
export const answerOf = ({ status, text }) => ({ status, text });

// The job's record as stored, marks and all (seam: its path).
export const PATH = (key) => `job/checkout/${key}`;
export const jobOf = (w, key) => w.stores.jobs.get(PATH(key));

// The record aged by `ms`: its claim's `until` and its `updatedAt`
// moved back, as if that much real time had passed since its last
// write. Nothing else in it changes.
export const lapse = async (w, key, ms = 20 * SECOND) => {
  const record = await jobOf(w, key);

  if (!record) return;

  const back = (time) => (time
    ? new Date(Date.parse(time) - ms).toISOString() : time);

  await w.stores.jobs.set(PATH(key), {
    ...record, updatedAt: back(record.updatedAt),
    claim: record.claim
      ? { ...record.claim, until: back(record.claim.until) } : record.claim,
  });
};

// The order id the submission reserved, or null.
export const reservedOf = async (w, key) =>
  (await w.stores.orders.get(`submission/${key}`))?.id ?? null;

export const recordOf = async (w, key) => {
  const id = await reservedOf(w, key);

  return id ? getOrder(w.stores, id) : null;
};

// What an order holds on an account's ledger, both kinds.
export const heldOn = async (w, email, id) => {
  const ledger = await getLedger(w.stores, email);

  return ledger
    ? heldBy(ledger, id, GIFT_CARD) + heldBy(ledger, id, CREDIT) : 0;
};

// What is left on an account's ledger, both kinds.
export const leftOn = async (w, email) => {
  const ledger = await getLedger(w.stores, email);

  return ledger ? ledger.entries.reduce((s, e) => s + leftOf(e), 0) : 0;
};

export const stockOf = async (w) => (await getCounts(w.stores))[SKU];
export const passOf = (w) => getPass(w.stores, w.pass);

// The completed payments the fake holds for a submission, every attempt
// of it counted (Square's order ids come from the attempt's key).
export const chargesOf = async (key, attempts = 5) => {
  const known = new Set(fakeSquare.fakeOrders());
  let n = 0;

  for (let a = 1; a <= attempts; a += 1) {
    const id = fakeId("FAKE-ORDER", attemptKey(key, a));

    if (known.has(id)) n += ((await fakeSquare.getOrder(id)).tenders || [])
      .length;
  }

  return n;
};

// Captures asked of PayPal, per PayPal order.
export const capturesOf = (w, paypalOrderId) => w.captures
  .filter((id) => id === paypalOrderId).length;

// The jobs run `after` ms of real time on, on the business clock
// (`now`), with `env` over the world's.
export const sweep = (w, after = PAGE_GRACE + MINUTE, {
  now = NOW, env = {}, paypal = w.paypal, stores = w.stores,
} = {}) => runJobs(stores, {
  now, realNow: new Date(Date.now() + after), env: { ...ENV, ...env },
  mail: w.box.mail, square: w.square, paypal, by: "site",
});

// The schedule with the morning of 7 October gone: a pickup time the
// farm dropped after the order was paid.
export const DROPPED = { PICKUP_SCHEDULE: scheduleFor("2026-10-08",
  "2026-11-30") };

// PayPal reading every order as the customer approved it
// (the recorded read of an approved order), the rest the fake's.
export const approvedPaypal = (w) => ({
  ...w.paypal,
  getOrder: async () => orderOf(recordedWhere("paypal",
    "order read approved", (r) => r.request.method === "GET"
      && r.status === 200 && r.response.status === "APPROVED").response),
});

// A delivery of one chicken with Pat's pass, which lifts the minimum and
// the fee, and $10 of gift card money: $20 on the card.
export const passOrder = (w, key, over = {}) => order(key, {
  fulfilment: DELIVERY, pass: w.pass, use: { giftCard: true },
  claimedTotal: 2_000, ...over,
});

// `store` with `act()` awaited once, just before the first write that
// `when(method, key, value)` picks; the write is then made as asked.
export const pausedAt = (store, when, act) => {
  let acted = false;
  const write = (method) => async (key, value, ...rest) => {
    if (!acted && when(method, key, value)) {
      acted = true;
      await act();
    }

    return store[method](key, value, ...rest);
  };

  return { ...store, ...Object.fromEntries(["set", "create", "swap",
    "delete"].map((method) => [method, write(method)])) };
};

// The stores with the `cut`th write to any of them failing by `mode`.
// -> { stores, hit() }, hit() true once that write was reached.
export const cutStores = (stores, cut, mode = "throw") => {
  let n = 0;
  let reached = false;
  const when = () => {
    n += 1;
    if (n !== cut) return null;
    reached = true;

    return mode;
  };

  return {
    hit: () => reached, count: () => n,
    stores: Object.fromEntries(Object.entries(stores).map(([name, store]) =>
      [name, store && typeof store.get === "function"
        ? faultyStore(store, when) : store])),
  };
};

// A farm command, `after` ms of real time on. -> { lines, result, error }
export const farm = async (w, action, rest, after = 0) => {
  const lines = [];
  const result = await jobsCommand(action, rest, {
    stores: w.stores, out: (line) => lines.push(String(line)),
    clock: () => new Date(Date.now() + after), now: NOW, by: "farmhand",
    env: ENV, mail: w.box.mail, confirm: async () => true,
  }).catch((error) => ({ error }));

  return { lines, result };
};

// The alerts of a kind sent to the farm.
export const alertsOf = (w, kind) => w.box.sent
  .filter((m) => String(m.subject || "").includes(kind));

export const hashOf = addressHash;

// Every key of a store, for "changes nothing".
export const keysOf = (store) => [...store.data.keys()].sort();

// The facts a cut test holds every world to, once settled (criteria 22
// to 24): at most one charge per submission and one capture per PayPal
// order, every charge recorded, and no balance held for an order id
// with no record.
export const moneyHolds = async (w, key, what) => {
  const id = await reservedOf(w, key);
  const recorded = id ? await getOrder(w.stores, id) : null;
  const charges = await chargesOf(key);

  assert.ok(charges <= 1, `${what}: charged ${charges} times`);
  for (const paypalOrderId of new Set(w.captures)) {
    assert.ok(capturesOf(w, paypalOrderId) <= 1,
      `${what}: ${paypalOrderId} captured twice`);
  }
  if (charges) assert.ok(recorded, `${what}: a charge with no record`);
  if (id && !recorded) {
    assert.equal(await heldOn(w, PAT, id), 0,
      `${what}: a balance held with no order`);
  }
};
