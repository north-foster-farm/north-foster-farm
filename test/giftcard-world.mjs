// A world for the step 4 criteria tests of gift cards in the cart
// (test/giftcards-cart-2.test.mjs): orders placed through POST
// /api/orders with the recorded fake Square, the mail they send, and
// the words a PDF attachment shows. Square is lib/fake-square.mjs, with
// each order, payment and refund it is asked for kept, so a test can
// say nothing was charged.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { instant } from "../assets/scripts/order/lib/zoned.mjs";
import { handle as placeOrder } from "../netlify/functions/orders.mjs";
import * as recordedSquare from "../netlify/functions/lib/fake-square.mjs";
import { getOrder } from "../netlify/functions/lib/records.mjs";
import { MORNING, SCHEDULE } from "./schedule-fixture.mjs";

export const TZ = "America/New_York";
export const at = (day, h = 9, m = 0) => instant(day, h, m, TZ);
// Tuesday 6 October 2026, 9:00 AM; an on-farm pickup the next day.
export const TODAY = "2026-10-06";
export const now = at(TODAY);
export const BUYER = "pat@example.com";
export const FARM = "farm@example.com";
export const DEV = "dev@example.com";
export const SKU = "NFF-CHK-WHL-35-39"; // $30
export const PICKUP = {
  method: "onfarm", date: "2026-10-07", onfarm: { window: MORNING },
};
export const env = {
  FARM_NOTIFICATIONS_EMAIL: FARM,
  DEV_NOTIFICATIONS_EMAIL: DEV,
  URL: "https://x",
  PICKUP_SCHEDULE: SCHEDULE,
  GIFT_CARD_CODE_SECRET: "test-only-secret",
};

export const item = (sku = SKU, qty = 1) => ({ sku, qty });
export const emailed = (amount, over = {}) => ({
  giftCard: {
    amount, by: "email", to: "Robin Example", email: "robin@example.com",
    ...over,
  },
});
export const printed = (amount, over = {}) => ({
  giftCard: { amount, by: "print", to: "Sam Example", ...over },
});

// An order as the page posts it. `fulfilment: null` sends none.
export const body = (lines, claimedTotal, over = {}) => {
  const { fulfilment = PICKUP, customer = {}, ...rest } = over;

  return {
    idempotencyKey: randomUUID(),
    attempt: 1,
    customer: {
      firstName: "Pat", lastName: "Example", email: BUYER,
      phone: "401-555-0100", contact: "call", ...customer,
    },
    lines,
    ...(fulfilment ? { fulfilment } : {}),
    claimedTotal,
    payment: { method: "card", sourceId: "cnon:card-nonce-ok" },
    ...rest,
  };
};

// Mail kept as it is sent. `fails(m)`, when it answers true, makes that
// send throw as Resend would.
export const outbox = (fails = () => false) => {
  const sent = [];

  return {
    sent,
    mail: async (m) => {
      if (fails(m)) throw new Error("Resend answered 500.");
      sent.push(m);

      return { id: `m${sent.length}`, driver: "test" };
    },
  };
};

// The fake Square, with every charge asked of it kept in `asked`.
export const squareSpy = () => {
  const asked = [];
  const keep = (name) => async (...args) => {
    asked.push([name, args[0]]);

    return recordedSquare[name](...args);
  };

  return {
    asked,
    square: {
      ...recordedSquare,
      createOrder: keep("createOrder"),
      createPayment: keep("createPayment"),
      refundPayment: keep("refundPayment"),
    },
  };
};

// POST /api/orders. -> { status, data }
export const place = async (stores, payload, {
  mail = outbox().mail, square = recordedSquare, paypal, when = now,
} = {}) => {
  const res = await placeOrder(new Request("http://x/api/orders", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  }), { stores, square, paypal, now: when, env, mail, sleep: async () => {} });

  return { status: res.status, data: await res.json() };
};

// Placed and paid, or the test stops here. -> the stored order
export const paid = async (stores, payload, options) => {
  const { status, data } = await place(stores, payload, options);

  assert.equal(status, 200, JSON.stringify(data));

  return getOrder(stores, data.orderId);
};

export const cardLines = (order) => order.lines.filter((l) => l.giftCard);

export const to = (sent, email) => sent.filter((m) => [m.to].flat()
  .some((a) => String(a).toLowerCase().includes(email)));

export const flat = (s) => String(s || "").replace(/\s+/g, " ");

export const SHOWN = /\b[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}\b/;
export const codeOf = (m) => (String(m && m.text).match(SHOWN) || [])[0];

export const named = (m, filename) => ((m && m.attachments) || [])
  .find((a) => a.filename === filename);

// The words a PDF attachment shows. lib/pdf.mjs writes each piece of
// text as a literal string and deflates only its fonts, which are
// skipped.
const WINDOWS = new TextDecoder("windows-1252");
const unescaped = (s) => s.replace(/\\([0-7]{1,3}|[\s\S])/g, (all, c) =>
  (/^[0-7]/.test(c) ? WINDOWS.decode(Uint8Array.of(parseInt(c, 8))) : c));

export const pdfText = (attachment) => flat([...Buffer
  .from(attachment.content, "base64").toString("latin1")
  .replace(/FlateDecode[^>]*>>\s*stream[\s\S]*?endstream/g, " ")
  .matchAll(/\(((?:\\[\s\S]|[^\\)])*)\)\s*Tj/g)]
  .map(([, s]) => unescaped(s)).join(" "));
