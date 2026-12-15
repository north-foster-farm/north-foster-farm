// A card held back by the count of cards to one inbox (#1029, step 4,
// criteria 26 and 31; lib/giftcard-limit.mjs): it stays good, marked
// held, with no email, until the farm sends it. The jobs leave it.
// Each held card is also listed under giftcard-held/<number>, which
// `bin/nff giftcards list --held` reads. The farm is alerted once a
// day for each inbox as cards are held, and again once a day, with
// the count, while any card has waited more than a day. Sending one
// (`bin/nff giftcards send <number>`) counts nothing.

import { takeSend } from "./giftcard-limit.mjs";
import { deliveryOwed, getCard, swapCard } from "./giftcard-records.mjs";
import { alert } from "./health.mjs";
import { log } from "./log.mjs";

const PREFIX = "giftcard-held/";
// When the jobs last alerted for cards held more than a day.
const ALERTED = "giftcard-alerted/held";
const DAY_MS = 24 * 3_600_000;
export const LIST_HELD = "bin/nff giftcards list --held";

export const heldKey = (number) => `${PREFIX}${number}`;

// Whether a card is counted when it is emailed: one sold in the cart,
// unless the farm sends it by hand.
const counted = (card, { uncounted = false }) => !uncounted && !!card.order;

// The card held: active, marked, listed, its mark for the jobs dropped.
const hold = async (stores, { key, number }, now) => {
  const at = now.toISOString();

  await swapCard(stores, number, (stored) => ({
    ...stored, status: "active", held: { at },
  }));
  await stores.orders.set(heldKey(number), { at });
  await stores.orders.delete(key);
  log.info({
    event: "giftcard.held", by: "site", card: number,
    before: { held: false }, after: { held: true },
  });
};

// Whether the card at `open` may be emailed now: counted, or held and
// the farm alerted. A card already held waits for the farm. -> true to
// send
export const mayEmail = async (stores, open, options, to) => {
  const now = options.now || new Date();

  if (!counted(open.card, options)) return true;
  if (open.card.held) return false;

  const taken = await takeSend(stores, to, { card: open.number, now });

  if (taken.sent) return true;
  await hold(stores, open, now);
  if (taken.first) {
    await alert(stores, "giftcard.held", {
      card: open.number, order: open.card.order, command: LIST_HELD,
    }, { env: options.env, mail: options.mail, now, dedupe: false });
  }

  return false;
};

// A card sent, listed as held no more.
export const unhold = (stores, number) => stores.orders.delete(
  heldKey(number));

// Every card listed as held: those still held and owed their email,
// and the entries left by a card voided or sent some other way. ->
// { held: [{ number, card, at }], stale: [number] }
export const heldCards = async (stores) => {
  const held = [];
  const stale = [];

  for (const { key } of await stores.orders.list(PREFIX)) {
    const number = key.slice(PREFIX.length);
    const card = await getCard(stores, number);

    if (card && card.held && deliveryOwed(card)) {
      held.push({ number, card, at: card.held.at });
    } else {
      stale.push(number);
    }
  }

  return { held: held.sort((a, b) => a.number.localeCompare(b.number)),
    stale };
};

// The entries of cards no longer held, removed.
const clearStale = async (stores, stale) => {
  for (const number of stale) {
    await unhold(stores, number);
    log.info({
      event: "giftcard.held_cleared", by: "jobs", card: number,
      before: { listed: true }, after: { listed: false },
    });
  }
};

// The jobs' reminder: while any card has been held more than a day,
// the farm alerted again, once a day, with how many are held. -> how
// many the alert named, or 0 for none sent
export const alertHeld = async (stores, { env, mail, now = new Date() }) => {
  const { held, stale } = await heldCards(stores);

  await clearStale(stores, stale);

  const waited = held.filter((h) => now - Date.parse(h.at) > DAY_MS);
  const last = await stores.orders.get(ALERTED);

  if (!waited.length || (last && now - Date.parse(last.at) < DAY_MS)) {
    return 0;
  }
  await stores.orders.set(ALERTED, { at: now.toISOString() });
  log.info({
    event: "giftcard.held_alerted", by: "jobs", held: held.length,
    before: last ? { at: last.at } : null, after: { at: now.toISOString() },
  });
  await alert(stores, "giftcard.held", {
    held: held.length, overADay: waited.length, command: LIST_HELD,
  }, { env, mail, now, dedupe: false });

  return held.length;
};
