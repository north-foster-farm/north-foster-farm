// Gift cards bought in the cart (#1029, step 4; docs/gift-cards.md,
// "Buying a card"). Each card line takes its number before Square
// hears of the order, so Square's line is "Gift card No. <number>":
// held in the year's count under the submission's key and the card's
// place in the cart, so every attempt of one submission names the
// same cards. The cards themselves are written only once the money is
// in, from the paid record, and a card by email goes out at once when
// its send day is today, else on its day (lib/giftcard-send.mjs).
//
// An order of emailed cards alone closes itself once they are sent. A
// refund voids each card nobody has used and refunds it, and leaves a
// card added to an account or spent at the stall good and out of the
// refund.

import terms from "../../../data/delivery.json" with { type: "json" };
import {
  giftLine, isGiftLine,
} from "../../../assets/scripts/order/lib/gift-lines.mjs";
import { today } from "../../../assets/scripts/order/lib/zoned.mjs";
import { grantOwed } from "./giftcard-claims.mjs";
import {
  deliveryOwed, getCard, holdNumber, issueCard, openKey,
} from "./giftcard-records.mjs";
import { mayEmail } from "./giftcard-held.mjs";
import {
  addressOf, deliverCard, deliverDue,
} from "./giftcard-send.mjs";
import { log } from "./log.mjs";
import { getOrder, moveStatus, paymentsOf } from "./records.mjs";

// The key a cart's card is held and written under.
const keyOf = (orderKey, i) => `cart-${orderKey}-${i}`;

export const cardLines = (order) => ((order && order.lines) || [])
  .filter(isGiftLine);

// The order's lines with a number held for each card line, named for
// it. -> the lines
export const numberCards = async (stores, lines, { key, now }) => {
  const out = [];
  let i = 0;

  for (const line of lines) {
    const held = isGiftLine(line)
      ? await holdNumber(stores, { key: keyOf(key, i++), now }) : null;

    out.push(held ? giftLine(line.giftCard, held) : line);
  }

  return out;
};

// How the order was paid, as a card records its sale.
export const saleOf = (order) => {
  const money = paymentsOf(order)
    .find((p) => p.via === "square" || p.via === "venmo") || null;
  const sq = order.square || null;

  return {
    payment: money ? {
      via: money.via, method: money.method || null, brand: money.brand || null,
      last4: money.last4 || null, receiptUrl: money.receiptUrl || null,
    } : null,
    square: sq ? {
      orderId: sq.squareOrderId || null,
      paymentId: (money && money.squarePaymentId) || null,
      customerId: sq.customerId || null,
    } : null,
  };
};

// What a card sent anonymously keeps of its sale: how it was paid and
// Square's order and payment, and nothing that names the buyer. The
// order's record keeps the rest, and the card's order ties the two.
const anonymousSale = ({ payment, square }) => ({
  payment: payment && { via: payment.via, method: payment.method,
    brand: null, last4: null, receiptUrl: null },
  square: square && { ...square, customerId: null },
});

// What a card line makes of its card. One sent anonymously holds no
// buyer and keeps its message.
const cardFields = (order, { giftCard: g }) => ({
  amount: g.amount, by: g.by, status: g.by === "email" ? "pending" : "active",
  buyer: g.anonymous ? null
    : { name: order.customer.name, email: order.customer.email },
  ...(g.anonymous ? { anonymous: true } : {}),
  recipient: { name: g.to, email: g.email || "" }, message: g.message || "",
  deliverOn: g.on, origin: "site", order: order.id, soldAt: order.paidAt,
});

// The cards of a paid order, each written once under the number its
// line holds: a rerun finds each card its first run made. -> [{ card,
// code }]
export const issueOrderCards = async (stores, order) => {
  const sale = saleOf(order);
  const made = [];

  for (const [i, line] of cardLines(order).entries()) {
    made.push(await issueCard(stores, {
      ...cardFields(order, line),
      ...(line.giftCard.anonymous ? anonymousSale(sale) : sale),
      number: line.card,
      key: keyOf(order.meta.idempotencyKey, i),
      now: new Date(order.submittedAt), actor: "site",
    }));
  }

  return made;
};

// Whether every card of the order is written and none is owed its
// email.
const allSent = async (stores, order) => {
  const cards = await Promise.all(cardLines(order)
    .map((line) => getCard(stores, line.card)));

  return cards.every((card) => card && !deliveryOwed(card));
};

// An order of emailed cards alone, paid, closed once its cards have
// gone: nothing is left to hand over. -> the order
export const closeWhenSent = async (stores, id, now) => {
  const order = await getOrder(stores, id);

  if (!order || order.status !== "paid"
    || order.fulfilment.method !== "email"
    || !(await allSent(stores, order))) return order;

  const moved = await moveStatus(stores, id, "fulfilled", now, {
    extra: { source: "jobs" }, when: (found) => found.status === "paid",
  });

  if (moved.moved) {
    log.info({
      event: "order.fulfilled", by: "jobs", id,
      before: { status: "paid" }, after: { status: "fulfilled" },
    });
  }

  return moved.order;
};

// Whether a card line goes by email on or before `day`.
const dueBy = (line, day) => line.giftCard.by === "email"
  && (!line.giftCard.on || line.giftCard.on <= day);

// The order's emailed cards whose send day is today or past, sent now
// whatever the hour, then the order closed if that was all it held.
// -> the numbers sent
export const sendOrderCards = async (stores, order, options) => {
  const day = today(options.now, terms.timeZone);
  const sent = [];

  for (const line of cardLines(order).filter((l) => dueBy(l, day))) {
    const card = await getCard(stores, line.card);
    const open = { key: openKey(line.card), number: line.card, card };

    if (deliveryOwed(card) && await deliverCard(stores, open, options)) {
      sent.push(line.card);
    }
  }
  await closeWhenSent(stores, order.id, options.now);

  return sent;
};

// The order's emailed cards whose send day is today, each counted
// against its inbox's day as the order is paid, so the page, the
// confirmation and the farm's notice know which are held
// (lib/giftcard-held.mjs, criterion 32). Its email then goes on that
// count. -> the numbers held
export const countOrderCards = async (stores, order, options) => {
  const day = today(options.now, terms.timeZone);
  const held = [];

  for (const line of cardLines(order).filter((l) => dueBy(l, day))) {
    const card = await getCard(stores, line.card);
    const open = { key: openKey(line.card), number: line.card, card };

    if (deliveryOwed(card) && !await mayEmail(stores, open, options,
      addressOf(card))) held.push(line.card);
  }

  return held;
};

// The numbers of the order's cards held now. -> a Set
export const heldOf = async (stores, order) => {
  const cards = await Promise.all(cardLines(order)
    .map((line) => getCard(stores, line.card)));

  return new Set(cards.filter((c) => c && c.held && deliveryOwed(c))
    .map((c) => c.number));
};

// A card held by its inbox's count (lib/giftcard-held.mjs), sent by
// the farm's `bin/nff giftcards send`, counting nothing, then its
// order closed if that was all it held. -> the card as sent
export const sendHeld = async (stores, number, {
  env, mail, now = new Date(), by = "cli",
} = {}) => {
  const card = await getCard(stores, number);

  if (!card) throw new Error(`No gift card ${number}.`);
  if (!deliveryOwed(card)) {
    throw new Error(`Gift card ${number} isn't waiting to be emailed. ` +
      "Nothing was sent.");
  }
  if (!await deliverCard(stores, {
    key: openKey(number), number, card,
  }, { env, mail, now, uncounted: true })) {
    throw new Error(`Gift card ${number} has no address. Nothing was ` +
      "sent.");
  }
  log.info({
    event: "giftcard.send", by, card: number,
    before: { held: !!card.held }, after: { held: false },
  });
  if (card.order) await closeWhenSent(stores, card.order, now);

  return getCard(stores, number);
};

// The jobs' sends: every emailed card whose day has come, then each
// order of emailed cards alone that they finish, closed. -> the
// numbers sent
export const sendDueCards = async (stores, options = {}) => {
  const now = options.now || new Date();
  const sent = await deliverDue(stores, { ...options, now });
  const cards = await Promise.all(sent.map((n) => getCard(stores, n)));
  const orders = new Set(cards.map((c) => c && c.order).filter(Boolean));

  for (const id of orders) await closeWhenSent(stores, id, now);

  return sent;
};

// Whether a card has been used: added to an account, on its way to
// one, or spent at the stall.
export const used = (card) => !!card.claimed || grantOwed(card)
  || (card.spent || []).length > 0;

// A card nobody has used, voided for its order's refund. One that is
// used meanwhile stays good. -> whether it was voided
export const voidUnused = async (stores, card, {
  voidCard, id, now, by,
}) => {
  try {
    await voidCard(stores, card.number, {
      reason: `Order ${id} refunded`, refunded: true, now, by,
    });

    return true;
  } catch (error) {
    log.warn({
      event: "giftcard.refund_kept", card: card.number, id,
      error: String(error && error.message),
    });

    return false;
  }
};

// The order's cards that still work, each with its value. -> [{ card,
// entry }], `entry` { card, cents } as a refund names it
export const liveCards = async (stores, order) => {
  const out = [];

  for (const line of cardLines(order)) {
    const card = await getCard(stores, line.card);

    if (card && card.status !== "void") {
      out.push({
        card, entry: { card: line.card, cents: line.giftCard.amount },
      });
    }
  }

  return out;
};

// What of an order's refund its cards keep back (#1029, step 4,
// criterion 17): money back never reaches the value of a card that
// still works. `kept` is each card someone has used, which stays good,
// and `held` each card nobody has used that is not voided, which a
// refund of an amount may not reach. With `voiding`, a refund of all
// that is left, each card nobody has used is voided first, so its value
// goes back, unless it is used meanwhile; `dry` only says what that
// would do. `voidCard` is lib/giftcards.mjs's. -> { kept, held }, each
// [{ card, cents }]
export const cardsKept = async (stores, order, {
  voiding = false, voidCard, now, by = "farm", dry = false,
}) => {
  const kept = [];
  const held = [];

  for (const { card, entry } of await liveCards(stores, order)) {
    if (used(card)) kept.push(entry);
    else if (!voiding) held.push(entry);
    else if (!dry && !(await voidUnused(stores, card, {
      voidCard, id: order.id, now, by,
    }))) kept.push(entry);
  }

  return { kept, held };
};

// What `entries` come to, in cents.
export const centsIn = (entries) => entries
  .reduce((sum, e) => sum + e.cents, 0);
