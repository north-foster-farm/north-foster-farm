// Criteria tests for one named balance, "credit" (James, 2026-12-15:
// "one named balance in the UI... it should just be called credit...
// On the back end, we still can maintain both balances separately").
// A customer reads one amount, the store credit and the gift card money
// added together. The ledger, the farm and Square keep the two kinds
// apart. One test per criterion, numbered and named as the criteria
// list them. The browser's side of criteria 2, 3, 7, 8 and 9 is
// e2e/one-credit.spec.mjs.
//
// Written before the implementation, by a different agent. What each
// test expects is the contract.
//
// Readings where the criteria are silent, each a draft for James:
// - The words module keeps `creditHead` and `useCreditLabel`, now
//   "Credit: $95" and "Use credit ($95)", and the cart's summary keeps
//   its `credit` cell, now both kinds' sum.
// - "Your balance covers this order" and "Sign in to use your balance."
//   become "Your credit covers..." and "Sign in to use your credit.",
//   and no customer reads "your balance" or "balances" (James's
//   coordinator, 2026-12-15). Farm-facing words keep them.
// - The customer's refund email says "We put $35 back on your account
//   as credit." and "A refund of $25 is on its way." for the money.
// - `/api/me` reports the total as `creditTotal`, beside `credit` and
//   `giftCard`.
// - Gift cards in the cart are step 4 of docs/gift-cards.md, not built
//   on this branch. Criterion 4 holds credit to the products and fees,
//   the only things `balancesUsed` is given, and step 4's own criterion
//   4 holds a card line out of it when that lands.
// - Criterion 11 (added later on 2026-12-15) reads what went back from
//   the record's refunds. A line about a kept fee may say the fee
//   "isn't refunded". The lowered order is three chickens, paid $88 by
//   credit and $2 by card, since $60 leaves nothing to lower. Its
//   history table is four chickens, lowered once or twice or refunded
//   $10 by the farm, and on a line about money coming back it allows
//   only what the cancel sent, by kind or together, or a delivery fee.
// - No PDF a customer gets names a balance but the packing slip, whose
//   paid line is checked. The gift card and its receipt name only the
//   card.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import catalog from "../data/catalog.json" with { type: "json" };
import { indexCatalog } from "../assets/scripts/order/lib/catalog.mjs";
import * as words from "../assets/scripts/order/lib/balance-words.mjs";
import {
  paidWith, paidWithLine,
} from "../assets/scripts/order/lib/paid-with.mjs";
import { summarize } from "../assets/scripts/order/lib/summary.mjs";
import {
  computeTotals, dollars,
} from "../assets/scripts/order/lib/totals.mjs";
import { instant } from "../assets/scripts/order/lib/zoned.mjs";
import { sampleOrder } from "../bin/fixtures/request.mjs";
import { handle as meHandle } from "../netlify/functions/auth.mjs";
import * as giftEndpoint from "../netlify/functions/gift-cards.mjs";
import { handle as placeOrder } from "../netlify/functions/orders.mjs";
import {
  cancelOrder, markAttempted, refundOrder,
} from "../netlify/functions/lib/admin.mjs";
import {
  cancelOrder as customerCancel,
} from "../netlify/functions/lib/account.mjs";
import { COOKIE, createSession } from "../netlify/functions/lib/auth.mjs";
import * as spendWords from "../netlify/functions/lib/balance-spend.mjs";
import * as credit from "../netlify/functions/lib/credit.mjs";
import * as fake from "../netlify/functions/lib/fake-square.mjs";
import * as forget from "../netlify/functions/lib/forget.mjs";
import {
  issueCard, redeemCard,
} from "../netlify/functions/lib/giftcards.mjs";
import { library } from "../netlify/functions/lib/library.mjs";
import { paidLine } from "../netlify/functions/lib/packing.mjs";
import { addPerk } from "../netlify/functions/lib/perks.mjs";
import { getOrder, paymentsOf } from "../netlify/functions/lib/records.mjs";
import { editOrder } from "../netlify/functions/lib/edit.mjs";
import { mailLinks } from "../netlify/functions/lib/site.mjs";
import { buildOrder } from "../netlify/functions/lib/square.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";
import * as mailTemplates from "../netlify/functions/lib/templates.mjs";
import terms from "../netlify/functions/lib/terms.mjs";
import { groupsCredit } from "./groups-credit-run.mjs";
import { ledgersLeft } from "./ledger-move.mjs";

const root = join(import.meta.dirname, "..");
const TZ = terms.timeZone;
const DAY = 86_400_000;
const now = instant("2026-11-02", 9, 0, TZ);
const PAT = "pat@example.com";
const FARM = "farm@x.com";
const BOTH = { credit: true, giftCard: true };
const LINKS = mailLinks({ SITE_URL: "https://x" });
const ENV = {
  URL: "https://x", FARM_NOTIFICATIONS_EMAIL: FARM, SQUARE_ENV: "fake",
  SITE_CONTEXT: "dev", PICKUP_SCHEDULE: process.env.PICKUP_SCHEDULE,
};
const SKU = "NFF-CHK-WHL-35-39";
const index = indexCatalog(catalog);

// The names a customer never reads.
const FORBIDDEN = /store credit|gift card balance|your balance|balances/i;

// Pat's account: a store credit grant for each amount in `store`, the
// first the oldest, and `gift` cents of gift card money, signed in.
const account = async ({ store = [], gift = 0 } = {}) => {
  const stores = testStores();

  for (const [i, amount] of store.entries()) {
    await credit.grantCredit(stores, PAT, {
      amount, timeZone: TZ, now: new Date(now - (store.length - i) * DAY),
      from: { group: "vff", round: `2026-10-${10 + i}`, kind: "host" },
    });
  }
  if (gift) {
    await credit.grantGiftCard(stores, PAT, {
      amount: gift, card: "2026-050", now,
    });
  }

  const session = await createSession(stores, PAT, { now });

  return { stores, session, cookie: `${COOKIE}=${session.id}` };
};

// `qty` whole chickens, two ($55 after the $5 tier) unless given,
// delivered in Foster for the $5 fee, paid as `claimed` says with every
// box checked.
const orderBody = (claimed, qty = 2) => ({
  idempotencyKey: randomUUID(), attempt: 1, use: BOTH,
  customer: { firstName: "Pat", lastName: "Example", email: PAT,
    phone: "401-555-0100", contact: "call" },
  lines: [{ sku: SKU, qty }],
  fulfilment: { method: "delivery", date: "2026-11-05", delivery: {
    address1: "1 Main St", town: "Foster", zip: "02825", cooler: "Porch",
  } },
  claimedTotal: claimed,
  payment: claimed ? { method: "card", sourceId: "cnon:tok" }
    : { method: "credit" },
});

// Places that order for the account against the Square fake, `over`
// replacing fields of the request, every email kept. -> the answer,
// the order recorded and the mail.
const place = async (holder, claimed, qty, over = {}) => {
  const sent = [];
  const res = await placeOrder(new Request("http://x/api/orders", {
    method: "POST", body: JSON.stringify({ ...orderBody(claimed, qty),
      ...over }),
    headers: { "Content-Type": "application/json", cookie: holder.cookie },
  }), {
    stores: holder.stores, square: fake, env: ENV, now,
    sleep: async () => {},
    mail: async (m) => {
      sent.push(m);

      return { id: `m${sent.length}`, driver: "test" };
    },
  });
  const data = await res.json();
  const order = data.orderId ? await getOrder(holder.stores, data.orderId)
    : null;

  return { status: res.status, data, order, sent };
};

const placed = async (holder, claimed, qty) => {
  const run = await place(holder, claimed, qty);

  assert.equal(run.status, 200, JSON.stringify(run.data));

  return run;
};

// Every email kept. -> { sent, mail }
const mailbox = () => {
  const sent = [];

  return { sent, mail: async (m) => {
    sent.push(m);

    return { id: `e${sent.length}`, driver: "test" };
  } };
};
const patsOf = (box) => box.sent.filter((m) => [m.to].flat().includes(PAT));

// What a message's reader sees, line by line, in its text and in its
// HTML: no tags, no bold marks, no bullets.
const decode = (s) => s.replaceAll("&nbsp;", " ").replaceAll("&#39;", "'")
  .replaceAll("&quot;", "\"").replaceAll("&amp;", "&");
const tidy = (body) => body.split("\n")
  .map((l) => l.replace(/\*\*/g, "").replace(/^\s*[-•]\s+/, "")
    .replace(/\s+/g, " ").trim())
  .filter(Boolean);
const readings = (m) => [
  ["text", tidy(m.text || "")],
  ["html", tidy(decode((m.html || "")
    .replace(/<(?:br|\/(?:p|li|tr|div|h\d|table))\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")))],
];

// The message shows `line` as a line of its own, in text and in HTML.
const shows = (what, m, line) => {
  for (const [body, lines] of readings(m)) {
    assert.ok(lines.includes(line), `${what} (${body}) shows "${line}":\n${
      lines.join("\n")}`);
  }
};

const lacks = (what, m, pattern) => {
  for (const [body, lines] of readings(m)) {
    assert.deepEqual(lines.filter((l) => pattern.test(l)), [],
      `${what} (${body})`);
  }
};

const toPat = (sent, subject) => sent.find((m) =>
  [m.to].flat().includes(PAT) && subject.test(m.subject));

// Each string a module exports.
const stringsOf = (module) => Object.entries(module)
  .filter(([, value]) => typeof value === "string");

// What a layout prints whatever the data: no template comments,
// actions or tags.
const staticText = (file) => decode(readFileSync(join(root, file), "utf8")
  .replace(/\{\{-?\s*\/\*[\s\S]*?\*\/\s*-?\}\}/g, " ")
  .replace(/\{\{[\s\S]*?\}\}/g, " ")
  .replace(/<[^>]+>/g, " "));

const LAYOUTS = [
  "layouts/account/single.html", "layouts/gift-cards/single.html",
  "layouts/partials/gift-card-add.html",
  ...readdirSync(join(root, "layouts/partials/order"))
    .filter((f) => f.endsWith(".html"))
    .map((f) => `layouts/partials/order/${f}`),
];

// Pat's order with $10 of store credit, $25 of gift card money and $25
// by card, then canceled by the farm. -> both runs.
const paidThenCanceled = async () => {
  const holder = await account({ store: [1_000], gift: 2_500 });
  const run = await placed(holder, 2_500);
  const sent = [];
  const back = await cancelOrder(holder.stores, run.data.orderId, {
    now, env: ENV, square: fake, mail: async (m) => {
      sent.push(m);

      return { id: `c${sent.length}`, driver: "test" };
    },
  });

  return { holder, run, back, sent };
};

test("1. One balance, one name", async () => {
  const found = [];
  const check = (where, value) => {
    const text = (typeof value === "string" ? value : JSON.stringify(value))
      .replace(/\s+/g, " ");
    const at = text.search(FORBIDDEN);
    const from = Math.max(0, at - 40);

    if (at >= 0) found.push(`${where}: "...${text.slice(from, at + 60)}"`);
  };

  // Every email the library holds for a customer.
  for (const e of library.filter((x) => x.audience !== "farm")) {
    const m = e.build(LINKS);

    check(`email ${e.id}`, [m.subject, m.text, m.html].join("\n"));
  }

  // The emails a customer got for an order both kinds paid part of,
  // its confirmation and its cancel, and one for a changed order.
  const { run, sent } = await paidThenCanceled();

  for (const m of [...run.sent, ...sent].filter((x) =>
    [x.to].flat().includes(PAT))) {
    check(`sent "${m.subject}"`, [m.subject, m.text, m.html].join("\n"));
  }

  const changed = mailTemplates.orderChanged(run.order, {
    links: LINKS, difference: 0, before: run.order,
  });

  check("order changed", [changed.text, changed.html].join("\n"));

  // Every word the pages take from the words module, the paid-with
  // line and the packing slip packed with the order.
  for (const [name, value] of Object.entries(words)) {
    check(`words.${name}`, typeof value === "function"
      ? value(9_500, 2_000) : value);
  }
  check("paid with", [paidWith({ via: "credit", method: "credit" }),
    paidWith({ via: "giftcard", method: "giftcard" }),
    paidWithLine(paymentsOf(run.order))]);
  check("packing slip", paidLine(run.order));

  // What the server answers a customer with.
  for (const module of [spendWords, forget, giftEndpoint]) {
    for (const [name, value] of stringsOf(module)) check(name, value);
  }

  // The pages' own words, as no built site is at hand.
  for (const file of LAYOUTS) check(file, staticText(file));

  assert.equal(found.length, 0, `a second name:\n${found.join("\n")}`);

  // A balance that changed since the page loaded is credit, whichever
  // kind changed.
  const holder = await account({ store: [4_500], gift: 5_000 });

  await credit.spendCredit(holder.stores, PAT, {
    orderId: "NFF-2611-ELSE", amount: 4_500, now,
  });
  await credit.spendCredit(holder.stores, PAT, {
    orderId: "NFF-2611-ELSE", amount: 4_000, now, kind: credit.GIFT_CARD,
  });

  const stale = await place(holder, 0);

  assert.equal(stale.status, 422, JSON.stringify(stale.data));
  assert.equal(stale.data.errors.total, "Your credit changed since this " +
    "page loaded. Check the new total, then place your order again.");

  // The note under the box, and the answer to a signed-out order that
  // asks for credit, keep their shape and swap the noun.
  assert.equal(words.balanceNote(9_500, 0),
    "Your credit covers this order: $95, nothing to pay.");
  assert.equal(words.balanceNote(4_500, 1_000),
    "$45 of your credit comes off. $10 to pay.");

  const guest = await place({ stores: testStores(), cookie: "" }, 1_000);

  assert.equal(guest.status, 422, JSON.stringify(guest.data));
  assert.equal(guest.data.errors.payment, "Sign in to use your credit.");

  // A request whose `use` is no shape the page sends is answered in
  // the same one name.
  const shapeless = await place(holder, 0, 2, { use: { credit: "yes" } });

  assert.equal(shapeless.status, 422, JSON.stringify(shapeless.data));
  assert.doesNotMatch(JSON.stringify(shapeless.data), /balance/i);
});

test("2. The account page shows one line", () => {
  assert.equal(words.creditHead(4_500 + 5_000), "Credit: $95");
  assert.equal(words.creditHead(950), "Credit: $9.50");
});

test("3. Checkout has one choice", () => {
  assert.equal(words.useCreditLabel(9_500), "Use credit ($95)");

  // One box in the Place your order pane, and the cart's one row for
  // both kinds.
  const pane = readFileSync(join(root, "layouts/partials/order/wrap.html"),
    "utf8").match(/data-balances[\s\S]*?<div class="order-submit"/);

  assert.ok(pane, "the pane's balances");
  assert.equal(pane[0].match(/type="checkbox"/g).length, 1, pane[0]);

  const totals = computeTotals({
    lines: [{ sku: SKU, qty: 2 }], method: "onfarm", index,
    money: terms.money, credit: 4_500, giftCard: 5_000, use: BOTH,
  });
  const cart = summarize({
    totals, method: "onfarm", money: terms.money, count: 2,
  });

  assert.equal(cart.credit, "−$55");
  assert.ok(!cart.giftCard, `a second row: ${cart.giftCard}`);
});

const DELIVERED = { method: "delivery", zipStatus: "approved" };
const OUTSIDE = { method: "delivery", zipStatus: "unlisted" };

// $55 of products, with a way, and the account's holdings, every box
// checked.
const priced = (store, gift, way = {}) => computeTotals({
  lines: [{ sku: SKU, qty: 2 }], method: "onfarm", index,
  money: terms.money, credit: store, giftCard: gift, use: BOTH, ...way,
});

// What an order took from each ledger entry, by id.
const takenFrom = async (stores, orderId) => {
  const taken = {};

  for (const entry of (await credit.getLedger(stores, PAT)).entries) {
    taken[entry.id] = 0;
    for (const s of entry.spent) {
      if (s.orderId === orderId) taken[entry.id] += s.amount;
    }
  }

  return taken;
};

test("4. Credit covers the same things whatever its source", async () => {
  // [what, store credit held, gift card money held, the way, then the
  // totals' credit, creditFee, giftCard, giftCardFee and total]. $55 of
  // products, the $5 fee delivered, and $3 more outside the towns.
  const cases = [
    ["store credit past the products pays the fee", 9_000, 0, DELIVERED,
      [6_000, 500, undefined, undefined, 0]],
    ["store credit pays part of the fee", 5_800, 0, DELIVERED,
      [5_800, 300, undefined, undefined, 200]],
    ["store credit first, the gift card money left", 9_000, 2_500,
      DELIVERED, [6_000, 500, undefined, undefined, 0]],
    ["store credit then gift card money on the fees", 5_600, 300, OUTSIDE,
      [5_600, 100, 300, 300, 400]],
    ["store credit on both fees", 6_100, 0, OUTSIDE,
      [6_100, 600, undefined, undefined, 200]],
    ["gift card money on both fees", 3_000, 9_000, OUTSIDE,
      [3_000, undefined, 3_300, 800, 0]],
    ["a pickup", 9_000, 9_000, {}, [5_500, undefined, undefined, undefined,
      0]],
  ];

  for (const [what, store, gift, way, expected] of cases) {
    const t = priced(store, gift, way);
    const products = t.subtotal - t.discountAmount;

    assert.deepEqual([t.credit, t.creditFee, t.giftCard, t.giftCardFee,
      t.total], expected, what);
    // Nothing but the products and the fees: never more than they are.
    assert.ok((t.credit || 0) + (t.giftCard || 0)
      <= products + t.deliveryFee, what);
  }

  // Oldest grant first, then gift card money, and an order credit
  // covers takes no card.
  const holder = await account({ store: [2_000, 4_000], gift: 5_000 });
  const { data, order } = await placed(holder, 0);

  assert.deepEqual(await takenFrom(holder.stores, order.id), {
    "vff/2026-10-10/host": 2_000, "vff/2026-10-11/host": 4_000,
    "giftcard/2026-050": 0,
  });
  assert.equal(data.payment.via, "credit");
  assert.deepEqual(paymentsOf(order).map((p) => [p.via, p.amount]),
    [["credit", 6_000]]);

  const thin = await account({ store: [1_000, 1_000], gift: 9_000 });
  const second = await placed(thin, 0);

  assert.deepEqual(await takenFrom(thin.stores, second.order.id), {
    "vff/2026-10-10/host": 1_000, "vff/2026-10-11/host": 1_000,
    "giftcard/2026-050": 4_000,
  });

  // An email that says what credit pays for names the products and
  // both fees, the outside-area fee too, and never a gift card. Since
  // 2026-12-21 no email says it (James, on "Shorten the credit email's
  // last paragraph", box 3, answer A: every email reads only 'At
  // checkout, select "Use credit".'), so none is required to.
  const says = library.filter((e) => e.audience !== "farm")
    .flatMap((e) => tidy(e.build(LINKS).text || ""))
    .flatMap((l) => l.split(/(?<=\.) /))
    .filter((l) => /pays for/i.test(l) && /fee|credit/i.test(l));

  for (const line of says) {
    assert.match(line, /products/i, line);
    assert.match(line, /delivery fees/i, line);
    // "not a gift card" says what it never pays for.
    assert.doesNotMatch(line.replace(/\b(?:not|no) (?:a )?gift cards?/gi,
      ""), /gift card/i, line);
  }
});

const charges = (built) => (built.service_charges || [])
  .map((c) => [c.name, c.amount_money.amount]);
const discount = (built, name) => (built.discounts || [])
  .filter((d) => d.name === name).map((d) => d.amount_money.amount);

test("5. The order record still says which kind paid what", async () => {
  // [what, store credit, gift card money, the way, then the "Store
  // credit" and "Gift card" discounts and the charges Square gets].
  const cases = [
    ["part of the fee", 5_800, 0, DELIVERED, [5_500], [],
      [["Delivery fee", 200]]],
    ["all of the fee", 9_000, 0, DELIVERED, [5_500], [], []],
    ["both kinds on the fees, the delivery fee first", 5_600, 300, OUTSIDE,
      [5_500], [], [["Delivery fee", 100], ["Outside-area fee", 300]]],
    ["store credit past the delivery fee", 6_100, 0, OUTSIDE, [5_500], [],
      [["Outside-area fee", 200]]],
    ["gift card money on the fees", 3_000, 9_000, OUTSIDE, [3_000],
      [2_500], []],
  ];

  for (const [what, store, gift, way, onCredit, onGift, owed] of cases) {
    const t = priced(store, gift, way);
    const built = buildOrder(sampleOrder({
      kind: "delivery", email: PAT, totals: t,
    }), "CUST", { locationId: "LOC", catalog: false });

    assert.deepEqual(discount(built, "Store credit"), onCredit, what);
    assert.deepEqual(discount(built, "Gift card"), onGift, what);
    assert.deepEqual(charges(built), owed, what);
    assert.equal(fake.squareTotal(built), t.total, what);
  }
  // Present only above zero.
  assert.ok(!("creditFee" in priced(4_000, 0, DELIVERED)));
  assert.ok(!("giftCardFee" in priced(4_000, 0, DELIVERED)));

  // The record: $58 of store credit, $3 of it on the fee, then $2 of
  // gift card money on the rest of the fee.
  const holder = await account({ store: [5_800], gift: 5_000 });
  const { order } = await placed(holder, 0);
  const ledger = await credit.getLedger(holder.stores, PAT);

  assert.deepEqual([order.totals.credit, order.totals.creditFee,
    order.totals.giftCard, order.totals.giftCardFee], [5_800, 300, 200, 200]);
  assert.deepEqual(paymentsOf(order).map((p) => [p.via, p.amount]),
    [["giftcard", 200], ["credit", 5_800]]);
  assert.equal(credit.heldBy(ledger, order.id, "credit"), 5_800);
  assert.equal(credit.heldBy(ledger, order.id, credit.GIFT_CARD), 200);
});

const refundsOf = (order) => order.refunds
  .map((r) => [r.via || "square", r.amount]);

const left = async (stores) => [
  await credit.creditBalance(stores, PAT, now),
  await credit.creditBalance(stores, PAT, now, credit.GIFT_CARD),
];

test("6. A refund returns each kind to where it came from, and tells " +
  "the customer one thing", async () => {
  const { holder, back, sent } = await paidThenCanceled();
  const told = toPat(sent, /canceled/i);

  assert.ok(told, "the customer is told of the cancel");
  shows("cancel email", told, "We put $35 back on your account as credit.");
  shows("cancel email", told, "A refund of $25 is on its way.");
  lacks("cancel email", told, FORBIDDEN);
  assert.deepEqual(refundsOf(back),
    [["credit", 1_000], ["giftcard", 2_500], ["square", 2_500]]);
  assert.deepEqual(await left(holder.stores), [1_000, 2_500]);

  // Store credit that paid part of the fee goes back as store credit,
  // and gift card money that paid the rest as gift card money.
  const fees = await account({ store: [5_800], gift: 100 });
  const run = await placed(fees, 100);
  const mail = [];
  const done = await cancelOrder(fees.stores, run.order.id, {
    now, env: ENV, square: fake, mail: async (m) => {
      mail.push(m);

      return { id: `f${mail.length}`, driver: "test" };
    },
  });

  assert.deepEqual([run.order.totals.creditFee, run.order.totals.giftCardFee],
    [300, 100]);
  assert.deepEqual(refundsOf(done),
    [["credit", 5_800], ["giftcard", 100], ["square", 100]]);
  assert.deepEqual(await left(fees.stores), [5_800, 100]);
  shows("cancel email", toPat(mail, /canceled/i),
    "We put $59 back on your account as credit.");
});

test("7. The customer's order email and the account's order view show " +
  "one \"Credit\" line", async () => {
  const { run } = await paidThenCanceled();
  const confirmation = toPat(run.sent, /confirmed/i);
  const notice = run.sent.find((m) => [m.to].flat().includes(FARM)
    && /^New order/.test(m.subject));

  assert.ok(confirmation, "the confirmation went");
  // The total before it, the credit and the rest paid (2026-12-16, P2;
  // this was a lone "Credit: $35").
  shows("confirmation", confirmation, "Order total: $60");
  shows("confirmation", confirmation, "Credit: −$35");
  shows("confirmation", confirmation, "Paid: $25");
  lacks("confirmation", confirmation, /^(?:Store credit|Gift card)\b/);

  const changed = mailTemplates.orderChanged(run.order, {
    links: LINKS, difference: 0, before: run.order,
  });

  shows("order changed", changed, "Credit −$35");
  lacks("order changed", changed, /^(?:Store credit|Gift card) −/);

  // The account's order view names its payments with paidWith.
  assert.equal(paidWith({ via: "credit", method: "credit" }), "Credit");
  assert.equal(paidWith({ via: "giftcard", method: "giftcard" }), "Credit");
  assert.equal(paidWithLine(paymentsOf(run.order)),
    `Credit, then ${paidWith(paymentsOf(run.order)[0])}`);
  assert.match(paidWith(paymentsOf(run.order)[0]), /^Visa ending \d{4}$/);

  // The farm's notice, its command and Square keep both names.
  assert.ok(notice, "the farm's notice went");
  shows("farm notice", notice, "Store credit −$10");
  shows("farm notice", notice, "Gift card −$25");
  assert.match(notice.text, /\$25 from a gift card/);
  assert.match(notice.text, /\$10 from store credit/);

  const built = buildOrder(run.order, "CUST", {
    locationId: "LOC", catalog: false,
  });

  assert.deepEqual(discount(built, "Store credit"), [1_000]);
  assert.deepEqual(discount(built, "Gift card"), [2_500]);

  const holder = await account({ store: [4_500], gift: 5_000 });
  const listed = (await groupsCredit(holder.stores, PAT, now)).join("\n");

  assert.match(listed, /\bcredit \$45\b/, listed);
  assert.match(listed, /\bgift card \$50\b/, listed);
});

// Adds a new card of `amount` to the account through the page's
// endpoint. -> the answer's status and body, and the emails sent.
const redeem = async (holder, amount) => {
  const box = mailbox();
  const { code } = await issueCard(holder.stores, {
    amount, buyer: { name: "Bea", email: "bea@example.com" },
    recipient: { name: "Pat", email: PAT }, message: "", deliverOn: null,
    origin: "farm", now,
  });
  const res = await giftEndpoint.handle(new Request(
    "https://x/api/gift-cards/redeem", {
      method: "POST", body: JSON.stringify({ code }),
      headers: { "Content-Type": "application/json",
        "sec-fetch-site": "same-origin", cookie: holder.cookie },
    }), { stores: holder.stores, env: ENV, now, ip: "203.0.113.20",
    mail: box.mail });

  return { status: res.status, data: await res.json(), told: patsOf(box) };
};

test("8. Adding a gift card adds to credit", async () => {
  // The email after a card is added gives the account's new credit,
  // both kinds together.
  const added = await redeem(await account({ store: [4_500] }), 5_000);

  assert.equal(added.status, 200, JSON.stringify(added.data));
  assert.equal(added.told.length, 1);
  for (const [, lines] of readings(added.told[0])) {
    const has = (...all) => lines.some((l) => all.every((p) => p.test(l)));

    assert.ok(has(/\$50\b/, /gift card/i), lines.join("\n"));
    assert.ok(has(/\$95\b/, /credit/i), lines.join("\n"));
  }

  const full = await redeem(await account({ store: [4_500], gift: 48_000 }),
    2_500);

  assert.equal(full.status, 422);
  assert.deepEqual(full.data, { errors: { code: "An account can hold up " +
    "to $500 from gift cards, and this card would go past that. The card " +
    "keeps its value. Add it once you've used enough of your credit to " +
    "make room." } });
});

test("9. Deleting an account says what happens to the credit",
  async () => {
    const holder = await account({ store: [4_500] });
    const { code } = await issueCard(holder.stores, {
      amount: 5_000, buyer: { name: "Bea", email: "bea@example.com" },
      recipient: { name: "Pat", email: PAT }, message: "",
      deliverOn: null, origin: "farm", now,
    });

    await redeemCard(holder.stores, { code, email: PAT, now });

    const sent = [];
    const gone = await forget.forgetCustomer(holder.stores, PAT, {
      // Making the gift card needs its codes' secret (step 3).
      apply: true, now, by: "tester",
      env: { ...ENV, GIFT_CARD_CODE_SECRET: "test-only-secret" },
      news: { removeContact: async () => "removed" },
      mail: async (m) => {
        sent.push(m);

        return { id: `d${sent.length}`, driver: "test" };
      },
    });
    const told = sent.filter((m) => [m.to].flat().includes(PAT));

    assert.equal(gone.ok, true, JSON.stringify(gone));
    assert.deepEqual(await ledgersLeft(holder.stores), []);
    assert.equal(told.length, 1, "one email to the address");
    assert.match(told[0].text, /\$50(?![\d.])/);
    lacks("deletion email", told[0], FORBIDDEN);
  });

test("10. The ledger is untouched", async () => {
  const holder = await account({ store: [4_500], gift: 5_000 });
  const me = await (await meHandle(new Request("http://x/api/me", {
    headers: { cookie: holder.cookie },
  }), { stores: holder.stores, env: ENV, now })).json();

  assert.deepEqual([me.credit, me.giftCard, me.creditTotal],
    [4_500, 5_000, 9_500]);

  // Spent apart, each kind its own: $45 of store credit on the
  // products, then $10 of gift card money on the rest and $5 on the fee.
  const { order } = await placed(holder, 0);
  const ledger = await credit.getLedger(holder.stores, PAT);
  const keys = (x) => Object.keys(x).sort();
  const [store, gift] = ledger.entries;

  assert.deepEqual([order.totals.credit, order.totals.giftCard,
    order.totals.giftCardFee], [4_500, 1_500, 500]);
  assert.deepEqual([credit.balanceOf(ledger, now),
    credit.balanceOf(ledger, now, credit.GIFT_CARD)], [0, 3_500]);
  assert.deepEqual(keys(ledger), ["email", "entries"]);
  assert.deepEqual(keys(store), ["amount", "expiresAt", "from", "grantedAt",
    "id", "noticeKey", "spent", "toldAt"]);
  assert.deepEqual(keys(gift), ["amount", "expiresAt", "from", "grantedAt",
    "id", "spent"]);
  for (const entry of ledger.entries) {
    assert.deepEqual(entry.spent.map(keys), [["amount", "at", "orderId"]]);
  }
});

// Criterion 11's orders, each two chickens delivered for $60:
// [name, store credit on the account, paid by card].
const PAID = [["credit pays it all", 10_000, 0],
  ["$58 of credit and $2 by card", 5_800, 200]];
const CUSTOMER = { email: PAT, name: "Pat Example" };

// What went back, from the record's refunds after the first `since`:
// to the account, and to the card.
const returned = (order, since = 0) => {
  const refunds = (order.refunds || []).slice(since);
  const sum = (balance) => refunds
    .filter((r) => ["credit", "giftcard"].includes(r.via) === balance)
    .reduce((s, r) => s + r.amount, 0);

  return { credit: sum(true), refund: sum(false) };
};

// An amount as an email writes it, and no longer amount.
const named = (cents) => new RegExp(`${dollars(cents)
  .replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}(?!\\d|,\\d|\\.\\d)`);

// The customer's email `m` gives `back` right: what goes to the
// account named credit and never a refund, what goes to the card a
// refund, no refund when none goes to the card (a kept fee aside), no
// negative amount and no refund of $0.
const tellsRight = (where, m, back) => {
  for (const [part, lines] of readings(m)) {
    const at = `${where}, ${part}`;
    const one = (pattern) => lines.filter((l) => pattern.test(l));

    assert.deepEqual(one(/-\$|refund of \$0(?![\d.])/i), [], at);
    if (back.credit) {
      const said = one(named(back.credit));

      assert.ok(said.some((l) => /credit/i.test(l)),
        `${at}: ${dollars(back.credit)} as credit\n${lines.join("\n")}`);
      // A line about a kept fee may say the fee isn't refunded.
      assert.ok(!said.some((l) => /refund/i.test(l)
        && !(/fee/i.test(l) && /(?:n't|not) refunded/i.test(l))),
      `${at}: ${said}`);
    }
    if (back.refund) {
      assert.ok(one(named(back.refund)).some((l) => /refund/i.test(l)),
        `${at}: a refund of ${dollars(back.refund)}\n${lines.join("\n")}`);
    } else {
      assert.deepEqual(one(/refund/i).filter((l) => !/fee/i.test(l)), [],
        `${at}: no refund`);
    }
  }
};

// Places the order and misses its delivery for `cause`. With
// `customer`, the customer cancels while the refund fails, so the
// farm is asked to send it. The farm then cancels, which sends what
// goes back. -> the customer's email of each step (`miss`,
// `customer`, `farm`), the farm's sent only when it is the first
// cancel, and the order at the end.
const missed = async ([, store, card], cause, customer = false) => {
  const holder = await account({ store: [store] });
  const { order } = await placed(holder, card);
  const opts = { now, env: ENV, square: fake };
  const steps = { miss: mailbox(), customer: mailbox(), farm: mailbox() };
  const { orders } = holder.stores;
  const set = orders.set.bind(orders);

  await markAttempted(holder.stores, order.id, {
    ...opts, cause, mail: steps.miss.mail,
  });
  if (customer) {
    orders.set = async (key, value) => {
      if (key.startsWith("refunding/")) throw new Error("Square 503");

      return set(key, value);
    };
    await customerCancel(holder.stores, CUSTOMER, order.id, {
      ...opts, mail: steps.customer.mail,
    });
    orders.set = set;
  }
  await cancelOrder(holder.stores, order.id, {
    ...opts, mail: steps.farm.mail,
  });

  return {
    told: Object.fromEntries(Object.entries(steps)
      .map(([step, box]) => [step, patsOf(box)[0]])),
    order: await getOrder(holder.stores, order.id),
  };
};

// Lowers the order to `qty` chickens, as its owner on the account
// page, confirming the new total when asked.
const lower = async (stores, id, qty, mail = mailbox().mail) => {
  const change = { idempotencyKey: randomUUID(), lines: [{ sku: SKU, qty }] };
  const opts = { now, env: ENV, square: fake, mail, sleep: async () => {} };
  const first = await editOrder(stores, CUSTOMER, id, change, opts);
  const done = first.ok ? first : await editOrder(stores, CUSTOMER, id,
    { ...change, claimedTotal: first.totals.total }, opts);

  assert.ok(done.ok, JSON.stringify(done.errors));
};

// Four chickens delivered, paid as the account allows: by credit, and
// by card for the rest. -> the placed run.
const placeFour = async (holder) => {
  const tried = await place(holder, 0, 4);

  return tried.status === 200 ? tried
    : placed(holder, tried.data.totals.total, 4);
};

// [name, store credit grants, gift card money] for the history table.
const PAYERS = [["card only", [], 0], ["credit only", [20_000], 0],
  ["credit and card", [3_000], 0],
  ["credit, gift card money and card", [2_000], 2_000]];
// [name, what happens to the order before its delivery is missed].
const HISTORIES = [
  ["one lowering change", (stores, id) => lower(stores, id, 3)],
  ["two changes", async (stores, id) => {
    await lower(stores, id, 3);
    await lower(stores, id, 2);
  }],
  ["a partial refund by the farm", (stores, id) => refundOrder(stores, id,
    { amount: 1_000, now, env: ENV, square: fake })],
];

// The account's credit, both kinds.
const held = async (stores) => await credit.creditBalance(stores, PAT, now)
  + await credit.creditBalance(stores, PAT, now, credit.GIFT_CARD);

// Misses the order's delivery for `cause`, then has the farm cancel
// it. -> the customer's email about the miss, what the cancel sent
// back as the ledger and the fake Square took it, and the order.
const missThenCancel = async (holder, id, cause) => {
  const box = mailbox();
  const opts = { now, env: ENV, square: fake };

  await markAttempted(holder.stores, id, { ...opts, cause, mail: box.mail });

  const since = ((await getOrder(holder.stores, id)).refunds || []).length;
  const had = await held(holder.stores);
  const asked = [];

  await cancelOrder(holder.stores, id, {
    ...opts, mail: mailbox().mail, square: { ...fake,
      refundPayment: (refund) => {
        asked.push(refund.amount);

        return fake.refundPayment(refund);
      } },
  });

  const order = await getOrder(holder.stores, id);
  const back = { credit: await held(holder.stores) - had,
    refund: asked.reduce((s, a) => s + a, 0) };

  assert.deepEqual(returned(order, since), back, "the record agrees");

  return { told: patsOf(box)[0], back, order };
};

const cents = (amount) => Math.round(Number(amount.replace(/[$,]/g, ""))
  * 100);

// Every amount on a line of `m` about money coming back is one the
// cancel sent back, by kind or together, or a delivery fee.
const nothingElse = (where, m, back, order) => {
  const allowed = new Set([back.credit, back.refund,
    back.credit + back.refund, order.attempted.fee, order.totals.deliveryFee,
  ].filter(Boolean));

  for (const [part, lines] of readings(m)) {
    for (const line of lines.filter((l) => /refund|credit|back/i.test(l))) {
      for (const [amount] of line.matchAll(/\$[\d,]+(?:\.\d\d)?/g)) {
        assert.ok(allowed.has(cents(amount)),
          `${where}, ${part}: ${amount} in "${line}"`);
      }
    }
  }
};

test("11. An email never gives a wrong amount, and never calls credit " +
  "a refund", async () => {
  for (const paid of PAID) {
    const [what] = paid;

    // A missed delivery that keeps the $5 fee, which the customer
    // cancels while the refund fails, and one the farm cancels.
    const asked = await missed(paid, "no-access", true);
    const back = returned(asked.order);
    const fee = asked.order.attempted.fee;

    assert.equal(back.credit + back.refund + fee, 6_000, what);
    for (const step of ["miss", "customer"]) {
      assert.ok(asked.told[step], `${what}: the ${step} email`);
      tellsRight(`${what}, ${step}`, asked.told[step], back);
    }

    const farm = await missed(paid, "no-access");

    assert.deepEqual(returned(farm.order), back, what);
    tellsRight(`${what}, the farm's cancel`, farm.told.farm, back);
    // It says the fee was kept, refund or none.
    assert.ok(readings(farm.told.farm)[0][1].some((l) =>
      named(fee).test(l) && /fee/i.test(l)), `${what}: the kept fee`);

    // A delivery the weather moved: all of it back if they cancel.
    const moved = await missed(paid, "weather");

    tellsRight(`${what}, moved`, moved.told.miss, returned(moved.order));
  }

  // A change that lowers an order: $30 less, three chickens to two.
  for (const [what, store, card] of [["credit pays it all", 10_000, 0],
    ["$88 of credit and $2 by card", 8_800, 200]]) {
    const holder = await account({ store: [store] });
    const { order } = await placed(holder, card, 3);
    const box = mailbox();

    await lower(holder.stores, order.id, 2, box.mail);

    const back = returned(await getOrder(holder.stores, order.id));

    assert.equal(back.credit + back.refund, 3_000, what);
    tellsRight(`${what}, changed`, patsOf(box)[0], back);
  }

  // After a change or a refund, the missed and the moved email each
  // say what a cancel then sends back, kind by kind.
  for (const [payer, store, gift] of PAYERS) {
    for (const [history, before] of HISTORIES) {
      for (const cause of ["no-access", "weather"]) {
        const where = `${payer}, ${history}, ${cause}`;
        const holder = await account({ store, gift });
        const { order } = await placeFour(holder);

        await before(holder.stores, order.id);

        const after = await missThenCancel(holder, order.id, cause);

        assert.ok(after.told, `${where}: the email`);
        tellsRight(where, after.told, after.back);
        nothingElse(where, after.told, after.back, after.order);
      }
    }
  }

  // An order with nothing paid, a family order: the email offers the
  // cancel, with no refund and no amount coming back.
  for (const cause of ["no-access", "weather"]) {
    const holder = await account();

    await addPerk(holder.stores, PAT, "family", { owner: true, now });

    const { order } = await placed(holder, 0);

    assert.equal(order.totals.total, 0);

    const { told } = await missThenCancel(holder, order.id, cause);

    for (const [part, lines] of readings(told)) {
      const at = `family, ${cause}, ${part}`;

      assert.ok(lines.some((l) => /cancel/i.test(l)), `${at}: the cancel`);
      assert.deepEqual(lines.filter((l) => /refund/i.test(l)
        || (/cancel|back/i.test(l) && /\$/.test(l))), [], at);
    }
  }
});
