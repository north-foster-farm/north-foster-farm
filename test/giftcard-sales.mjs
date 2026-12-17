// Orders holding gift cards, sold and refunded, for the gift card
// criteria tests (test/giftcards-cart-2.test.mjs and
// test/giftcards-cart-3.test.mjs): a sale of chicken and a card, a
// refund made in Square's dashboard and one made in PayPal.

import assert from "node:assert/strict";

import * as credit from "../netlify/functions/lib/credit.mjs";
import * as recordedPaypal from "../netlify/functions/lib/fake-paypal.mjs";
import * as recordedSquare from "../netlify/functions/lib/fake-square.mjs";
import { paymentsOf } from "../netlify/functions/lib/records.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";
import { handle as paypalHook } from "../netlify/functions/paypal-webhook.mjs";
import {
  handle as squareHook, signature,
} from "../netlify/functions/square-webhook.mjs";
import {
  DEV, SKU, TODAY, at, body, cardLines, codeOf, emailed, env, item, outbox,
  paid, place, to,
} from "./giftcard-world.mjs";
import { body as recordedBody } from "./recorded.mjs";

export const lib = () => import("../netlify/functions/lib/giftcards.mjs");
export const cli = () => import("../bin/giftcards.mjs");

export const later = at(TODAY, 10);
export const KIT = "kit@example.com";

const HOOK_URL = "https://x/api/square/webhook";
const HOOK_KEY = "square-test-key";

export const hookEnv = {
  ...env, SQUARE_WEBHOOK_SIGNATURE_KEY: HOOK_KEY,
  SQUARE_WEBHOOK_URL: HOOK_URL,
  PAYPAL_CLIENT_ID: "id", PAYPAL_CLIENT_SECRET: "s",
  PAYPAL_WEBHOOK_ID: "WH", PAYPAL_ENV: "sandbox",
};

export const quiet = (t) => {
  for (const level of ["log", "info", "warn", "error"]) {
    t.mock.method(console, level, () => {});
  }
};

// Everything logged, kept: each call's arguments as one string.
export const logsOf = (t) => {
  const logged = [];

  for (const level of ["log", "info", "warn", "error"]) {
    t.mock.method(console, level, (...args) => {
      logged.push(args.map(String).join(" "));
    });
  }

  return logged;
};

// The emails that carry a card, and the numbers of the cards they
// carry.
export const cardMails = (sent) => sent
  .filter((m) => /sent you a gift card/i.test(String(m.subject)));
export const numbersIn = (mails) => mails.flatMap((m) => (m.attachments || [])
  .map((a) => (String(a.filename).match(/\d{4}-\d{3,}/) || [])[0]))
  .filter(Boolean);

export const alertsOf = (sent, kind) => to(sent, DEV)
  .filter((m) => String(m.subject) === `Site alert: ${kind}`);

export const cardsIn = async (stores) =>
  (await stores.orders.list("giftcard/")).length;

export const giftMoney = (stores, email, when = later) =>
  credit.creditBalance(stores, email, when, credit.GIFT_CARD);

// Paid by Venmo: the PayPal order made, then captured, as the page
// does. -> the stored order
const paidByVenmo = async (stores, payload, { mail }) => {
  const made = await place(stores, {
    ...payload, payment: { method: "venmo", stage: "create" },
  }, { paypal: recordedPaypal });

  assert.equal(made.status, 200, JSON.stringify(made.data));

  return paid(stores, {
    ...payload, payment: {
      method: "venmo", stage: "capture",
      paypalOrderId: made.data.paypalOrderId,
    },
  }, { paypal: recordedPaypal, mail });
};

// $30 of chicken and a $50 card to Kit, paid $80 (with `two`, $55 of
// chicken after the tier, paid $105), by card or, with `venmo`, by
// Venmo; with `claimed`, Kit adds the card to Kit's account first.
// -> { stores, order, number, code }
export const sold = async ({
  claimed = false, two = false, venmo = false,
} = {}) => {
  recordedSquare.forgetFake();

  const stores = testStores();
  const { sent, mail } = outbox();
  const payload = body([item(SKU, two ? 2 : 1),
    emailed(50, { email: KIT })], two ? 10_500 : 8000);
  const order = venmo ? await paidByVenmo(stores, payload, { mail })
    : await paid(stores, payload, { mail });
  const [line] = cardLines(order);
  const code = codeOf(to(sent, KIT)[0]);

  if (claimed) {
    const { redeemCard } = await lib();
    const answer = await redeemCard(stores, { code, email: KIT, now: later });

    assert.equal(answer.status, "added", "Kit adds the card");
  }

  return { stores, order, number: line.card, code };
};

// A refund of `amount` made in Square's dashboard, as Square's webhook
// tells of it. `n` tells one refund of the order from another.
export const dashboardRefund = async ({ stores, order }, amount, mail,
  n = 1) => {
  const [payment] = paymentsOf(order);
  const refund = {
    ...recordedBody("square", "refund-get").refund,
    id: `RF-${order.id}-${n}`, "payment_id": payment.squarePaymentId,
    status: "COMPLETED", "amount_money": { amount, currency: "USD" },
  };
  const text = JSON.stringify({
    "merchant_id": "MERCHANT", type: "refund.updated",
    "event_id": `evt-${order.id}-${n}`, "created_at": later.toISOString(),
    data: { type: "refund", id: refund.id, object: { refund } },
  });
  const res = await squareHook(new Request(HOOK_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-square-hmacsha256-signature": signature(HOOK_KEY, HOOK_URL, text),
    },
    body: text,
  }), { stores, env: hookEnv, now: later, mail, square: recordedSquare });

  assert.equal(res.status, 200, "Square's webhook answers 200");
};

// A refund of `amount` made in PayPal, as PayPal's webhook tells of it,
// from the recorded delivery.
export const paypalRefund = async ({ stores, order }, amount, mail,
  n = 1) => {
  const [payment] = paymentsOf(order);
  const { headers, body: text } = recordedPaypal.webhookDelivery(
    "PAYMENT.CAPTURE.REFUNDED", {
      orderId: order.id, paypalOrderId: payment.paypalOrderId,
      paypalCaptureId: payment.paypalCaptureId,
      paypalRefundId: `PPR-${order.id}-${n}`, amount,
    }
  );
  const res = await paypalHook(new Request("https://x/api/paypal/webhook", {
    method: "POST", headers, body: text,
  }), {
    stores, env: hookEnv, now: later, mail, square: recordedSquare,
    verify: async () => true,
  });

  assert.equal(res.status, 200, "PayPal's webhook answers 200");
};
