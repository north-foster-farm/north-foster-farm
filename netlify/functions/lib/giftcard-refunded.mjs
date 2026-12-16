// A refund made in Square's dashboard that reaches the value of an
// order's gift cards (#1029, step 4, criterion 17; docs/gift-cards.md,
// "Buying a card"). The CLI's refund never does: it voids each unused
// card first and keeps a used one's value back. A refund made elsewhere
// can't be stopped, so the site follows it: each card nobody has used
// is voided, the farm's notice names it, and for a card already used,
// whose value went out twice, the farm is alerted with the card and
// the amount to recover.

import { dollars } from "../../../assets/scripts/order/lib/totals.mjs";
import {
  cardLines, centsIn, liveCards, used, voidUnused,
} from "./giftcard-cart.mjs";
import { voidCard } from "./giftcards.mjs";
import { addressOf } from "./giftcard-emails.mjs";
import { alert } from "./health.mjs";
import { notifyFarm } from "./payments.mjs";
import { getOrder, paidTotal, refundedTotal } from "./records.mjs";
import { mailLinks } from "./site.mjs";
import { farmCardsVoided } from "./templates.mjs";

const NONE = { voided: [], owed: [] };

// Each voided card with what the refund did not return of it, the
// first `over` cents of the refund counted against them in turn, and
// where a replacement would go. -> [{ card, cents, short, to }]
const shortOf = (voided, over, to) => {
  let rest = over;

  return voided.map((v) => {
    const covered = Math.max(0, Math.min(rest, v.cents));

    rest -= v.cents;

    return { ...v, short: v.cents - covered, to: to(v.card) };
  });
};

// The used cards' share of `over`, the money back past what the order
// could give without its cards, newest card last. -> [{ card, cents }]
const owedOf = (entries, over) => {
  const owed = [];
  let rest = over;

  for (const { card, cents } of entries) {
    if (rest > 0) owed.push({ card, cents: Math.min(rest, cents) });
    rest -= cents;
  }

  return owed;
};

// The order's cards after refund `id` was recorded: each unused one
// voided when the refunds reach the cards' value, and an alert for
// each used one they reach. `source` is the webhook's ("square").
// -> { voided, owed }, each [{ card, cents }]
export const cardsRefunded = async (stores, id, {
  now, env, mail, source,
}) => {
  const order = await getOrder(stores, id);

  if (!order || !cardLines(order).length) return NONE;

  const live = await liveCards(stores, order);
  const over = refundedTotal(order)
    - (paidTotal(order) - centsIn(live.map((l) => l.entry)));

  if (over <= 0) return NONE;

  const voided = [];
  const kept = [];
  const where = new Map();

  for (const { card, entry } of live) {
    const voids = !used(card) && await voidUnused(stores, card, {
      voidCard, id, now, by: source,
    });

    where.set(card.number, addressOf(card) || order.customer.email);
    (voids ? voided : kept).push(entry);
  }

  const owed = owedOf(kept, over - centsIn(voided));

  for (const { card, cents } of owed) {
    await alert(stores, "giftcard.refund_used", {
      id, card, recover: dollars(cents), where: source,
    }, { env, mail, now, mute: `giftcard.refund_used/${card}` });
  }

  return { voided: shortOf(voided, over, (n) => where.get(n)), owed };
};

// The farm told which cards the refund voided, and what it left short:
// by the notice of an order the refund closed (lib/admin.mjs
// closeRefunded), else by one of its own, once for those cards.
export const noteVoided = async (stores, order, {
  now, env, mail, voided, where = "Square",
}) => {
  if (order.emails && order.emails.farmRefundedClosed) return order;

  return notifyFarm(stores, order, `farmCardsVoided-${voided
    .map((v) => v.card).join("-")}`, farmCardsVoided(order, {
    where, voided, links: mailLinks(env),
  }), { mail, env, now });
};
