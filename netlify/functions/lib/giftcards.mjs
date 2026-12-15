// A gift card's life (#1029, docs/gift-cards.md): sold or printed
// blank (lib/giftcard-records.mjs), activated, added to an account
// (lib/giftcard-claims.mjs), spent at the stall, voided, reported and,
// years on, scrubbed.
//
// Each change writes one log line: the card's number, the amounts
// before and after, who acted, and an address only masked.

import { listLatest } from "./address-key.mjs";
import { GIFT_CARD, worth } from "./credit.mjs";
import { SCRUB_AFTER_YEARS } from "./forget.mjs";
import { grantOwed } from "./giftcard-claims.mjs";
import {
  blankCard, cardBalance, checkAmount, getCard, openKey, swapCard,
} from "./giftcard-records.mjs";
import { allCards, scrubWhere } from "./giftcard-scrub.mjs";
import { refOf } from "./group-log.mjs";
import { log } from "./log.mjs";

export {
  claimCard, finishClaims, redeemCard,
} from "./giftcard-claims.mjs";
export { sendDueCards } from "./giftcard-cart.mjs";
export {
  CAPS, cardBalance, findByCode, getCard, issueCard, reissueCode,
} from "./giftcard-records.mjs";

// How a blank card sold at a market was paid.
export const PAID = ["cash", "venmo", "check", "card"];

// The most cards one print run makes.
export const PRINT_MAX = 100;

const sumOf = (list) => (list || []).reduce((s, x) => s + x.amount, 0);

// Value taken off a card presented at the stall (`giftcards redeem`):
// whole dollars, never more than its balance. -> the card.
export const spendCard = async (stores, number, {
  amount, note = "", by = "farm", ref = null, now = new Date(),
}) => {
  if (!(Number.isInteger(amount) && amount > 0 && amount % 100 === 0)) {
    throw new Error("An amount is a whole number of dollars above zero.");
  }

  let before = 0;
  const card = await swapCard(stores, number, (stored) => {
    before = cardBalance(stored);
    if (stored.status !== "active") {
      throw new Error(`Gift card ${number} is ${stored.status}. Nothing ` +
        "changed.");
    }
    if (amount > before) {
      throw new Error(`Gift card ${number} holds $${before / 100}, less ` +
        `than $${amount / 100}. Nothing changed.`);
    }

    return {
      ...stored,
      spent: [...stored.spent, {
        at: now.toISOString(), amount, ref, note: String(note || ""), by,
      }],
    };
  });

  if (!card) throw new Error(`No gift card ${number}.`);
  log.info({
    event: "giftcard.redeem", by, card: number, amount,
    before: { balance: before }, after: { balance: cardBalance(card) },
  });

  return card;
};

// Stops a card: its balance is voided and its code refused from now
// on. `refunded` when its sale was refunded too. A card whose claim
// still owes its grant is refused: that money is on its way to an
// account, and voiding the card would not stop it. -> the card.
export const voidCard = async (stores, number, {
  reason = "", now = new Date(), refunded = false, by = "farm",
} = {}) => {
  let before = null;
  const card = await swapCard(stores, number, (stored) => {
    if (stored.status === "void") {
      throw new Error(`Gift card ${number} is already void.`);
    }
    if (grantOwed(stored)) {
      throw new Error(`Gift card ${number} is being added to an account, ` +
        "and the claim hasn't finished. Nothing changed. Run this again " +
        "once the claim has finished: the jobs finish it within minutes.");
    }
    // Its value is on an account now, so no refund voids the card: this
    // check and the void are one conditional write (#1029, step 4). The
    // farm's own void of one, with nothing left on it, still stands.
    if (stored.claimed && refunded) {
      throw new Error(`Gift card ${number} was added to an account, so ` +
        "a refund can't void it. Nothing changed.");
    }
    before = { status: stored.status, balance: cardBalance(stored) };

    return {
      ...stored, status: "void",
      voided: {
        at: now.toISOString(), amount: before.balance,
        reason: String(reason || ""), refunded,
      },
    };
  });

  if (!card) throw new Error(`No gift card ${number}.`);
  await stores.orders.delete(openKey(number));
  log.info({
    event: "giftcard.void", by, card: number, refunded, before,
    after: { status: "void", balance: 0 },
  });

  return card;
};

// The check of a print run's count, before anything is made.
export const checkCount = (count) => {
  if (!(Number.isInteger(count) && count >= 1 && count <= PRINT_MAX)) {
    throw new Error(`--count is a whole number from 1 to ${PRINT_MAX}.`);
  }

  return count;
};

// `count` blank cards for a market, numbered in turn. -> { cards,
// codes }, each code the plain one for the sheet, this once.
export const printCards = async (stores, { count, now = new Date(), by }) => {
  checkCount(count);

  const cards = [];
  const codes = [];

  for (let i = 0; i < count; i++) {
    const made = await blankCard(stores, { now });

    cards.push(made.card);
    codes.push(made.code);
  }
  log.info({
    event: "giftcard.print", by: by || "farm", count,
    cards: cards.map((c) => c.number),
  });

  return { cards, codes };
};

// The checks an activation makes before anything is written: the
// amount within the card's caps, `paid` one of PAID, the card blank.
// -> the amount
export const checkActivation = (card, { number, amount, paid }) => {
  checkAmount(amount);
  if (!PAID.includes(paid)) {
    throw new Error(`--paid is one of ${PAID.join(", ")}. Nothing changed.`);
  }
  if (!card) throw new Error(`No gift card ${number}.`);
  if (card.status !== "blank") {
    throw new Error(`Gift card ${number} is ${card.status}, not blank. ` +
      "Nothing changed.");
  }

  return amount;
};

// A blank card given its value when it was sold at a market: active,
// once, sold `now`, within the card's caps, with the sale's Square ids
// (`square`, { orderId, paymentId, customerId }) when it has them.
// -> the card.
export const activateCard = async (stores, number, {
  amount, paid, square = null, now = new Date(), by = "farm",
}) => {
  const card = await swapCard(stores, number, (stored) => {
    checkActivation(stored, { number, amount, paid });

    return {
      ...stored, status: "active", amount, soldAt: now.toISOString(),
      // Paid by card is a Square payment, rung at the register.
      payment: { via: paid === "card" ? "square" : paid, method: paid },
      square,
    };
  });

  if (!card) throw new Error(`No gift card ${number}.`);
  log.info({
    event: "giftcard.activate", by, card: number, amount, paid,
    before: { status: "blank", amount: 0 }, after: { status: "active", amount },
  });

  return card;
};

// One Square sale backs one card (#1044): its claim
// (giftcard-sale/<order id>), made only if absent before the card is
// written, so of two commands at once on one sale one goes on. A claim
// holds the command's `key` until its card is done, so the same
// command run again after a failure finds the sale its own. One whose
// card never took the sale lets go after CLAIM_MS.
const saleKeyOf = (orderId) => `giftcard-sale/${orderId}`;

export const CLAIM_MS = 60 * 60_000;

// Whether a claim no card took is past CLAIM_MS.
const lapsed = async (stores, orderId, claim, now) => {
  const card = await getCard(stores, claim.number);

  return !(card && card.square && card.square.orderId === orderId)
    && now.getTime() - Date.parse(claim.at) >= CLAIM_MS;
};

// The number of the card that holds Square order `orderId`, or null
// when none does or the sale is `key`'s own.
export const saleHolder = async (stores, orderId, {
  key, now = new Date(),
}) => {
  const claim = await stores.orders.get(saleKeyOf(orderId));

  if (!claim || (claim.key && claim.key === key)) return null;
  if (claim.key && await lapsed(stores, orderId, claim, now)) return null;

  return claim.number;
};

// Square order `orderId` claimed for card `number` under `key`.
// -> null, or the number of the card that holds it already
export const claimSale = async (stores, orderId, {
  key, number, now = new Date(),
}) => {
  const value = { key, number, at: now.toISOString() };

  for (let i = 0; i < 3; i++) {
    if (await stores.orders.create(saleKeyOf(orderId), value)) return null;

    const found = await stores.orders.getTagged(saleKeyOf(orderId));

    if (!found) continue;

    const held = await saleHolder(stores, orderId, { key, now });

    if (held) return held;
    if (await stores.orders.swap(saleKeyOf(orderId), value, found.etag)) {
      return null;
    }
  }

  throw new Error(`The claim on Square order ${orderId} kept changing. ` +
    "Try again.");
};

// Who holds Square order `orderId`'s claim, read again just before
// the card is written: a claim taken over after CLAIM_MS is no longer
// `key`'s. -> null while it is, or the number that holds it
export const saleTaken = async (stores, orderId, { key }) => {
  const claim = await stores.orders.get(saleKeyOf(orderId));

  if (claim && claim.key === key) return null;

  return (claim && claim.number) || "another card";
};

// A sale's card done: its claim keeps the number and lets go of the
// key, so the same sale entered again is refused.
export const finishSale = (stores, orderId, { number, now = new Date() }) =>
  stores.orders.set(saleKeyOf(orderId), { number, at: now.toISOString() });

// A report row, with its card's origin, payment and Square ids.
const rowOf = (card) => ({
  number: card.number, soldAt: card.soldAt, amount: card.amount,
  spent: sumOf(card.spent), claimed: card.claimed ? card.claimed.amount : 0,
  voided: card.voided ? card.voided.amount : 0, balance: cardBalance(card),
  origin: card.origin, payment: card.payment || null,
  square: card.square || null,
});

// Whether a ledger's grants are counted here: not for a frozen source
// whose target holds them already.
const counted = (ledger, ledgers) => !ledger.movingTo
  || !ledgers.some((other) => (other.entries || [])
    .some((e) => e.mergedFrom === refOf(ledger.email)));

// What a ledger's gift card money counts here. A closed ledger's new
// cards (`reissued`) count once written, so the ledger keeps only the
// pieces whose cards are not written yet.
const ledgerPart = (ledger, cards) => {
  const value = worth(ledger.entries, GIFT_CARD);

  if (!(ledger.closing && ledger.reissued)) return value;

  const written = ledger.reissued.map((n) => cards.get(n)).filter(Boolean)
    .reduce((s, c) => s + c.amount, 0);

  return Math.max(0, value - written);
};

// The gift card money on every ledger, each grant counted once.
const onLedgers = async (stores, cards) => {
  const ledgers = (await listLatest(stores.customers, "credit"))
    .map(({ value }) => value)
    .filter((l) => l && Array.isArray(l.entries));

  return ledgers.filter((l) => counted(l, ledgers))
    .reduce((s, l) => s + ledgerPart(l, cards), 0);
};

// The register (`giftcards report`): each card of `year` (by its
// number), or of every year, with its origin and how it was paid, and
// what the farm still owes: the value left on active cards not yet
// added to an account (`onCards`), and with no `year` the gift card
// money on the accounts too (`onAccounts`), which no year divides.
// -> { cards: [{ number, origin, payment, square, soldAt, amount,
// spent, claimed, voided, balance }], onCards, onAccounts,
// outstanding }
export const reportCards = async (stores, { year = null } = {}) => {
  const every = await allCards(stores);
  const cards = every
    .filter((c) => !year || c.number.startsWith(`${year}-`));
  // A card bought in the cart and waiting for its email is owed too.
  const onCards = cards
    .filter((c) => ["active", "pending"].includes(c.status))
    .reduce((s, c) => s + cardBalance(c), 0);
  const onAccounts = year ? 0 : await onLedgers(stores,
    new Map(every.map((c) => [c.number, c])));

  return {
    cards: cards.map(rowOf), onCards, onAccounts,
    outstanding: onCards + onAccounts,
  };
};

// Retention: each card sold more than SCRUB_AFTER_YEARS ago (the
// customer records' schedule, lib/forget.mjs) loses the people on it
// (lib/giftcard-scrub.mjs). -> the numbers scrubbed.
export const scrubCards = (stores, { now = new Date() } = {}) => {
  const cutoff = new Date(now);

  cutoff.setUTCFullYear(cutoff.getUTCFullYear() - SCRUB_AFTER_YEARS);

  return scrubWhere(stores, (card) =>
    (card.soldAt || card.createdAt) < cutoff.toISOString(),
  { now, why: "expired" });
};
