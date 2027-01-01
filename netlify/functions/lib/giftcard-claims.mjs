// Adding a gift card to an account (#1029, docs/gift-cards.md, "Adding
// a card to an account"): the card is claimed by compare-and-swap,
// then the ledger takes the grant (lib/credit.mjs grantGiftCard), then
// the card is marked granted. The card's own record makes the grant
// happen once: the ledger alone would let one card reach two accounts.
//
// A claim belongs to an account, not an address. Its grant goes where
// the claiming address's ledger is now (followLedger): moved by an
// email change before the grant landed, it follows the account. A
// grant the ledger refuses, past the account's cap or into a ledger
// closed for its account's deletion, lets the claim go, so the card
// keeps its value and can be added again. A grant that failed for any
// other reason stays owed (giftcard-open/<number>) for the account's
// retry, the jobs or the deletion, which each first look for it on
// every ledger, so it is never made twice.
//
// One log line for each card added, written by the one call whose
// compare-and-swap marked it granted, however many ran at once.

import { listLatest } from "./address-key.mjs";
import {
  currentAddress, movingInto, refuseDeleting,
} from "./closed-address.mjs";
import {
  GIFT_CARD, LedgerClosing, LedgerMoving, OverCap, capBalance,
  dropClosedMarks, followLedger, getLedger, grantGiftCard, healedLedger,
  kindOf,
} from "./credit.mjs";
import {
  CAPS, cardBalance, deliveryOwed, findByCode, getCard, openCards, openKey,
  swapCard,
} from "./giftcard-records.mjs";
import { log } from "./log.mjs";
import { maskEmail } from "./mask.mjs";

const emailOf = (value) => String(value || "").trim().toLowerCase();

const INVALID = Object.freeze({ status: "invalid" });

// The most times a grant follows a ledger that moved under it.
const FOLLOWS = 5;

// A card an account may take: sold, unclaimed, with value left.
const claimable = (card) => !!card && card.status === "active"
  && !card.claimed && cardBalance(card) > 0;

// A claim made and its grant still owed.
export const grantOwed = (card) => !!card && !!card.claimed
  && !!card.claimed.email && !card.claimed.grantedAt;

// Where a claim's account is now.
const accountOf = (stores, card) =>
  followLedger(stores, card.claimed.email, card.claimed.at);

// Whether the card's claim is `email`'s account's, under this address
// or one it moved from.
const claimedBy = async (stores, card, email) => !!card && !!card.claimed
  && !!card.claimed.email && (card.claimed.email === email
    || await accountOf(stores, card) === email);

// Whether a ledger holds this card's grant, under any id.
const holds = (ledger, number) => !!ledger && Array.isArray(ledger.entries)
  && ledger.entries.some((e) => kindOf(e) === GIFT_CARD
    && e.from.card === number);

// Whether the grant landed anywhere: at `to` first, then on every
// ledger, for a grant that moved with its account.
const grantedSomewhere = async (stores, card, to) => {
  if (holds(await getLedger(stores, to), card.number)) return true;

  return (await listLatest(stores.customers, "credit"))
    .some(({ value }) => holds(value, card.number));
};

// The card's open marker gone, unless an email is still owed on it.
const letGo = async (stores, card) => {
  if (!deliveryOwed(card)) await stores.orders.delete(openKey(card.number));
};

// The card marked granted. Only the call whose compare-and-swap marks
// it writes `line`, the one log line. -> whether this call marked it.
const markGranted = async (stores, card, { now, line }) => {
  const marked = await swapCard(stores, card.number, (stored) => (
    grantOwed(stored) ? {
      ...stored, claimed: { ...stored.claimed, grantedAt: now.toISOString() },
    } : null));

  await letGo(stores, card);
  if (marked) log.info(line);

  return !!marked;
};

// The claim let go: the card is as it was before it, with its value.
// A grant that landed after all is marked instead. -> the answer.
const release = async (stores, card, to, { now, line, why }) => {
  if (await grantedSomewhere(stores, card, to)) {
    await markGranted(stores, card, { now, line });

    return {
      status: "added", number: card.number, amount: card.claimed.amount,
    };
  }

  const { email } = card.claimed;
  const freed = await swapCard(stores, card.number, (stored) => (
    grantOwed(stored) && stored.claimed.email === email
      ? { ...stored, claimed: null } : null));

  await letGo(stores, card);
  if (freed) {
    log.info({
      event: "giftcard.released", card: card.number, reason: why,
      account: maskEmail(email),
      before: { balance: 0 }, after: { balance: cardBalance(freed) },
    });
  }

  return { status: why, number: card.number };
};

// The log line for a card added: who acted, the card, the amount and
// the account, masked.
const addLine = (card, to, { event, by }) => ({
  event, by, card: card.number, amount: card.claimed.amount,
  account: maskEmail(to),
  before: { balance: card.claimed.amount }, after: { balance: 0 },
});

// The owed grant made where the claim's account is now, unless it
// landed already, then the card marked granted. `fresh` is a claim
// this call made, whose grant cannot have landed yet. -> { status:
// "added" | "over_cap" | "closing" | "moving", number, amount? }
const settle = async (stores, card, {
  now, fresh = false, event, by, granted = null,
}) => {
  const { number, claimed } = card;

  for (let i = 0; i < FOLLOWS; i += 1) {
    const to = await accountOf(stores, card);
    const line = addLine(card, to, { event, by });

    try {
      if (fresh || !await grantedSomewhere(stores, card, to)) {
        const ledger = await grantGiftCard(stores, to, {
          amount: claimed.amount, card: number, now,
          reissued: card.origin === "reissue",
        });

        // The ledger as this grant left it, for the card-added email,
        // which never reads it again (#1044 criterion 30).
        if (granted) granted(ledger);
      }
      await markGranted(stores, card, { now, line });

      return { status: "added", number, amount: claimed.amount };
    } catch (error) {
      if (error instanceof OverCap || error instanceof LedgerClosing) {
        return release(stores, card, to, {
          now, line, why: error instanceof OverCap ? "over_cap" : "closing",
        });
      }
      // A ledger that began to move under the grant: follow it.
      if (!(error instanceof LedgerMoving)) throw error;
    }
  }

  return { status: "moving", number };
};

// A card this account claimed already: its owed grant finished, and
// the answer "already" unless the grant was refused.
const again = async (stores, card, how) => {
  const done = card.claimed.grantedAt ? null : await settle(stores, card, how);

  return !done || done.status === "added"
    ? { status: "already", number: card.number } : done;
};

// Claims the card for `email` and grants its whole balance.
// -> { status: "added" | "already" | "invalid" | "over_cap" |
// "closing" | "moving", number?, amount? }
const claimFor = async (stores, card, email, {
  now, event, by, granted,
}) => {
  const how = { now, event, by, granted };

  if (await claimedBy(stores, card, email)) return again(stores, card, how);
  if (!claimable(card)) return INVALID;

  const amount = cardBalance(card);
  const to = await followLedger(stores, email, now.toISOString());

  // Answered early, before any claim; the grant checks both again.
  if ((await getLedger(stores, to)).closing) {
    return { status: "closing", number: card.number };
  }
  if (await capBalance(stores, to) + amount > CAPS.accountMax * 100) {
    return { status: "over_cap", number: card.number };
  }

  // Marked before the claim, so a claim cut short is found by the jobs.
  await stores.orders.set(openKey(card.number), { since: now.toISOString() });

  const claimed = await swapCard(stores, card.number, (stored) => (
    claimable(stored) && cardBalance(stored) === amount ? {
      ...stored,
      claimed: {
        at: now.toISOString(), email, amount, grantedAt: null,
      },
    } : null));

  if (!claimed) {
    const fresh = await getCard(stores, card.number);

    return await claimedBy(stores, fresh, email) ? again(stores, fresh, how)
      : INVALID;
  }

  return settle(stores, claimed, { ...how, fresh: true });
};

// Whether a job's move holds `email`'s ledger: frozen by it toward
// another address (`movingBy`) or marked for one into it
// (`movingFrom`), from the freeze's start until `drop-ledger`.
const movingAt = async (stores, email, held = null) => {
  const ledger = held ?? await getLedger(stores, email);

  return Boolean(ledger.movingBy || ledger.movingFrom)
    || movingInto(stores, email);
};

// A customer adds a card by its code. -> { status, number?, amount? }
// While a job (`movingBy`) holds the account's own ledger frozen for
// a move, the claim is answered as moving, before anything is claimed,
// as a spend is (#1044 criterion 24): the job finishes the move, and
// the card is added at the new address after. A freeze no job holds,
// from before the base, is followed, as before. `granted` is given the
// ledger as the grant left it.
export const redeemCard = async (stores, {
  code, email, now = new Date(), granted = null,
}) => {
  const card = await findByCode(stores, code);
  const to = await currentAddress(stores, emailOf(email));

  if (!card) return INVALID;
  if (await movingAt(stores, to)) {
    return { status: "moving", number: card.number };
  }

  return claimFor(stores, card, to, {
    now, event: "giftcard.add", by: "customer", granted,
  });
};

// The farm moves a card to an account for its holder (`giftcards
// claim`). -> the answer, as redeemCard's.
export const claimCard = async (stores, number, {
  email, now = new Date(), by = "farm",
}) => {
  const card = await getCard(stores, number);

  if (!card) throw new Error(`No gift card ${number}.`);

  // A closed address's claim lands at the new one
  // (lib/closed-address.mjs), answered as moving while a move holds it.
  const to = await currentAddress(stores, emailOf(email));

  await refuseDeleting(stores, to);
  // A mark whose move is over is healed first (the merge's criterion
  // 36), so the claim lands.
  if (await movingAt(stores, to, await healedLedger(stores, to))) {
    return { status: "moving", number: card.number };
  }

  return claimFor(stores, card, to, {
    now, event: "giftcard.claim", by,
  });
};

// The cards whose grant is owed, with where each claim's account is
// now. -> [{ key, number, card, to }]
const owed = async (stores) => {
  const found = [];

  for (const open of await openCards(stores)) {
    if (grantOwed(open.card)) {
      found.push({ ...open, to: await accountOf(stores, open.card) });
    }
  }

  return found;
};

// Every claim whose grant did not land, finished, for the jobs. One
// refused (past the cap, or for an address whose account was deleted)
// is let go, so the card keeps its value. A ledger still moving is
// left for the next run. Then the marks on deleted accounts' addresses
// past their hour go (lib/credit.mjs CLOSED_MS). -> the numbers
// finished.
export const finishClaims = async (stores, { now = new Date() } = {}) => {
  const done = [];

  for (const { key, number, card } of await openCards(stores)) {
    if (grantOwed(card)) {
      try {
        const result = await settle(stores, card, {
          now, event: "giftcard.add", by: "jobs",
        });

        if (result.status === "added") done.push(number);
      } catch (error) {
        log.warn({
          event: "giftcard.finish_failed", card: number,
          error: String(error && error.message),
        });
      }
    } else if (!deliveryOwed(card)) {
      // Nothing owed any more: no claim to finish, no email to send.
      await stores.orders.delete(key);
    }
  }
  await dropClosedMarks(stores, { now });

  return done;
};

// For a deletion, before its ledger closes: every grant owed to the
// account made. A failure is raised, and the deletion waits.
export const finishOwedFor = async (stores, email, { now = new Date() }) => {
  for (const { card, to } of await owed(stores)) {
    if (to === email) {
      await settle(stores, card, { now, event: "giftcard.add", by: "jobs" });
    }
  }
};

// For a deletion, once its ledger is closed: a claim that came in
// between is marked granted if the closed ledger holds it, and let go
// if not. Nothing more can land there, so the answer stands.
export const settleClosed = async (stores, email, { now = new Date() }) => {
  for (const { card, to } of await owed(stores)) {
    if (to === email) {
      await release(stores, card, to, {
        now, line: addLine(card, to, { event: "giftcard.add", by: "jobs" }),
        why: "closing",
      });
    }
  }
};
