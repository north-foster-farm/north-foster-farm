// Criteria tests for gift cards, step 4: cards in the cart
// (docs/gift-cards.md, "Build order", step 4, and #1029, Gift cards and
// one account balance beside farm credit). One test per criterion,
// named for it and numbered as there. Criteria 1 and 2 are pages, in
// e2e/giftcards-cart.criteria.mjs. Criteria 3, 5 and 6 have a face on
// the page too, which that file checks under the same names. Criterion
// 1 also has a test here, for the server's half of the same gate.
//
// The name keeps this file out of `npm test`, which runs *.test.mjs,
// until the feature is built: the implementer renames it to
// giftcards-cart.test.mjs then. Written before the implementation, by
// a different agent. What each test expects is the contract.
//
// Steps 1 to 3 are built elsewhere. The tests lean on their contracts
// as their own criteria tests state them:
// - step 1: credit.grantGiftCard and a `kind` on creditBalance
// - step 2: `use: { credit, giftCard }` on the request, the totals'
//   `credit`, `giftCard` and `giftCardFee`, and payments with
//   `via: "giftcard"` and `via: "credit"`
// - step 3: lib/giftcards.mjs's getCard, cardBalance, redeemCard(stores,
//   { code, email, now }) answering { status: "added" }, and
//   spendCard(stores, number, { amount, note, by, now }), which the
//   CLI's `giftcards redeem` calls. A code is shown as
//   XXXX-XXXX-XXXX-XXXX from the passes' alphabet.
// lib/giftcards.mjs is loaded in each test, so each fails on its own
// while it is missing.
//
// Square is lib/fake-square.mjs, which answers from Square's recorded
// responses and refuses a payment that differs from the total it works
// out for the order it was sent. What it was sent is read back through
// buildOrder (lib/square-shapes.mjs), the builder the fake itself
// calls, with the fake's own settings. Card change orders use the same
// fake.
//
// Where the contract leaves a detail open the test reads either form:
// a card's sale date may be written in any of the forms in DATE_FORMS.
// Copy the tests pin is the approved copy deck's.

import assert from "node:assert/strict";
import {
  readFileSync, readdirSync, statSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";

import discountCodes from "../data/discount-codes.json" with {
  type: "json",
};
import { dollars } from "../assets/scripts/order/lib/totals.mjs";
import { instant, today } from "../assets/scripts/order/lib/zoned.mjs";
import { handle as placeOrder } from "../netlify/functions/orders.mjs";
import { refundOrder } from "../netlify/functions/lib/admin.mjs";
import { createSession } from "../netlify/functions/lib/auth.mjs";
import * as credit from "../netlify/functions/lib/credit.mjs";
import { editOrder } from "../netlify/functions/lib/edit.mjs";
import * as recordedSquare from "../netlify/functions/lib/fake-square.mjs";
import {
  groupOf, joinGroup, setGroupCode,
} from "../netlify/functions/lib/groups.mjs";
import { library } from "../netlify/functions/lib/library.mjs";
import { packingEve } from "../netlify/functions/lib/packing.mjs";
import { addPerk } from "../netlify/functions/lib/perks.mjs";
import {
  getCustomer, getOrder, openOrders, paymentsOf, saveCustomer,
} from "../netlify/functions/lib/records.mjs";
import { mailLinks } from "../netlify/functions/lib/site.mjs";
import { buildOrder } from "../netlify/functions/lib/square.mjs";
import { getCounts, setCount } from "../netlify/functions/lib/stock.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";
import { MORNING, SCHEDULE } from "./schedule-fixture.mjs";

const lib = () => import("../netlify/functions/lib/giftcards.mjs");

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const TZ = "America/New_York";
const at = (day, h = 9, m = 0) => instant(day, h, m, TZ);
// Tuesday 6 October 2026, 9:00 AM. On-farm pickup Wednesday the 7th,
// delivery Thursday the 8th.
const TODAY = "2026-10-06";
const now = at(TODAY);
const THREE_DAYS = "2026-10-09";
const SKU = "NFF-CHK-WHL-35-39"; // $30
const EGGS = "NFF-CHK-EGG-LG"; // $7
const WINGS = "NFF-CHK-WNG-10-19"; // $10
const BUYER = "pat@example.com";
const FARM = "farm@example.com";
const env = {
  FARM_NOTIFICATIONS_EMAIL: FARM,
  DEV_NOTIFICATIONS_EMAIL: "dev@example.com",
  URL: "https://x",
  PICKUP_SCHEDULE: SCHEDULE,
  GIFT_CARD_CODE_SECRET: "test-only-secret",
};
const PICKUP = {
  method: "onfarm", date: "2026-10-07", onfarm: { window: MORNING },
};
const DELIVERY = {
  method: "delivery", date: "2026-10-08",
  delivery: {
    address1: "1 Main St", town: "Foster", zip: "02825", cooler: "Porch",
  },
};
const BOTH = { credit: true, giftCard: true };
const HOST = { group: "vff", round: "2026-10-25", kind: "host" };

// The recipient's subject, naming the buyer by the name at checkout.
const GIFT_SUBJECT = "Pat Example sent you a gift card to North Foster " +
  "Farm";

const NO_EXPIRY = "This gift card has no expiration date and carries no " +
  "fees. Any balance left after a purchase stays available for later use.";

// The ways a sale date may be written, for 2026-10-06.
const DATE_FORMS = [
  "October 6, 2026", "Oct 6, 2026", "Oct. 6, 2026", "6 October 2026",
  "2026-10-06", "10/6/2026", "10/06/2026",
];

// The passes' alphabet (lib/passes.mjs), as step 3 shows a code.
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CHAR = `[${ALPHABET}]`;
const SHOWN = new RegExp(`(?<![A-Z0-9])${CHAR}{4}-${CHAR}{4}-${CHAR}{4}-${
  CHAR}{4}(?![A-Z0-9])`, "g");
const FRAGMENT = /\/gift-cards\/redeem\/#([A-Za-z0-9-]{16,19})/g;

beforeEach(() => recordedSquare.forgetFake());

// --- Requests ---------------------------------------------------------

let keys = 0;
const newKey = () => {
  keys += 1;

  return `4c2a9e1d-7b3f-4d6a-9e8c-${String(keys).padStart(12, "0")}`;
};

const emailed = (amount, over = {}) => ({
  giftCard: {
    amount, by: "email", to: "Robin Example", email: "robin@example.com",
    message: "Happy birthday", ...over,
  },
});
const printed = (amount, over = {}) => ({
  giftCard: { amount, by: "print", to: "Sam Example", message: "Enjoy",
    ...over },
});
const item = (sku, qty = 1) => ({ sku, qty });

// An order as the page posts it. `fulfilment: null` sends none.
const body = (lines, claimedTotal, over = {}) => {
  const { fulfilment = PICKUP, ...rest } = over;

  return {
    idempotencyKey: newKey(),
    attempt: 1,
    customer: {
      firstName: "Pat", lastName: "Example", email: BUYER,
      phone: "401-555-0100", contact: "call",
    },
    lines,
    ...(fulfilment ? { fulfilment } : {}),
    claimedTotal,
    payment: { method: "card", sourceId: "cnon:card-nonce-ok" },
    ...rest,
  };
};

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

// The fake Square, with what it was sent: each order as the fake built
// it, and each refund's amount.
const squareSpy = () => {
  const built = [];
  const refunds = [];
  const square = {
    ...recordedSquare,
    createOrder: async (order, key, options) => {
      built.push(buildOrder(order, "FAKE-CUSTOMER", {
        locationId: "FAKE-LOCATION", catalog: false,
      }));

      return recordedSquare.createOrder(order, key, options);
    },
    refundPayment: async (args) => {
      refunds.push(args.amount);

      return recordedSquare.refundPayment(args);
    },
  };

  return { square, built, refunds };
};

// POST /api/orders. -> { status, data }
const place = async (stores, payload, {
  cookie = null, mail = mailbox().mail, square = squareSpy().square,
  at: when = now,
} = {}) => {
  const res = await placeOrder(new Request("http://x/api/orders", {
    method: "POST",
    headers: {
      "Content-Type": "application/json", ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(payload),
  }), { stores, square, now: when, env, mail, sleep: async () => {} });

  return { status: res.status, data: await res.json() };
};

// Placed and paid, or the test fails here. -> the stored order.
const paid = async (stores, payload, options) => {
  const { status, data } = await place(stores, payload, options);

  assert.equal(status, 200, JSON.stringify(data));

  return getOrder(stores, data.orderId);
};

const signedIn = async (stores, email = BUYER) =>
  `nff_session=${(await createSession(stores, email, { now })).id}`;

const quiet = (t) => {
  for (const level of ["log", "info", "warn", "error"]) {
    t.mock.method(console, level, () => {});
  }
};

// --- Records ----------------------------------------------------------

const cardLines = (order) => order.lines.filter((l) => l.giftCard);
const productLines = (order) => order.lines.filter((l) => !l.giftCard);
const numberOf = (line) => line.card;
const numberTo = (order, email) => numberOf(cardLines(order)
  .find((l) => l.giftCard.email === email));
const printedNumber = (order) => numberOf(cardLines(order)
  .find((l) => l.giftCard.by === "print"));

// An email's plain text on one line, however it wraps.
const flat = (s) => String(s || "").replace(/\s+/g, " ");
const assertReads = (m, wanted, what) => assert.ok(
  flat(m.text).includes(wanted), `${what} reads "${wanted}": ${m.text}`);

// Every card record, and those an order bought.
const allCards = async (stores) => {
  const listed = await stores.orders.list("giftcard/");

  return Promise.all(listed.map(({ key }) => stores.orders.get(key)));
};
const cardsOf = async (stores, id) => (await allCards(stores))
  .filter((c) => c && c.order === id);

const giftBalance = (stores, email) =>
  credit.creditBalance(stores, email, now, "giftcard");

const addressed = (m, email) => [m.to].flat().map(String).join(" ")
  .toLowerCase().includes(email);
const confirmationOf = (sent) => sent.find((m) => addressed(m, BUYER)
  && /confirmed/i.test(m.subject));
const farmNoticeOf = (sent) => sent.find((m) => addressed(m, FARM)
  && /^New order/.test(m.subject));

// The codes an email shows, in its text, its HTML or its redeem link.
const codesIn = (m) => {
  const text = `${m.text || ""} ${m.html || ""}`;
  const linked = [...text.matchAll(FRAGMENT)].map(([, code]) => code);

  return [...new Set([...text.match(SHOWN) || [], ...linked])];
};

// Whether a code the email shows redeems to `email`'s account.
const redeemsFrom = async (stores, m, email, when = now) => {
  const { redeemCard } = await lib();

  for (const code of codesIn(m)) {
    const answer = await redeemCard(stores, { code, email, now: when });

    if (answer && answer.status === "added") return true;
  }

  return false;
};

// "$50" and not "$500" or "$50.50".
const amountRe = (cents) => new RegExp(
  `${dollars(cents).replaceAll("$", "\\$")}(?:\\.00)?(?![\\d.]\\d)`
);

// --- PDFs -------------------------------------------------------------

// Windows-1252's 0x80..0x9f that a PDF's text is likely to hold.
const WIN = {
  0x80: "€", 0x85: "…", 0x91: "‘", 0x92: "’", 0x93: "“", 0x94: "”",
  0x95: "•", 0x96: "–", 0x97: "—",
};
const ESCAPES = { n: "\n", r: "\r", t: "\t" };

const unescapePdf = (s) => s.replace(/\\([0-7]{1,3}|[\s\S])/g,
  (all, c) => (/^[0-7]/.test(c)
    ? WIN[parseInt(c, 8)] || String.fromCharCode(parseInt(c, 8))
    : ESCAPES[c] || c));
const hexText = (h) => Buffer.from(h.replace(/[^0-9A-Fa-f]/g, ""), "hex")
  .toString("latin1");
const LITERAL = /\(((?:\\[\s\S]|[^\\)])*)\)/g;
const SHOWS = new RegExp("(\\((?:\\\\[\\s\\S]|[^\\\\)])*\\)|" +
  "<[0-9A-Fa-f\\s]*>)\\s*Tj|\\[((?:[^\\]\\\\]|\\\\[\\s\\S])*)\\]\\s*TJ", "g");

const shownIn = (content) => [...content.matchAll(SHOWS)]
  .map(([, one, many]) => {
    if (one && one.startsWith("<")) return hexText(one.slice(1, -1));
    if (one) return unescapePdf(one.slice(1, -1));

    return [...many.matchAll(LITERAL)].map(([, s]) => unescapePdf(s))
      .join("");
  });

// A stream that holds a font or a picture, not words on the page.
const NOT_TEXT = new RegExp("/Length[123]\\b|/FontFile|/Subtype\\s*/" +
  "(?:Image|Type1C|CIDFontType0C|OpenType|XML)");

const inflated = (data) => {
  try {
    return inflateSync(Buffer.from(data, "latin1")).toString("latin1");
  } catch {
    return "";
  }
};

// Every content stream, each read from its object's dictionary to its
// endstream, and inflated where the dictionary says it was deflated.
const contentsOf = (bytes) => {
  const raw = bytes.toString("latin1");
  const out = [];

  for (const found of raw.matchAll(/(?<!end)stream\r?\n/g)) {
    const start = found.index + found[0].length;
    const dict = raw.slice(raw.lastIndexOf("obj", found.index), found.index);
    const data = raw.slice(start, raw.indexOf("endstream", start));

    if (NOT_TEXT.test(dict)) continue;
    out.push(/FlateDecode/.test(dict) ? inflated(data) : data);
  }

  return out;
};

const pdfBytes = (attachment) => Buffer.from(attachment.content, "base64");
// The words a PDF shows, one space between each piece, so a sentence
// reads whole whatever its line breaks.
const pdfText = (attachment) => contentsOf(pdfBytes(attachment))
  .flatMap(shownIn).join(" ").replace(/\s+/g, " ");

const attachmentsOf = (m) => (Array.isArray(m && m.attachments)
  ? m.attachments : []);
const attachmentNamed = (m, filename) => attachmentsOf(m)
  .find((a) => a.filename === filename);

const assertPdf = (attachment, what) => {
  assert.ok(attachment, `${what} is attached`);
  assert.equal(pdfBytes(attachment).subarray(0, 5).toString("latin1"),
    "%PDF-", `${what} is a PDF`);
};

// --- Square -----------------------------------------------------------

// Square applies an order-scope discount to every line, and a
// line-item one to the lines that name it in applied_discounts. Taxes
// work the same way. On an order with a card line every discount is
// line-item scope and applied to product lines, never to a card.
const reaches = (rule, line, applied) => rule.scope !== "LINE_ITEM"
  || (line[applied] || []).some((a) => [a.discount_uid, a.tax_uid]
    .includes(rule.uid));

const giftLineOf = (built, number) => built.line_items
  .filter((l) => l.name === `Gift card No. ${number}`);

const assertOutsideEveryDiscount = (built, number, what) => {
  const [line] = giftLineOf(built, number);
  const products = built.line_items
    .filter((l) => !String(l.name).startsWith("Gift card No. "));

  for (const d of built.discounts || []) {
    assert.equal(d.scope, "LINE_ITEM", `${what}: "${d.name}" is line-item`);
    assert.equal(reaches(d, line, "applied_discounts"), false,
      `${what}: the discount "${d.name}" reaches card ${number}`);
    assert.ok(products.some((p) => reaches(d, p, "applied_discounts")),
      `${what}: the discount "${d.name}" applies to the products`);
  }
  for (const tax of built.taxes || []) {
    assert.equal(reaches(tax, line, "applied_taxes"), false,
      `${what}: the tax "${tax.name}" reaches card ${number}`);
  }
  assert.deepEqual(line.applied_taxes || [], [], `${what}: untaxed`);
};

// --- 1 ----------------------------------------------------------------

test("1. The order page offers a gift card. Choosing it opens a dialog " +
  "that takes a whole-dollar amount within the caps, by preset or typed, " +
  "and how the card travels: by email (a name, an email address, an " +
  "optional message of 300 characters or fewer, a send day from today to " +
  "one year out) or printed (a name, an optional message). The send day " +
  "starts as today, and a card set up without touching it is sent when " +
  "the order is paid.", async (t) => {
  quiet(t);

  // The server holds the card line to the dialog's rules: a bad one
  // answers 422 with errors.giftCard, and nothing is charged.
  const bad = {
    "an amount of 0": emailed(0),
    "a negative amount": emailed(-5),
    "an amount of 501": emailed(501),
    "a fraction": emailed(12.5),
    "an empty amount": emailed(""),
    "no amount": emailed(undefined),
    "a message of 301 characters": emailed(50, { message: "x".repeat(301) }),
    "a send day before today": emailed(50, { on: "2026-10-05" }),
    "a send day past a year out": emailed(50, { on: "2027-10-07" }),
    "a send day that is no date": emailed(50, { on: "soon" }),
    "no name, by email": emailed(50, { to: "" }),
    "no email address, by email": emailed(50, { email: "" }),
    "an email address that is none": emailed(50, { email: "robin" }),
    "no name, printed": printed(50, { to: "" }),
    "a way that is neither": emailed(50, { by: "fax" }),
  };

  for (const [what, line] of Object.entries(bad)) {
    const stores = testStores();
    const spy = squareSpy();
    const { status, data } = await place(stores, body([line], 5000, {
      fulfilment: line.giftCard.by === "print" ? PICKUP : null,
    }), { square: spy.square });

    assert.equal(status, 422, `${what}: ${JSON.stringify(data)}`);
    assert.ok(data.errors && data.errors.giftCard, `${what}: errors.giftCard`);
    assert.deepEqual(spy.built, [], `${what}: nothing went to Square`);
    assert.deepEqual(await allCards(stores), [], `${what}: no card`);
  }

  // The caps' ends, a message of 300 characters, a send day a year out
  // and today's, and a printed card with no message.
  const good = [
    ["$1", emailed(1), 100, null],
    ["$500", emailed(500), 50_000, null],
    ["300 characters", emailed(50, { message: "x".repeat(300) }), 5000,
      null],
    ["a year out", emailed(50, { on: "2027-10-06" }), 5000, null],
    ["today", emailed(50, { on: TODAY }), 5000, null],
    ["printed", printed(25, { message: undefined }), 2500, PICKUP],
  ];

  for (const [what, line, cents, fulfilment] of good) {
    const stores = testStores();
    const order = await paid(stores, body([line], cents, { fulfilment }));
    const [stored] = cardLines(order);

    assert.equal(stored.giftCard.amount, cents, `${what}: cents stored`);
    assert.equal((await cardsOf(stores, order.id)).length, 1, what);
  }

  // Set up without touching the send day: sent as the payment lands.
  const stores = testStores();
  const { sent, mail } = mailbox();

  await paid(stores, body([emailed(50)], 5000, { fulfilment: null }),
    { mail });
  assert.equal(sent.filter((m) => addressed(m, "robin@example.com")).length,
    1, "the card went out with the order's payment");
});

// --- 3 ----------------------------------------------------------------

test("3. A card line adds its amount to the total and to nothing else: no " +
  "discount, tier, member price, perk or code applies to it, it does not " +
  "count toward the delivery minimum or free delivery, and it holds no " +
  "stock.", async (t) => {
  quiet(t);

  // The tier: $60 of products takes $5 off. With the card counted it
  // would be $110 and $10.
  const tier = await paid(testStores(), body([item(SKU, 2), printed(50)],
    10_500));

  assert.equal(tier.totals.discountAmount, 500, "the tier on products");
  assert.equal(tier.totals.giftCards, 5000);
  assert.equal(tier.totals.subtotal, 6000, "the subtotal is products only");
  assert.equal(tier.totals.total, 10_500);

  // A discount group's percentage: 20% of $30, not of $80.
  const grouped = testStores();
  const cookie = await signedIn(grouped);

  await saveCustomer(grouped, {
    ...(await getCustomer(grouped, BUYER)), discountGroup: "wholesale",
  });

  const group = await paid(grouped, body([item(SKU), printed(50)], 7400),
    { cookie });

  assert.equal(group.totals.discountAmount, 600, "20% of the products");
  assert.equal(group.totals.total, 7400);

  // A code worth $20 stops at the $7 of products: the card is whole.
  const code = { code: "GIFTTEST", label: "Test code", off: 20 };

  discountCodes.codes.push(code);
  t.after(() => discountCodes.codes.splice(
    discountCodes.codes.indexOf(code), 1));

  const coded = await paid(testStores(), body([item(EGGS), printed(50)],
    5000, { code: "GIFTTEST" }));

  assert.equal(coded.totals.discountAmount, 700, "the code on products");
  assert.equal(coded.totals.total, 5000);

  // A member's price: the chicken at $25 for the group, the card at $50.
  const members = testStores();

  await setGroupCode(members, "vff", { code: "GYM-2026", now });

  const memberCookie = await signedIn(members);

  await joinGroup(members, BUYER, "vff", { now });

  const prices = groupOf("vff").priceLock.prices;
  const retail = prices[SKU];

  prices[SKU] = 25;
  t.after(() => {
    prices[SKU] = retail;
  });

  const member = await paid(members, body([item(SKU), printed(50)], 7500),
    { cookie: memberCookie });

  assert.equal(member.totals.discountAmount, 500, "the member price");
  assert.deepEqual(member.totals.lockLines.map((l) => l.sku), [SKU]);
  assert.equal(member.totals.total, 7500);

  // The family perk takes every product off, and the card is still due.
  const family = testStores();
  const familyCookie = await signedIn(family);

  await addPerk(family, BUYER, "family", {
    start: "2026-10-01", by: "james", owner: true, now,
  });

  const perk = await paid(family, body([item(SKU), printed(50)], 5000),
    { cookie: familyCookie });

  assert.equal(perk.totals.discountAmount, 3000, "the perk on products");
  assert.equal(perk.totals.total, 5000);
  assert.deepEqual(paymentsOf(perk).map((p) => p.amount), [5000]);

  // The delivery minimum: $30 of products and a $25 card is refused.
  const short = await place(testStores(), body([item(SKU), emailed(25)],
    6000, { fulfilment: DELIVERY }));

  assert.equal(short.status, 422, JSON.stringify(short.data));
  assert.ok(short.data.errors["delivery.minimum"], "under the minimum");

  // Free delivery: $120 of products and a $50 card still pay the fee.
  const fee = await paid(testStores(), body([item(SKU, 4), emailed(50)],
    16_500, { fulfilment: DELIVERY }));

  assert.equal(fee.totals.deliveryFee, 500, "the fee stands");
  assert.equal(fee.totals.total, 16_500);

  // Stock: the chicken's count moves and nothing else is held.
  const stocked = testStores();

  await setCount(stocked, SKU, 6);

  const before = Object.keys(await getCounts(stocked));

  await paid(stocked, body([item(SKU), emailed(50)], 8000));
  assert.equal((await getCounts(stocked))[SKU], 5);
  assert.deepEqual(Object.keys(await getCounts(stocked)), before);

  const snapshot = async (stores) => Object.fromEntries(await Promise.all(
    (await stores.stock.list("")).map(async ({ key }) => [key,
      await stores.stock.get(key)])
  ));
  const cardsOnly = testStores();

  await setCount(cardsOnly, SKU, 6);

  const untouched = await snapshot(cardsOnly);

  await paid(cardsOnly, body([emailed(50), emailed(25, {
    email: "kit@example.com",
  })], 7500, { fulfilment: null }));
  assert.deepEqual(await snapshot(cardsOnly), untouched, "no stock held");
});

// --- 4 ----------------------------------------------------------------

test("4. Store credit and gift card money never pay for a card line.",
  async (t) => {
    quiet(t);

    const holder = async (store = 10_000) => {
      const stores = testStores();
      const cookie = await signedIn(stores);

      await credit.grantCredit(stores, BUYER, {
        amount: store, from: HOST, now, timeZone: TZ,
      });
      await credit.grantGiftCard(stores, BUYER, {
        amount: 10_000, card: "2026-900", now,
      });

      return { stores, cookie };
    };
    const balances = async (stores) => ({
      credit: await credit.creditBalance(stores, BUYER, now),
      giftCard: await giftBalance(stores, BUYER),
    });

    // A delivery: $55 of products after the tier, the $5 fee and a $25
    // card. $58 of store credit takes the products and $3 of the fee,
    // gift card money the other $2, and the card is paid in money though
    // $98 of gift card money is left.
    const one = await holder(5800);
    const spy = squareSpy();
    const order = await paid(one.stores, body([item(SKU, 2), printed(25)],
      2500, { fulfilment: DELIVERY, use: BOTH }),
    { cookie: one.cookie, square: spy.square });

    assert.deepEqual([order.totals.credit, order.totals.creditFee,
      order.totals.giftCard, order.totals.giftCardFee],
    [5800, 300, 200, 200], "credit, creditFee, giftCard, giftCardFee");
    assert.equal(order.totals.total, 2500, "the card is due as money");
    assert.deepEqual(paymentsOf(order).map((p) => [p.via, p.amount]),
      [["square", 2500], ["giftcard", 200], ["credit", 5800]]);
    assert.deepEqual(await balances(one.stores),
      { credit: 0, giftCard: 9800 });

    // In Square, neither balance's discount reaches the card's line.
    const [built] = spy.built;
    const [number] = cardLines(order).map(numberOf);

    assert.equal(recordedSquare.squareTotal(built), 2500);
    assertOutsideEveryDiscount(built, number, "balances");

    // Cards alone: the whole amount is money, and neither balance moves.
    const two = await holder();
    const cards = await paid(two.stores, body([emailed(50)], 5000, {
      fulfilment: null, use: BOTH,
    }), { cookie: two.cookie });

    assert.equal(cards.totals.credit || 0, 0);
    assert.equal(cards.totals.giftCard || 0, 0);
    assert.equal(cards.totals.total, 5000);
    assert.deepEqual(paymentsOf(cards).map((p) => [p.via, p.amount]),
      [["square", 5000]]);
    assert.deepEqual(await balances(two.stores),
      { credit: 10_000, giftCard: 10_000 });
  });

// --- 5 ----------------------------------------------------------------

test("5. An order holding only emailed cards asks for no pickup or " +
  "delivery, is recorded with `fulfilment.method: \"email\"`, and closes " +
  "itself once its cards are sent.", async (t) => {
  quiet(t);

  const { sendDueCards } = await lib();
  const { mail } = mailbox();

  // No pickup, date or address in the request. Sent today, so closed.
  const stores = testStores();
  const sentToday = await paid(stores, body([emailed(50), emailed(25, {
    email: "kit@example.com", on: TODAY,
  })], 7500, { fulfilment: null }), { mail });

  assert.equal(sentToday.fulfilment.method, "email");
  assert.equal(sentToday.status, "fulfilled", "closed once sent");
  assert.ok(!(await openOrders(stores)).some((o) => o.id === sentToday.id),
    "nothing left open for the farm");

  // Nothing for the farm to pack either.
  const packed = mailbox();

  await packingEve(stores, {
    env, mail: packed.mail, now: at(TODAY, 15),
    fetchImpl: async () => new Response("OK"),
  });
  for (const m of packed.sent) {
    const text = [m.subject, m.text, ...attachmentsOf(m).map(pdfText)]
      .join(" ");

    assert.ok(!text.includes(sentToday.id), "no packing slip for it");
  }

  // A later send day keeps it open until that card is sent.
  const later = await paid(stores, body([emailed(40, {
    email: "lee@example.com", on: THREE_DAYS,
  })], 4000, { fulfilment: null }), { mail });

  assert.equal(later.fulfilment.method, "email");
  assert.equal(later.status, "paid");
  assert.ok((await openOrders(stores)).some((o) => o.id === later.id));

  await sendDueCards(stores, { now: at(THREE_DAYS), mail, env });

  assert.equal((await getOrder(stores, later.id)).status, "fulfilled");
  assert.ok(!(await openOrders(stores)).some((o) => o.id === later.id));
});

// --- 6 ----------------------------------------------------------------

test("6. An order with a printed card needs a pickup or delivery, and " +
  "its delivery minimum is met by products alone.", async (t) => {
  quiet(t);

  // None given: refused, and no card.
  const none = testStores();
  const refused = await place(none, body([printed(50)], 5000, {
    fulfilment: null,
  }));

  assert.equal(refused.status, 422, JSON.stringify(refused.data));
  assert.ok(Object.keys(refused.data.errors || {})
    .some((k) => /^(fulfilment|onfarm|delivery)\b/.test(k)),
  JSON.stringify(refused.data.errors));
  assert.deepEqual(await allCards(none), []);

  // A pickup: an ordinary order, open for the farm to hand over.
  const stores = testStores();
  const pickup = await paid(stores, body([printed(50)], 5000));

  assert.equal(pickup.fulfilment.method, "onfarm");
  assert.equal(pickup.status, "paid");
  assert.ok((await openOrders(stores)).some((o) => o.id === pickup.id));

  // A delivery: products alone meet the minimum, or it is refused.
  for (const [what, lines] of [
    ["a card alone", [printed(50)]],
    ["$30 of products and a card", [item(SKU), printed(50)]],
  ]) {
    const { status, data } = await place(testStores(), body(lines, 8500, {
      fulfilment: DELIVERY,
    }));

    assert.equal(status, 422, `${what}: ${JSON.stringify(data)}`);
    assert.ok(data.errors["delivery.minimum"], what);
  }

  const met = await paid(testStores(), body([item(SKU), item(WINGS),
    printed(50)], 9500, { fulfilment: DELIVERY }));

  assert.equal(met.fulfilment.method, "delivery");
  assert.equal(met.totals.total, 9500, "$40, the $5 fee and the card");
});

// --- 7 ----------------------------------------------------------------

test("7. A paid order issues one card for each card line, with its " +
  "number, receipt number, value, date, state and the order's id, and " +
  "Square's order holds one untaxed line for each, named for its number " +
  "and outside every discount.", async (t) => {
  quiet(t);

  const { getCard } = await lib();
  const stores = testStores();
  const spy = squareSpy();
  // $60 of products less the $5 tier, a $50 card by email and a $25
  // one printed.
  const order = await paid(stores, body([item(SKU, 2), emailed(50),
    printed(25)], 13_000), { square: spy.square });
  const lines = cardLines(order);
  const numbers = lines.map(numberOf);

  assert.equal(lines.length, 2);
  assert.equal(new Set(numbers).size, 2, "a number each");
  assert.equal(order.totals.giftCards, 7500);
  assert.deepEqual((await cardsOf(stores, order.id)).map((c) => c.number)
    .sort(), [...numbers].sort(), "one card for each line");

  for (const line of lines) {
    const number = numberOf(line);
    const card = await getCard(stores, number);

    assert.match(number, /^2026-\d{3}$/);
    assert.equal(card.number, number);
    assert.equal(card.receipt, `GC-${number}`);
    assert.equal(card.amount, line.giftCard.amount);
    assert.equal(today(new Date(card.soldAt), TZ), TODAY, "sold today");
    assert.equal(card.state, "RI");
    assert.equal(card.order, order.id);
    assert.equal(card.origin, "site");
    assert.equal(card.by, line.giftCard.by);
  }

  // Square: the products, then one line per card, at its value.
  assert.equal(spy.built.length, 1);

  const [built] = spy.built;

  for (const line of lines) {
    const number = numberOf(line);
    const found = giftLineOf(built, number);

    assert.equal(found.length, 1, `one line for ${number}`);
    assert.equal(found[0].quantity, "1");
    assert.equal(found[0].base_price_money.amount, line.giftCard.amount);
    assertOutsideEveryDiscount(built, number, "the tier");
  }
  assert.equal(built.line_items.length, productLines(order).length + 2);
  assert.ok((built.discounts || []).length > 0, "the tier went to Square");
  assert.equal(recordedSquare.squareTotal(built), 13_000);
});

// --- 8 ----------------------------------------------------------------

test("8. A declined payment issues no card. A retry under the same key " +
  "issues each card once.", async (t) => {
  quiet(t);

  const stores = testStores();
  const payload = body([item(SKU), emailed(50), printed(25)], 10_500);
  const declined = await place(stores, {
    ...payload, payment: { method: "card", sourceId: "fake:CARD_DECLINED" },
  });

  assert.equal(declined.status, 402, JSON.stringify(declined.data));
  assert.deepEqual(await allCards(stores), [], "no card");

  // The customer tries another card: the same submission, attempt 2.
  const retry = { ...payload, attempt: 2 };
  const first = await paid(stores, retry);
  const numbers = cardLines(first).map(numberOf);

  assert.equal(new Set(numbers).size, 2);
  assert.equal((await allCards(stores)).length, 2, "one card per line");

  // The answer was lost and the page sends the same submission again.
  const again = await place(stores, retry);

  assert.equal(again.status, 200, JSON.stringify(again.data));
  assert.equal(again.data.orderId, first.id);
  assert.deepEqual(cardLines(await getOrder(stores, first.id))
    .map(numberOf), numbers, "the same number each");
  assert.equal((await allCards(stores)).length, 2, "still one per line");
});

// --- 9 ----------------------------------------------------------------

test("9. The buyer's confirmation lists each card by number and attaches " +
  "a numbered receipt PDF for each, naming the receipt number, card " +
  "number, value, date and state of sale, and the no-expiry line.",
async (t) => {
  quiet(t);

  const stores = testStores();
  const { sent, mail } = mailbox();
  const order = await paid(stores, body([item(SKU), emailed(50),
    printed(25), emailed(40, {
      to: "Lee Example", email: "lee@example.com", on: THREE_DAYS,
    })], 14_500), { mail });
  const confirmation = confirmationOf(sent);
  const lines = cardLines(order);

  assert.ok(confirmation, "the confirmation went to the buyer");
  for (const wanted of [
    `1 × Gift card No. ${numberTo(order, "robin@example.com")}, $50, to ` +
      "Robin Example (robin@example.com) by email today",
    `1 × Gift card No. ${numberTo(order, "lee@example.com")}, $40, to ` +
      "Lee Example (lee@example.com) by email on Friday, October 9",
    `1 × Gift card No. ${printedNumber(order)}, $25, printed for Sam ` +
      "Example",
  ]) {
    assertReads(confirmation, wanted, "the confirmation");
  }
  assert.deepEqual(attachmentsOf(confirmation)
    .map((a) => a.filename).filter((f) => f.startsWith("receipt-")).sort(),
  lines.map((l) => `receipt-GC-${numberOf(l)}.pdf`).sort(),
  "one receipt per card");

  for (const line of lines) {
    const number = numberOf(line);
    const receipt = attachmentNamed(confirmation, `receipt-GC-${number}.pdf`);

    assert.ok(confirmation.text.includes(number), `${number} in the text`);
    assert.ok(confirmation.html.includes(number), `${number} in the HTML`);
    assertPdf(receipt, `the receipt for ${number}`);

    const text = pdfText(receipt);

    assert.ok(text.includes(`GC-${number}`), `receipt number: ${text}`);
    assert.ok(text.replace(`GC-${number}`, "").includes(number),
      `card number: ${text}`);
    assert.match(text, amountRe(line.giftCard.amount), "value");
    assert.ok(DATE_FORMS.some((d) => text.includes(d)), `date: ${text}`);
    assert.match(text, /\bRI\b|Rhode Island/, "state");
    assert.ok(text.includes(NO_EXPIRY), `the no-expiry line: ${text}`);
  }
});

// --- 10 ---------------------------------------------------------------

test("10. An emailed card reaches its recipient once, with a working " +
  "code: at once when its send day is today, otherwise on its day and " +
  "not before.", async (t) => {
  quiet(t);

  const { getCard, sendDueCards } = await lib();
  const stores = testStores();
  const { sent, mail } = mailbox();
  const to = (email) => sent.filter((m) => addressed(m, email));

  // Today: no send day given, and today's given. Sent with the payment.
  await paid(stores, body([emailed(50), emailed(25, {
    email: "kit@example.com", on: TODAY,
  })], 7500, { fulfilment: null }), { mail });

  for (const [email, cents] of [["robin@example.com", 5000],
    ["kit@example.com", 2500]]) {
    assert.equal(to(email).length, 1, `${email}: sent once, at once`);
    assert.equal(to(email)[0].subject, GIFT_SUBJECT, `${email}: subject`);
    assertReads(to(email)[0], "Pat Example", `${email}: the giver`);
    assert.ok(await redeemsFrom(stores, to(email)[0], email),
      `${email}: the code works`);
    assert.equal(await giftBalance(stores, email), cents);
  }
  assert.deepEqual(await sendDueCards(stores, {
    now: at(TODAY, 9, 15), mail, env,
  }), [], "nothing more to send");
  assert.equal(to("robin@example.com").length, 1);
  assert.equal(to("kit@example.com").length, 1);

  // Three days out: not the day before, late or early, then on its day,
  // once.
  const later = await paid(stores, body([emailed(40, {
    email: "lee@example.com", on: THREE_DAYS,
  })], 4000, { fulfilment: null }), { mail });
  const [number] = cardLines(later).map(numberOf);

  assert.equal(to("lee@example.com").length, 0, "not at payment");
  assert.equal((await getCard(stores, number)).status, "pending");
  for (const before of [at("2026-10-08"), at("2026-10-08", 23, 30)]) {
    assert.deepEqual(await sendDueCards(stores, {
      now: before, mail, env,
    }), [], `not at ${before.toISOString()}`);
  }
  assert.equal(to("lee@example.com").length, 0, "not before its day");

  assert.deepEqual(await sendDueCards(stores, {
    now: at(THREE_DAYS), mail, env,
  }), [number], "sent on its day");
  assert.deepEqual(await sendDueCards(stores, {
    now: at(THREE_DAYS, 9, 15), mail, env,
  }), [], "and not again");
  assert.equal(to("lee@example.com").length, 1, "once");
  assert.equal(to("lee@example.com")[0].subject, GIFT_SUBJECT);
  assertReads(to("lee@example.com")[0], "Pat Example", "the giver");
  assert.equal((await getCard(stores, number)).status, "active");
  assert.ok(await redeemsFrom(stores, to("lee@example.com")[0],
    "lee@example.com", at(THREE_DAYS)), "the code works");
});

// --- 11 ---------------------------------------------------------------

test("11. A printed card's PDF goes to the farm with the order notice, " +
  "and the packing slip lists the card by number.", async (t) => {
  quiet(t);

  const stores = testStores();
  const { sent, mail } = mailbox();
  // A printed card and one by email today.
  const order = await paid(stores, body([item(SKU), printed(25),
    emailed(50)], 10_500), { mail });
  const number = printedNumber(order);
  const notice = farmNoticeOf(sent);
  const pdf = notice && attachmentNamed(notice, `gift-card-${number}.pdf`);

  assert.ok(notice, "the farm's order notice was sent");
  assertReads(notice, `1 × Gift card No. ${number}, printed for Sam ` +
    "Example ($25)", "the farm's notice");
  assertReads(notice, "1 × Gift card No. " +
    `${numberTo(order, "robin@example.com")}, to Robin Example ` +
    "(robin@example.com) by email today ($50)", "the farm's notice");
  assertPdf(pdf, "the card's PDF on the farm's notice");
  assert.ok(pdfText(pdf).includes(number), "the card shows its number");

  // The 3 PM packet for tomorrow's pickup.
  const packed = mailbox();

  await packingEve(stores, {
    env, mail: packed.mail, now: at(TODAY, 15),
    fetchImpl: async () => new Response("OK"),
  });

  const slips = packed.sent.flatMap(attachmentsOf).map(pdfText)
    .filter((text) => text.includes(order.id));

  assert.equal(slips.length, 1, "the order's slip was sent");
  assert.ok(slips[0].includes(number), `the slip lists ${number}`);
});

// --- 12 ---------------------------------------------------------------

test("12. Refunding an order voids each of its cards that is unspent and " +
  "not added to an account, and refunds its amount. A card added or " +
  "spent stays good and is left out of the refund.", async (t) => {
  quiet(t);

  const { cardBalance, getCard, spendCard } = await lib();
  const stores = testStores();
  const { sent, mail } = mailbox();
  // $30 of products and three $25 cards: Robin's untouched, Kit's added
  // to Kit's account, Lee's partly spent at the farm.
  const order = await paid(stores, body([item(SKU), emailed(25),
    emailed(25, { email: "kit@example.com" }),
    emailed(25, { email: "lee@example.com" })], 10_500), { mail });
  const numberFor = (email) => numberOf(cardLines(order)
    .find((l) => l.giftCard.email === email));
  const [untouched, added, spent] = ["robin@example.com", "kit@example.com",
    "lee@example.com"].map(numberFor);
  const kit = sent.find((m) => addressed(m, "kit@example.com"));

  assert.ok(await redeemsFrom(stores, kit, "kit@example.com"));
  // What `giftcards redeem <number> --amount 10` does.
  await spendCard(stores, spent, {
    amount: 1000, note: "at the stall", by: "farm", now,
  });

  const spy = squareSpy();

  await refundOrder(stores, order.id, {
    now: at(TODAY, 10), env, square: spy.square,
  });

  assert.equal(spy.refunds.reduce((sum, cents) => sum + cents, 0), 5500,
    "the products and Robin's card");
  assert.equal((await getCard(stores, untouched)).status, "void");
  assert.notEqual((await getCard(stores, added)).status, "void");
  assert.notEqual((await getCard(stores, spent)).status, "void");
  assert.equal(cardBalance(await getCard(stores, spent)), 1500,
    "Lee's card keeps what is left on it");
  assert.equal(await giftBalance(stores, "kit@example.com"), 2500,
    "Kit's account keeps the card's value");
});

// --- 13 ---------------------------------------------------------------

test("13. Change items leaves a paid order's card lines as they were.",
  async (t) => {
    quiet(t);

    const { getCard } = await lib();
    const stores = testStores();
    // $60 of products less the $5 tier, and a $50 printed card.
    const order = await paid(stores, body([item(SKU, 2), printed(50)],
      10_500));
    const before = cardLines(order);
    const [number] = before.map(numberOf);
    const customer = { email: BUYER, name: "Pat Example" };
    const options = {
      now, env, mail: mailbox().mail, square: squareSpy().square,
      sleep: async () => {},
    };
    const card = { method: "card", sourceId: "cnon:card-nonce-ok" };
    const unchanged = async (what) => {
      const record = await getOrder(stores, order.id);

      assert.deepEqual(record.lines, order.lines, `${what}: the lines`);
      assert.equal(record.totals.total, 10_500, `${what}: the total`);
      assert.deepEqual(paymentsOf(record).map((p) => p.amount), [10_500],
        `${what}: nothing charged or refunded`);
    };

    // Any change to a card line is refused, and nothing moves.
    const refused = {
      "another amount": {
        lines: [item(SKU, 2), { ...before[0], giftCard: {
          ...before[0].giftCard, amount: 10_000,
        } }],
        claimedTotal: 15_500, payment: card,
      },
      "the card removed": { lines: [item(SKU, 2)], claimedTotal: 5500 },
      "a card added": {
        lines: [item(SKU, 2), ...before, printed(25)],
        claimedTotal: 13_000, payment: card,
      },
    };

    for (const [what, change] of Object.entries(refused)) {
      const answer = await editOrder(stores, customer, order.id, {
        idempotencyKey: `gift-card-edit-${what.replaceAll(" ", "-")}`,
        ...change,
      }, options);

      assert.equal(answer.ok, false, `${what}: refused`);
      assert.equal(answer.status, 422, `${what}: 422`);
      assert.ok(answer.errors && answer.errors.giftCard,
        `${what}: errors.giftCard, ${JSON.stringify(answer.errors)}`);
      await unchanged(what);
    }

    // A third chicken, the card line sent as the order holds it: $85 of
    // products after the tier, and $30 more to pay.
    const more = await editOrder(stores, customer, order.id, {
      idempotencyKey: "gift-card-edit-products", claimedTotal: 13_500,
      lines: [item(SKU, 3), ...before], payment: card,
    }, options);

    assert.equal(more.ok, true, JSON.stringify(more.errors));

    const changed = await getOrder(stores, order.id);

    assert.deepEqual(cardLines(changed), before, "the card line as it was");
    assert.equal(changed.totals.giftCards, 5000);
    assert.equal(changed.totals.total, 13_500);
    assert.deepEqual(paymentsOf(changed).map((p) => p.amount),
      [10_500, 3000], "only the products' difference was charged");
    assert.equal((await getCard(stores, number)).amount, 5000);
  });

// --- 14 ---------------------------------------------------------------

// What would give a card an expiry date or a fee: the words for an
// expiry, a fee or a recurring charge.
const EXPIRY_OR_FEE = new RegExp("\\b(?:expir(?:e|es|ed|ing|y|ation)|" +
  "(?:valid|good) (?:until|through|thru)|use (?:it )?by|dormancy|" +
  "inactivity|fees?|(?:service|monthly) charges?|surcharges?)\\b", "i");

// What is allowed: the no-expiry line, a sentence that says there is no
// expiry or fee, and the order's own delivery and outside-area fees
// (which credit may pay). Credit never expires, whatever its source,
// so a sentence about credit is held to the same words.
const ALLOWED = [
  /\bno (?:expiration|expiry)(?: date)?\b/gi,
  /\bnever expires?\b/gi,
  /\b(?:does not|doesn['’]t|will not|won['’]t|cannot|can['’]t) expire\b/gi,
  /\b(?:carries |charges |with )?no fees?\b/gi,
  /\bwithout (?:an? |any )?(?:expiration|expiry|fees?)(?: date)?\b/gi,
  /\b(?:delivery|outside-area|area) fees?\b/gi,
];

const sentences = (text) => String(text || "")
  .split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);

// The sentences of `text` that give an expiry or a fee. `scope`, when
// given, limits the scan to the sentences it matches.
const offending = (text, scope = null) => sentences(String(text || "")
  .split(NO_EXPIRY).join(" "))
  .filter((s) => !scope || scope.test(s))
  .filter((s) => EXPIRY_OR_FEE.test(ALLOWED
    .reduce((rest, re) => rest.replace(re, " "), s)));

const htmlText = (html) => String(html || "")
  .replace(/<(?:br|\/(?:p|li|tr|td|div|h\d|table))\b[^>]*>/gi, "\n")
  .replace(/<[^>]+>/g, " ").replace(/&nbsp;|&#160;/g, " ")
  .replace(/&#39;|&rsquo;/g, "'").replace(/&amp;/g, "&");

// A sentence about a gift card or credit, which gift card money is
// part of: it names one or a card's number.
const ABOUT_A_CARD = /gift card|\bcredit\b(?! card)|\b\d{4}-\d{3}\b/i;

// A page's line about a gift card or credit.
const ABOUT_A_PAGE = /gift|\bcredit\b(?! card)/i;

// A gift card email is read whole. Any other, an order's, is read only
// where it speaks of a card or credit, since a delivery fee is its own
// business.
const emailFindings = (m) => {
  const scope = /gift card/i.test(m.subject) ? null : ABOUT_A_CARD;

  return [...offending(m.text, scope), ...offending(htmlText(m.html), scope)]
    .map((s) => `${m.subject}: ${s}`);
};

// Comments are not pages.
const uncommented = (text) => text
  .replace(/\{\{-?\s*\/\*[\s\S]*?\*\/\s*-?\}\}/g, " ")
  .replace(/<!--[\s\S]*?-->/g, " ")
  .replace(/\/\*[\s\S]*?\*\//g, " ")
  .replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");

const filesUnder = (dir) => {
  const full = join(root, dir);

  try {
    statSync(full);
  } catch {
    return [];
  }

  return readdirSync(full, { recursive: true })
    .map((f) => join(full, f))
    .filter((f) => statSync(f).isFile());
};

const HOOKS = /data-buy-gift-card|data-gift-|buyGiftCard|giftDialog/;

// The pages' sources: a file named for gift cards, read whole, and any
// other that holds the gift card hooks, read where it speaks of a gift
// card or credit (the order page's own fees are its business).
const pageFindings = () => {
  const scanned = [];
  const found = [];

  for (const file of ["layouts", "content", "assets/scripts", "i18n"]
    .flatMap(filesUnder)) {
    const name = relative(root, file);
    const text = uncommented(readFileSync(file, "utf8"));
    const named = /gift/i.test(name);

    if (!named && !HOOKS.test(text)) continue;
    scanned.push(name);
    found.push(...offending(htmlText(text), named ? null : ABOUT_A_PAGE)
      .map((s) => `${name}: ${s}`));
  }

  return { scanned, found };
};

test("14. No page, email or PDF gives a gift card an expiry date or a " +
  "fee.", async (t) => {
  quiet(t);

  const { redeemCard } = await lib();
  const stores = testStores();
  const { sent, mail } = mailbox();
  // A card by email today and one printed, with the products, picked
  // up on the farm.
  const order = await paid(stores, body([item(SKU), emailed(50),
    printed(25)], 10_500), { mail });
  const recipient = sent.find((m) => addressed(m, "robin@example.com"));

  assert.ok(recipient, "the recipient's email was sent");
  for (const code of codesIn(recipient)) {
    await redeemCard(stores, { code, email: "robin@example.com", now, mail });
  }

  const findings = sent.flatMap(emailFindings);

  // Every PDF the sale sent: the receipts, the emailed card's and the
  // printed card's.
  const pdfs = sent.flatMap(attachmentsOf)
    .filter((a) => /^(?:receipt-GC-|gift-card-)/.test(a.filename));
  const numbers = cardLines(order).map(numberOf);

  assert.deepEqual([...new Set(pdfs.map((a) => a.filename))].sort(), [
    ...numbers.map((n) => `receipt-GC-${n}.pdf`),
    ...numbers.map((n) => `gift-card-${n}.pdf`),
  ].sort(), "a receipt for each card, and each card's own PDF");
  for (const pdf of pdfs) {
    findings.push(...offending(pdfText(pdf))
      .map((s) => `${pdf.filename}: ${s}`));
  }

  // Every staging library entry for a gift card, as James reads them.
  const links = mailLinks(env);

  for (const entry of library.filter((e) => /gift/i.test(
    `${e.id} ${e.name} ${(e.tags || []).join(" ")}`))) {
    findings.push(...emailFindings(entry.build(links)));
  }

  const pages = pageFindings();

  assert.ok(pages.scanned.some((f) => HOOKS.test(readFileSync(join(root, f),
    "utf8"))), "the order page's gift card source was found and read");
  findings.push(...pages.found);

  assert.deepEqual(findings, [], findings.join("\n"));
});
