// A gift card without the people on it (#1029, docs/gift-cards.md,
// "When an account changes"): its buyer, its recipient, its message
// and the address that took it go; its number, value, sale date,
// state and what was spent of it stay, for the books. For retention
// (lib/giftcards.mjs scrubCards) and a deleted account
// (lib/forget.mjs). A claim whose grant is still owed keeps its
// address until the grant lands. A deleted account never loses someone
// else's card: one it bought that is still to go out loses the buyer
// and goes on its day, and one on its way to it goes out on its day
// and is scrubbed once it has (`scrubOnSend`, lib/giftcard-send.mjs).

import { cardKey, deliveryOwed, swapCard } from "./giftcard-records.mjs";
import { log } from "./log.mjs";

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

// A card naming a deleted address, as the deletion leaves it, or null
// for no change: `has(who)` says whether `who` is that address.
const forDeleted = (card, has, now) => {
  if (![card.buyer, card.recipient, card.claimed].some(has)) return null;
  if (deliveryOwed(card) && has(card.recipient)) {
    return card.scrubOnSend ? null
      : { ...card, scrubOnSend: now.toISOString() };
  }
  if (deliveryOwed(card) && has(card.buyer)) return { ...card, buyer: null };

  return names(card) ? scrubbed(card, now) : null;
};

// The cards naming `email`, for an account deleted. -> the numbers
// changed.
export const scrubFor = async (stores, email, { now = new Date() } = {}) => {
  const address = String(email || "").trim().toLowerCase();
  const has = (who) => !!who && who.email === address;
  const done = [];

  for (const card of await allCards(stores)) {
    if (await swapCard(stores, card.number,
      (stored) => forDeleted(stored, has, now))) done.push(card.number);
  }
  if (done.length) {
    log.info({
      event: "giftcard.scrub", cards: done.length, reason: "deleted",
    });
  }

  return done;
};

// A card sent on its day to an address deleted meanwhile, scrubbed now
// that it has gone. -> whether it was.
export const scrubSent = async (stores, number, { now = new Date() } = {}) => {
  const card = await swapCard(stores, number, (stored) => (stored.scrubOnSend
    && !deliveryOwed(stored) ? scrubbed(stored, now) : null));

  if (card) log.info({ event: "giftcard.scrub", cards: 1, reason: "sent" });

  return !!card;
};
