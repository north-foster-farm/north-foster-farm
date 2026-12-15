// A gift card sold by hand, in Square (#1029, docs/gift-cards.md, "The
// farm's commands"): `giftcards issue` and `activate` with `--paid`
// write the sale through the site's own Square seam
// (lib/square.mjs): the customer, an order with the one line "Gift
// card No. <number>" for the card's value, and the payment that
// closes it, cash as Square's cash payment and a check or Venmo as an
// external one (lib/farm-orders.mjs TENDERS). Every call is keyed on
// the card's number and its sale, so a rerun after a failure at any
// step finds what the last run made, on any day: no key holds a date,
// and each, with Square's suffixes on it, fits its 45 characters. With
// `--square-order` the sale is in Square already, rung at the register:
// it is read, never written, and refused unless it is paid in full,
// neither refunded nor cancelled, and backs no other card.

import { createHash } from "node:crypto";

import { dollars } from "../assets/scripts/order/lib/totals.mjs";
import { TENDERS } from "../netlify/functions/lib/farm-orders.mjs";
import * as squareApi from "../netlify/functions/lib/square.mjs";

// How a sale by hand was paid, and how the card records it.
export const PAYMENT = {
  cash: { via: "cash", method: "cash" },
  venmo: { via: "venmo", method: "venmo" },
  check: { via: "check", method: "check" },
  card: { via: "square", method: "card" },
};

// A sale's key from what it is: the same sale typed again finds the
// same card and the same Square order. -> a short hash

// The key a sale goes to Square under: the card's number and a hash of
// its sale's key, 33 characters for a number of four digits, so each
// call's suffix ("-customer" the longest) keeps it within Square's 45.
export const squareSaleKey = (number, key) => `gc-${number}-${createHash(
  "sha256").update(String(key)).digest("hex").slice(0, 20)}`;
export const saleKey = (sale) => createHash("sha256")
  .update(JSON.stringify(sale)).digest("hex").slice(0, 24);

// The order Square is sent: the buyer as its customer, or none for a
// card sold at a market with no buyer named, and one custom line, with
// nothing to pack or deliver.
const orderOf = (number, amount, buyer) => ({
  id: `GC-${number}`,
  customer: buyer && buyer.email
    ? { email: buyer.email, name: buyer.name || "" } : null,
  lines: [{ name: `Gift card No. ${number}`, qty: 1, unitPrice: amount / 100 }],
  totals: { total: amount, deliveryFee: 0 },
});

// The sale written to Square, keyed on `key`. -> { orderId,
// paymentId, customerId }, for the card
export const recordSale = async ({
  number, amount, buyer, paid, key, env, square = squareApi,
}) => {
  const order = orderOf(number, amount, buyer);
  const made = await square.createOrder(order, key, { env });
  const payment = await square.createPayment({
    order, squareOrderId: made.squareOrderId, customerId: made.customerId,
    key, source: TENDERS[paid].source(null), amount,
  }, { env });

  return {
    orderId: made.squareOrderId, paymentId: payment.squarePaymentId,
    customerId: made.customerId,
  };
};

const refuse = (orderId, why, what) => {
  throw new Error(`Square order ${orderId} ${why}. ${what} Nothing ` +
    "changed.");
};

// The refusal of a sale card `held` holds already.
export const heldSale = (orderId, held) => refuse(orderId,
  `is gift card ${held}'s sale already`, "Give the order for this card.");

// The order's payments as Square holds them now. -> [{ status,
// refunded }]
const paymentsOf = (tenders, { env, square }) => Promise.all(tenders
  .map((t) => square.getPayment(t.payment_id || t.id, { env })));

// A sale already in Square, read and checked: paid in full, neither
// refunded nor cancelled, and for the card's value. A read Square
// refuses is taken as no such order. Whether another card holds it is
// the caller's to say (`held`, that card's number).
// -> { orderId, paymentId, customerId }
export const findSale = async ({
  orderId, amount, env, held = null, square = squareApi,
}) => {
  const order = await square.getOrder(orderId, { env }).catch(() => null);
  const tenders = (order && order.tenders) || [];
  const total = order && order.total_money ? order.total_money.amount : null;
  const due = order && order.net_amount_due_money
    ? order.net_amount_due_money.amount : 0;

  if (!order || !order.id) {
    throw new Error(`Square has no order ${orderId}. Check the id in ` +
      "Square's dashboard. Nothing changed.");
  }
  if (held) heldSale(orderId, held);
  if (order.state === "CANCELED") {
    refuse(orderId, "was cancelled", "Ring the sale up again in Square.");
  }
  if (!tenders.length || due > 0) {
    refuse(orderId, "isn't paid in full",
      "Take the rest of the payment in Square first, then run this again.");
  }

  const payments = await paymentsOf(tenders, { env, square });

  if (payments.some((p) => p.refunded > 0)) {
    refuse(orderId, "was refunded", "Ring the sale up again in Square.");
  }
  if (payments.some((p) => p.status !== "COMPLETED")) {
    refuse(orderId, "isn't paid in full",
      "Take the rest of the payment in Square first, then run this again.");
  }
  if (total !== amount) {
    throw new Error(`Square order ${orderId} is for ${dollars(total)}, ` +
      `not ${dollars(amount)}. Give the order for this card, or the ` +
      "card's value as --amount. Nothing changed.");
  }

  return {
    orderId, paymentId: tenders[0].payment_id || tenders[0].id,
    customerId: order.customer_id || null,
  };
};
