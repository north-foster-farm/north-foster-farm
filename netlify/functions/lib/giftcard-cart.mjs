// Gift cards bought in the cart (#1029, step 4; docs/gift-cards.md,
// "Buying a card"). Each card line takes its number before Square
// hears of the order, so Square's line is "Gift card No. <number>":
// held in the year's count under the submission's key and the card's
// place in the cart, so every attempt of one submission names the
// same cards. The cards themselves are written only once the money is
// in, from the paid record, and a card by email goes out at once when
// its send day is today, else on its day: each send is the card's job
// (lib/giftcard-send.mjs), which closes an order of emailed cards alone
// once its last card is sent (lib/giftcard-close.mjs). A refund voids
// each card nobody has used and refunds it, and leaves a card added to
// an account or spent at the stall good and out of the refund.

import terms from "../../../data/delivery.json" with { type: "json" };
import {
  giftLine, isGiftLine,
} from "../../../assets/scripts/order/lib/gift-lines.mjs";
import { today } from "../../../assets/scripts/order/lib/zoned.mjs";
import { receivedEmail } from "../../../assets/scripts/utils/email.js";
import { currentAddress } from "./closed-address.mjs";
import { grantOwed } from "./giftcard-claims.mjs";
import { cardLines } from "./giftcard-close.mjs";
import {
  deliveryOwed, getCard, holdNumber, issueCard, swapCard,
} from "./giftcard-records.mjs";
import { addressOf } from "./giftcard-emails.mjs";
import {
  deliverDue, sendCardJob, sendStopped, wasSent,
} from "./giftcard-send.mjs";
import { log } from "./log.mjs";
import { maskEmail } from "./mask.mjs";
import { paymentsOf } from "./records.mjs";

export { cardLines };

// The key a cart's card is held and written under.
const keyOf = (orderKey, i) => `cart-${orderKey}-${i}`;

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
    const fields = cardFields(order, line);

    // A recipient's closed address is recorded as the new one, while
    // the order's line keeps what the buyer typed (lib/closed-address.mjs).
    fields.recipient.email = await currentAddress(stores,
      fields.recipient.email);
    made.push(await issueCard(stores, {
      ...fields,
      ...(line.giftCard.anonymous ? anonymousSale(sale) : sale),
      number: line.card,
      key: keyOf(order.meta.idempotencyKey, i),
      now: new Date(order.submittedAt), actor: "site",
    }));
  }

  return made;
};

// Whether a card line goes by email on or before `day`.
const dueBy = (line, day) => line.giftCard.by === "email"
  && (!line.giftCard.on || line.giftCard.on <= day);

// The order's emailed cards whose send day is today or past, each
// with its card. -> [{ line, card }]
const dueLines = async (stores, order, now) => {
  const lines = cardLines(order)
    .filter((l) => dueBy(l, today(now, terms.timeZone)));

  return Promise.all(lines.map(async (line) => ({
    line, card: await getCard(stores, line.card),
  })));
};

// The order's emailed cards whose send day is today or past, each sent
// now, whatever the hour, by its job, which closes the order after its
// last card. `runner` is "jobs" when the jobs run makes the
// announcement. -> the numbers sent
export const sendOrderCards = async (stores, order, options) => {
  const sent = [];

  // A held card waits for the farm: its count's record stays as it is.
  for (const { line, card } of await dueLines(stores, order, options.now)) {
    if (!deliveryOwed(card) || card.held) continue;

    const result = await sendCardJob(stores, line.card, "order", options);

    if (wasSent(result)) sent.push(line.card);
  }

  return sent;
};

// The order's emailed cards whose send day is today, each counted by
// its job against its inbox's day as the order is paid, so the page,
// the confirmation and the farm's notice know which are held
// (lib/giftcard-held.mjs, criterion 32). Its email then goes on that
// count. -> the numbers held
export const countOrderCards = async (stores, order, options) => {
  const held = [];

  for (const { line, card } of await dueLines(stores, order, options.now)) {
    const result = deliveryOwed(card) && !card.held
      ? await sendCardJob(stores, line.card, "count",
        { ...options, runner: "request" }) : null;

    if (deliveryOwed(card) && (card.held || result.state?.held)) {
      held.push(line.card);
    }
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

// What the farm is told when its send did not go, by the job's answer.
// A card whose send stopped for want of an address, given one by --to
// just now, is told the command that sends it as it stands (#1066).
// Drafts.
const WORDS = {
  "not-due": () => "isn't waiting to be emailed. Nothing was sent.",
  void: () => "is void, so it was not sent.",
  busy: () => "is being sent by another run. Try again in a minute.",
  "no-address": (number, reason, to) => (to
    ? "has an address now, but its send stopped while it had none, so " +
      `it was not sent. Send it with bin/nff giftcards send ${number} ` +
      "--resume."
    : "has no address, so it was not sent. Give it one with " +
      `bin/nff giftcards send ${number} --to <email> --resume.`),
  parked: (number, reason) => `is waiting for you (${reason}), so it was ` +
    "not sent. The alert says what to do, and bin/nff jobs stuck shows it.",
  failed: () => "did not send. Run the same command again to retry.",
};

const notSent = (number, { status, reason }, to) => {
  const word = [Object.hasOwn(WORDS, reason) ? reason : null, status]
    .find((w) => w && Object.hasOwn(WORDS, w));
  const said = word ? WORDS[word](number, reason, to) : "was not sent.";

  return new Error(`Gift card ${number} ${said}`);
};

// Why `--to` may not give a card an address, or null: only a card owed
// its email with no address left takes one, so the farm never
// redirects a card that has somewhere to go. A card with an address
// is told its day, and only one whose send has stopped (`stopped`) the
// command that sends it, to the address it has (#1066). Drafts.
const toRefused = (card, { number, stopped, day }) => {
  const no = "so --to changed nothing and it was not sent.";

  if (card.status === "void") return `Gift card ${number} is void, ${no}`;
  if (!deliveryOwed(card)) {
    return `Gift card ${number} isn't waiting to be emailed, ${no}`;
  }
  if (!addressOf(card)) return null;

  const has = `Gift card ${number} already has an address (${
    maskEmail(addressOf(card))})`;
  const only = "--to is only for a card with none.";

  if (stopped) {
    return `${has}, ${no} ${only} bin/nff giftcards send ${number} ` +
      "--resume sends it to the address it already has, not to the one " +
      "given.";
  }

  const when = card.deliverOn && card.deliverOn > day
    ? `on ${card.deliverOn}` : "today";

  return `${has} and is due to go ${when}, ${no} ${only}`;
};

// The card's own email to go to `to`, for the farm's send of a card
// with no address left, logged masked.
const readdress = async (stores, number, { to, by, now }) => {
  const email = receivedEmail(to);

  if (!email) {
    throw new Error(`--to ${to} isn't an email address. Nothing was sent.`);
  }

  const facts = { number, stopped: await sendStopped(stores, number),
    day: today(now, terms.timeZone) };
  let refused = null;
  const card = await swapCard(stores, number, (stored) => {
    refused = toRefused(stored, facts);

    return refused ? null : {
      ...stored, recipient: { name: "", ...stored.recipient, email },
    };
  });

  if (refused) throw new Error(refused);
  if (card) {
    log.info({
      event: "giftcard.readdressed", by, card: number,
      before: { target: null }, after: { target: maskEmail(email) },
    });
  }
};

// A card sent by the farm's `bin/nff giftcards send`, most often one
// held by its inbox's count (lib/giftcard-held.mjs), counting nothing.
// `resume` passes the card's park, and `to` gives the card its
// recipient's address first. The job closes the card's order when that
// was all it held. -> the card as sent
export const sendHeld = async (stores, number, {
  env, mail, now = new Date(), by = "cli", resume = false, to = "",
} = {}) => {
  if (!await getCard(stores, number)) {
    throw new Error(`No gift card ${number}.`);
  }
  if (to) await readdress(stores, number, { to, by, now });

  const result = await sendCardJob(stores, number, "farm",
    { env, mail, now, by, runner: "cli", resume });

  if (result.status === "done" && result.state.held) {
    throw new Error(`Gift card ${number} is held: its inbox has had 5 ` +
      `cards today. Send it with bin/nff giftcards send ${number}.`);
  }
  if (result.status !== "done") throw notSent(number, result, to);

  return getCard(stores, number);
};

// The jobs' sends: every emailed card whose day has come, each by its
// job, which closes its order after its last card. -> the numbers sent
export const sendDueCards = (stores, options = {}) => deliverDue(stores,
  options);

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
