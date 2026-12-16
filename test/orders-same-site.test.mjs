// Criteria tests for #1050 (Orders endpoint skips the same-site check
// the other endpoints make), written before the implementation, from
// the criteria alone, by a different agent. One test per criterion,
// named for it. What each test expects is the contract.
//
// Every order is placed against the recorded fakes (lib/fake-square.mjs,
// lib/fake-paypal.mjs), each call to them counted, so "no call to
// Square or PayPal" is checked on the drivers the endpoint really uses.
//
// What a browser sends, as the tests forge it:
// - The site's own page: its fetch, Sec-Fetch-Site same-origin and an
//   Origin naming this host.
// - Another site: Sec-Fetch-Site cross-site and that site's Origin.
// - The Venmo return is no redirect: PayPal's button calls the page's
//   onApprove (assets/scripts/order/pay/venmo.js), and the page posts
//   the capture with its own fetch (order-form.js, venmoCapture). So
//   the return is a same-origin POST, and /api/orders takes POST only.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { beforeEach, test } from "node:test";

import { handle as placeOrder } from "../netlify/functions/orders.mjs";
import { handle as membership } from "../netlify/functions/membership.mjs";
import {
  COOKIE, createSession, sameSite,
} from "../netlify/functions/lib/auth.mjs";
import * as credit from "../netlify/functions/lib/credit.mjs";
import * as fakePaypal from "../netlify/functions/lib/fake-paypal.mjs";
import * as fakeSquare from "../netlify/functions/lib/fake-square.mjs";
import { auditLog } from "../netlify/functions/lib/group-log.mjs";
import {
  joinGroup, memberKeyOf, setGroupCode, setGroupHost,
} from "../netlify/functions/lib/groups.mjs";
import {
  getCustomer, getOrder, saveCustomer,
} from "../netlify/functions/lib/records.mjs";
import { getCounts, setCount } from "../netlify/functions/lib/stock.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";
import terms from "../netlify/functions/lib/terms.mjs";
import { instant } from "../assets/scripts/order/lib/zoned.mjs";

const TZ = terms.timeZone;
const now = instant("2026-11-02", 9, 0, TZ);
const PAT = "pat@example.com";
const HOST = "host@example.com";
const SKU = "NFF-CHK-WHL-35-39";
const ENV = {
  URL: "https://x", FARM_NOTIFICATIONS_EMAIL: "farm@x.com",
  SQUARE_ENV: "fake", PAYPAL_ENV: "fake", SITE_CONTEXT: "dev",
  PICKUP_SCHEDULE: process.env.PICKUP_SCHEDULE,
};
const BOTH = { credit: true, giftCard: true };
const NEITHER = { credit: false, giftCard: false };

// Two whole chickens ($55 after the $5 tier) delivered in Foster for
// the $5 fee: $60 before any balance.
const FULL = 6000;
// $10 of store credit and $25 of gift card money off that.
const STORE = 1000;
const GIFT = 2500;
const REST = FULL - STORE - GIFT;

// The headers each kind of caller sends.
const SITE = { "sec-fetch-site": "same-origin", origin: "http://x" };
const CROSS = {
  "sec-fetch-site": "cross-site", origin: "https://evil.example",
};

beforeEach(() => fakeSquare.forgetFake());

// A driver module whose every call is counted by name.
const counted = (module) => {
  const calls = [];
  const api = {};

  for (const [name, value] of Object.entries(module)) {
    api[name] = typeof value === "function"
      ? (...args) => {
        calls.push(name);

        return value(...args);
      }
      : value;
  }

  return { api, calls };
};

// A fresh store with ten of the SKU counted, and Pat holding store
// credit and gift card money. `signedIn` adds a session.
const shop = async ({ signedIn = true } = {}) => {
  const stores = testStores();

  await setCount(stores, SKU, 10);
  await credit.grantCredit(stores, PAT, {
    amount: STORE, timeZone: TZ, now: new Date(now - 86_400_000),
    from: { group: "vff", round: "2026-10-10", kind: "host" },
  });
  await credit.grantGiftCard(stores, PAT, {
    amount: GIFT, card: "2026-050", now,
  });

  const cookie = signedIn
    ? `${COOKIE}=${(await createSession(stores, PAT, { now })).id}`
    : null;

  return { stores, cookie };
};

const orderBody = ({ key, use = BOTH, claimed = REST, payment }) => ({
  idempotencyKey: key, attempt: 1, use,
  customer: { firstName: "Pat", lastName: "Example", email: PAT,
    phone: "401-555-0100", contact: "call" },
  lines: [{ sku: SKU, qty: 2 }],
  fulfilment: { method: "delivery", date: "2026-11-05", delivery: {
    address1: "1 Main St", town: "Foster", zip: "02825", cooler: "Porch",
  } },
  claimedTotal: claimed,
  payment: payment || { method: "card", sourceId: "cnon:tok" },
});

const orderRequest = (shopAt, payload, headers) => new Request(
  "http://x/api/orders", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(shopAt.cookie ? { cookie: shopAt.cookie } : {}),
      ...headers,
    },
    body: JSON.stringify(payload),
  }
);

// Posts `payload` to /api/orders with `headers`, every driver call and
// email kept. -> { status, data, square, paypal, sent }
const post = async (shopAt, payload, headers) => {
  const square = counted(fakeSquare);
  const paypal = counted(fakePaypal);
  const sent = [];
  const res = await placeOrder(orderRequest(shopAt, payload, headers), {
    stores: shopAt.stores, square: square.api, paypal: paypal.api,
    env: ENV, now, sleep: async () => {},
    mail: async (m) => {
      sent.push(m);

      return { id: `m${sent.length}`, driver: "test" };
    },
  });
  const data = await res.json().catch(() => null);

  return {
    status: res.status, data, square: square.calls, paypal: paypal.calls,
    sent,
  };
};

// Everything an order writes: its records, the ledger, the counts.
const written = async (stores) => JSON.stringify(
  ["orders", "customers", "stock"].map((name) => [
    name, [...stores[name].data.entries()],
  ])
);

const balances = async (stores) => ({
  credit: await credit.creditBalance(stores, PAT, now),
  giftCard: await credit.creditBalance(stores, PAT, now, "giftcard"),
});

test("criterion 1: a cross-site POST /api/orders that carries a session " +
  "is refused with 403, and nothing is spent or written", async () => {
  const cases = [
    ["a card for what the balances leave", {}],
    ["the balances for all of it", {
      claimed: 0, payment: { method: "credit" },
    }],
    ["Venmo's first stage", {
      payment: { method: "venmo", stage: "create" },
    }],
  ];

  for (const [what, over] of cases) {
    const shopAt = await shop();
    const before = await written(shopAt.stores);
    const counts = await getCounts(shopAt.stores);
    const run = await post(shopAt, orderBody({
      key: randomUUID(), ...over,
    }), CROSS);

    assert.equal(run.status, 403, `${what}: ${JSON.stringify(run.data)}`);
    assert.deepEqual(run.square, [], `${what}: no call to Square`);
    assert.deepEqual(run.paypal, [], `${what}: no call to PayPal`);
    assert.deepEqual(run.sent, [], `${what}: no email`);
    assert.deepEqual(await balances(shopAt.stores),
      { credit: STORE, giftCard: GIFT }, `${what}: nothing spent`);
    assert.deepEqual(await getCounts(shopAt.stores), counts,
      `${what}: no stock moved`);
    assert.equal(await written(shopAt.stores), before,
      `${what}: no order, hold or count written`);
  }
});

test("criterion 2: an order from the site itself still goes through, " +
  "signed out and signed in spending credit", async () => {
  const out = await shop({ signedIn: false });
  const anon = await post(out, orderBody({
    key: randomUUID(), use: NEITHER, claimed: FULL,
  }), SITE);

  assert.equal(anon.status, 200, JSON.stringify(anon.data));
  assert.equal((await getOrder(out.stores, anon.data.orderId)).status,
    "paid");
  assert.deepEqual(await balances(out.stores),
    { credit: STORE, giftCard: GIFT }, "signed out spends no balance");

  const inside = await shop();
  const signed = await post(inside, orderBody({ key: randomUUID() }), SITE);

  assert.equal(signed.status, 200, JSON.stringify(signed.data));
  assert.equal((await getOrder(inside.stores, signed.data.orderId)).status,
    "paid");
  assert.deepEqual(await balances(inside.stores), { credit: 0, giftCard: 0 },
    "the credit is spent");
});

test("criterion 3: the Venmo return still goes through, signed out and " +
  "signed in spending credit", async () => {
  const cases = [
    ["signed out", { signedIn: false }, NEITHER, FULL,
      { credit: STORE, giftCard: GIFT }],
    ["signed in, spending credit", { signedIn: true }, BOTH, REST,
      { credit: 0, giftCard: 0 }],
  ];

  for (const [what, who, use, claimed, left] of cases) {
    const shopAt = await shop(who);
    const key = randomUUID();
    const create = await post(shopAt, orderBody({
      key, use, claimed, payment: { method: "venmo", stage: "create" },
    }), SITE);

    assert.equal(create.status, 200, `${what}: ${JSON.stringify(
      create.data)}`);
    assert.ok(create.data.paypalOrderId, `${what}: a PayPal order`);

    // PayPal's button hands the approval back to the page, which posts
    // the capture from the site itself.
    const back = await post(shopAt, orderBody({
      key, use, claimed, payment: {
        method: "venmo", stage: "capture",
        paypalOrderId: create.data.paypalOrderId,
      },
    }), SITE);

    assert.equal(back.status, 200, `${what}: ${JSON.stringify(back.data)}`);
    assert.equal(back.data.payment.via, "venmo", what);
    assert.equal((await getOrder(shopAt.stores, back.data.orderId)).status,
      "paid", what);
    assert.deepEqual(await balances(shopAt.stores), left, what);
  }
});

test("criterion 4: a request with no Origin and no Sec-Fetch-Site is " +
  "treated as sameSite() treats it", async () => {
  // The farm's CLI, a webhook, an old browser: neither header.
  const bare = (shopAt, payload) => {
    const req = orderRequest(shopAt, payload, {});

    assert.equal(req.headers.get("origin"), null);
    assert.equal(req.headers.get("sec-fetch-site"), null);

    return req;
  };
  // The rule in lib/auth.mjs, sameSite(), lets such a request through.
  const verdict = sameSite(bare({ cookie: null }, {}));

  assert.equal(verdict, true);

  for (const [what, who, use, claimed] of [
    ["signed out", { signedIn: false }, NEITHER, FULL],
    ["signed in, spending credit", { signedIn: true }, BOTH, REST],
  ]) {
    const shopAt = await shop(who);
    const payload = orderBody({ key: randomUUID(), use, claimed });
    const res = await placeOrder(bare(shopAt, payload), {
      stores: shopAt.stores, square: fakeSquare, paypal: fakePaypal,
      env: ENV, now, sleep: async () => {}, mail: async () => ({}),
    });
    const data = await res.json();

    assert.equal(res.status, 200, `${what}: ${JSON.stringify(data)}`);
    assert.equal((await getOrder(shopAt.stores, data.orderId)).status,
      "paid", what);
  }
});

test("criterion 5: membership.mjs refuses a cross-site POST that carries " +
  "a session with 403 and changes nothing; checkout.mjs reads none",
async () => {
  const stores = testStores();

  await setGroupCode(stores, "vff", { code: "GYM-2026", now });
  await setGroupHost(stores, "vff", HOST, { now });
  for (const [email, first] of [[HOST, "Hal"], [PAT, "Pat"]]) {
    await saveCustomer(stores, { email, firstName: first,
      lastName: "Example", name: `${first} Example` });
  }
  await joinGroup(stores, HOST, "vff", { now, via: "farm" });
  await joinGroup(stores, PAT, "vff", { now, via: "qr" });

  const cookieOf = async (email) =>
    `${COOKIE}=${(await createSession(stores, email, { now })).id}`;
  const routes = [
    ["a member leaves", "/api/membership/leave", await cookieOf(PAT), {}],
    ["the host removes a member", "/api/membership/remove",
      await cookieOf(HOST), { group: "vff", email: PAT }],
  ];
  const log = await auditLog(stores, "vff");

  for (const [what, path, cookie, body] of routes) {
    const res = await membership(new Request(`http://x${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie, ...CROSS },
      body: JSON.stringify(body),
    }), { stores, env: { URL: "https://x" }, now });

    assert.equal(res.status, 403, what);
    assert.equal(memberKeyOf(await getCustomer(stores, PAT)), "vff", what);
    assert.deepEqual(await auditLog(stores, "vff"), log, what);
  }
});
