// A gift card without the people on it (#1029, docs/gift-cards.md,
// "When an account changes"): its buyer, its recipient, its message
// and the address that took it go; its number, value, sale date,
// state and what was spent of it stay, for the books. For retention
// (lib/giftcards.mjs scrubCards) and a deleted account
// (lib/forget.mjs). A claim whose grant is still owed keeps its
// address until the grant lands. A deleted account never loses someone
// else's card: one it bought that is still to go out loses the buyer
// and goes on its day, its message cleared once it has
// (`messageOnSend`), and one on its way to it goes out on its day and
// is scrubbed once it has (`scrubOnSend`). The card's send
// (lib/giftcard-send.mjs) does both after its email.

import {
  isGiftLine,
} from "../../../assets/scripts/order/lib/gift-lines.mjs";
import {
  cardKey, deliveryOwed, getCard, swapCard,
} from "./giftcard-records.mjs";
import { log } from "./log.mjs";
import { getOrder, updateOrder } from "./records.mjs";

// Whether a card names a person.
const names = (card) => !!(card.buyer || card.recipient || card.message
  || (card.claimed && card.claimed.email && card.claimed.grantedAt));

const scrubbed = (card, now) => {
  const next = {
    ...card, buyer: null, recipient: null, message: "",
    claimed: card.claimed && card.claimed.grantedAt
      ? { ...card.claimed, email: null } : card.claimed,
    scrubbedAt: now.toISOString(),
  };

  delete next.scrubOnSend;
  delete next.messageOnSend;

  return next;
};

// Every card in the orders store, by number.
export const allCards = async (stores) => {
  const keys = await stores.orders.list(cardKey(""));
  const cards = await Promise.all(keys.map(({ key }) =>
    stores.orders.get(key)));

  return cards.filter(Boolean)
    .sort((a, b) => (a.number < b.number ? -1 : 1));
};

// Each card naming a person for which `due(card)` holds, scrubbed by
// compare-and-swap, `why` on the log line. -> the numbers scrubbed.
export const scrubWhere = async (stores, due, { now, why }) => {
  const ready = (card) => names(card) && due(card);
  const done = [];

  for (const card of (await allCards(stores)).filter(ready)) {
    if (await swapCard(stores, card.number, (stored) => (ready(stored)
      ? scrubbed(stored, now) : null))) done.push(card.number);
  }
  if (done.length) {
    log.info({ event: "giftcard.scrub", cards: done.length, reason: why });
  }

  return done;
};

// Who a card's own email goes to: its recipient when it has an
// address, else its buyer (lib/giftcard-emails.mjs addressOf).
const destination = (card) => (card.recipient && card.recipient.email
  ? card.recipient : card.buyer);

// A sale's Square ids without the buyer's own: the Square customer,
// the card's last four and the receipt, which names the buyer.
const BUYER_IDS = /^(?:customer_?id|last_?4|last_?four|receipt_?url)$/i;
const withoutBuyer = (square) => Object.fromEntries(Object.entries(square)
  .filter(([key]) => !BUYER_IDS.test(key)));

// A card naming a deleted address, as the deletion leaves it, or null
// for no change: `has(who)` says whether `who` is that address, and
// `own` holds the ids of the deleted account's own orders. A card
// still to go to that address keeps it until it has gone, and loses
// its message then too when its buyer was the one deleted: named on
// it, or, for a card sent anonymously, which names no buyer, the
// buyer of its order (#1066).
const forDeleted = (card, { has, own, now }) => {
  const buyer = has(card.buyer) || own.has(card.order);
  const at = now.toISOString();

  if (!buyer && ![card.recipient, card.claimed].some(has)) return null;
  if (deliveryOwed(card) && has(destination(card))) {
    return card.scrubOnSend ? null : {
      ...card, scrubOnSend: at, ...(buyer ? { messageOnSend: at } : {}),
    };
  }
  // One it bought, not yet sent, goes anonymous at once, its message
  // and its day kept for the send (#1044 phase 6, criterion 16).
  if (deliveryOwed(card) && buyer) {
    return card.messageOnSend ? null
      : { ...card, buyer: null, anonymous: true, messageOnSend: at,
        ...(card.square ? { square: withoutBuyer(card.square) } : {}) };
  }

  return names(card) ? scrubbed(card, now) : null;
};

// A card line's people: the recipient's name and address, and with
// `message` the giver's message too.
const PEOPLE = { to: "", email: "" };
const peopleOf = (message) => (message ? { ...PEOPLE, message: "" }
  : PEOPLE);

// Whether a card line still holds any of `cleared`.
const named = (line, cleared) => Object.keys(cleared)
  .some((field) => !!line.giftCard[field]);

// The order with its card lines for `numbers` naming nobody: no
// recipient's name or address, and unless `keepMessage` no gift
// message. Pure. -> the order itself when no line changes
export const withoutPeople = (order, numbers, {
  keepMessage = false,
} = {}) => {
  const cleared = peopleOf(!keepMessage);
  const due = (line) => isGiftLine(line) && numbers.has(line.card)
    && named(line, cleared);

  if (!(order.lines || []).some(due)) return order;

  return {
    ...order,
    lines: order.lines.map((line) => (due(line)
      ? { ...line, giftCard: { ...line.giftCard, ...cleared } } : line)),
  };
};

// The numbers of the order's cards that have gone, or need not: each
// written and owed no email. -> a Set
export const goneCards = async (stores, order) => {
  const lines = (order.lines || []).filter(isGiftLine);
  const cards = await Promise.all(lines.map((l) => getCard(stores, l.card)));

  return new Set(cards.filter((c) => c && !deliveryOwed(c))
    .map((c) => c.number));
};

// The order's line for card `number` cleared as withoutPeople has it,
// with a history line, logged. -> whether the order changed
const clearLine = async (stores, id, number, { keepMessage, now }) => {
  const order = id ? await getOrder(stores, id) : null;
  const only = new Set([number]);
  const clear = (o) => withoutPeople(o, only, { keepMessage });

  if (!order || clear(order) === order) return false;
  await updateOrder(stores, id, (fresh) => {
    const next = clear(fresh);

    return next === fresh ? fresh : { ...next, history: [
      ...(fresh.history || []),
      { at: now.toISOString(), event: "giftcard.line_scrubbed" },
    ] };
  });
  log.info({
    event: "order.gift_line_scrubbed", by: "site", id, card: number,
    before: { named: true }, after: { named: false, keepMessage },
  });

  return true;
};

// Whether the deletion that marked a card was its buyer's: one bought
// by a deleted account (`messageOnSend`), or one going to its buyer's
// own address, with no recipient's address or with the buyer named as
// the recipient (#1066), when that buyer was deleted.
const buyerGone = (card) => !!card.messageOnSend
  || !(card.recipient && card.recipient.email)
  || !!(card.buyer && card.buyer.email === card.recipient.email);

// The order's line for a sent card its deletion marked, naming nobody
// once the card has gone: the order kept what the send needed until
// then. A deleted recipient's card keeps its buyer's message. ->
// whether the order changed
export const forgetLine = async (stores, number, { now = new Date() } = {}) => {
  const card = await getCard(stores, number);
  const due = !!card && !!card.order && !deliveryOwed(card)
    && !!(card.scrubOnSend || card.messageOnSend);

  return due ? clearLine(stores, card.order, number,
    { keepMessage: !buyerGone(card), now }) : false;
};

// The buyer's order line for a card that went to `has`'s deleted
// address before the deletion: the recipient's name and address go,
// the buyer's message stays. The deleted account's own orders are
// scrubbed with lib/forget.mjs.
const forgetRecipient = (stores, stored, has, now) => (stored.order
  && !deliveryOwed(stored) && has(stored.recipient) && !has(stored.buyer)
  ? clearLine(stores, stored.order, stored.number,
    { keepMessage: true, now }) : false);

// The cards naming `email`, for an account deleted, each gone card's
// line in its buyer's order first, so a rerun finds it. `orders` holds
// the ids of the account's own orders. A card someone else bought for
// the address after `since` (the deletion's start) is kept, as any new
// one is (#1044 phase 6, criterion 23). -> the numbers changed.
export const scrubFor = async (stores, email, {
  now = new Date(), orders = new Set(), since = null,
} = {}) => {
  const address = String(email || "").trim().toLowerCase();
  const has = (who) => !!who && who.email === address;
  const done = [];

  for (const card of await allCards(stores)) {
    if (since && card.soldAt > since && !has(card.buyer)) continue;
    await forgetRecipient(stores, card, has, now);
    if (await swapCard(stores, card.number,
      (stored) => forDeleted(stored, { has, own: orders, now }))) {
      done.push(card.number);
    }
  }
  if (done.length) {
    log.info({
      event: "giftcard.scrub", cards: done.length, reason: "deleted",
    });
  }

  return done;
};

// A sent card as its deletion asked: scrubbed when it went to a deleted
// address, its message cleared when its buyer's was deleted. -> the
// card as left, or null for no change
const afterSend = (stored, now) => {
  if (deliveryOwed(stored)) return null;
  if (stored.scrubOnSend) return scrubbed(stored, now);
  if (!stored.messageOnSend) return null;

  const next = { ...stored, message: "" };

  delete next.messageOnSend;

  return next;
};

// A card sent on its day, scrubbed as its deletion asked now that it
// has gone. -> whether it was.
export const scrubSent = async (stores, number, { now = new Date() } = {}) => {
  const card = await swapCard(stores, number,
    (stored) => afterSend(stored, now));

  if (card) log.info({ event: "giftcard.scrub", cards: 1, reason: "sent" });

  return !!card;
};

// The cards sent before their send's job could scrub them, each
// scrubbed as its deletion asked, its order's line first, for the jobs.
// -> the numbers
export const scrubLeftovers = async (stores, { now = new Date() } = {}) => {
  const done = [];

  for (const card of await allCards(stores)) {
    if (!afterSend(card, now)) continue;
    await forgetLine(stores, card.number, { now });
    if (await scrubSent(stores, card.number, { now })) done.push(card.number);
  }

  return done;
};
