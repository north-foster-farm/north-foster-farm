// Size limits excepted on #791 (Rule exceptions log) until #1131.

// An account's gift card balance when the account is deleted (#1029,
// docs/gift-cards.md, "When an account changes"): reissued on new
// cards, emailed to the address before the account goes, so nothing
// paid for is lost. The new cards keep no address: the codes go out in
// the one email, and the records name nobody. Store credit is given up
// with the ledger (lib/forget.mjs deletes it).
//
// No money is made or lost on the way. First a move into the address
// still under way lands, and a grant still owed to the account is
// made. Then the ledger is closed by compare-and-swap
// (lib/credit.mjs closeLedger): from then on nothing lands on it and
// nothing is spent from it, and an email change's move of it is
// refused. A claim that came in between is settled against the closed
// ledger. Only then is its gift card money put on cards, as many as it
// takes at no more than one card's cap, cents and all.
//
// The cards are made under keys from the address, the closed
// ledger's grants and when it closed, numbered in the year the ledger
// closed, so a deletion run again after a failure, on any day, finds
// the cards it made. Their codes come from a secret seed on the closed
// ledger (`codeSeed`), so every retry sends the same codes, and an
// email that may not have gone goes again. Once made, their numbers go
// on the closed ledger (`reissued`), and the report counts that money
// on the cards alone. A failure before any card was tried opens the
// ledger again. A deletion that stopped after its cards were made is
// finished by the jobs (lib/forget.mjs finishDeletions), or dropped
// (dropDeletion) when something now refuses it. Money put on cards
// never returns to the ledger, and those cards are never voided here.

import { createHash, randomBytes } from "node:crypto";

import {
  landLive, landMove, landSaved as landSavedOf,
} from "./account-move.mjs";
import { addressHash, listLatest } from "./address-key.mjs";
import {
  CREDIT, GIFT_CARD, HoldPending, closeLedger, dropClosing, getLedger,
  kindOf, leftOf, markReissued, reopenLedger, seedLedger,
  unsettledHolds, worth,
} from "./credit.mjs";
import { finishOwedFor, settleClosed } from "./giftcard-claims.mjs";
import {
  CAPS, CodeSecretMissing, codeFor, codeSecretSet, hashCode, holdNumber,
  issueCard, reissueCode,
} from "./giftcard-records.mjs";
import { sendBalance, sendKept } from "./giftcard-emails.mjs";
import { log } from "./log.mjs";
import { maskEmail } from "./mask.mjs";
import { getCustomer } from "./records.mjs";
import { MERGE } from "./merge-job.mjs";
import { RENAME } from "./rename-job.mjs";

// A closing undone and made again keys new cards: its date differs.
export const keyOf = ({ email, entries, closing }) => `reissue-${createHash(
  "sha256").update(`${addressHash(email)}:${closing || ""}:${JSON
  .stringify(entries.filter((e) => kindOf(e) === GIFT_CARD)
    .map((e) => [e.id, leftOf(e)]))}`)
  .digest("hex").slice(0, 32)}`;

// `amount` in pieces of no more than one card's cap.
export const pieces = (amount) => {
  const most = CAPS.max * 100;
  const out = [];

  for (let left = amount; left > 0; left -= most) {
    out.push(Math.min(left, most));
  }

  return out;
};

// The jobs that freeze a ledger to move it (`movingBy`).
const MOVERS = [RENAME, MERGE];

// Every move into `email` still under way, landed, and one out of it
// taken where it was going: the money is the account's either way. A
// move a job froze is finished through that job (2026-12-16, phase 3
// of #1044: this called mergeLedger for every move).
// The moves a deletion's `start` saved, landed for its rerun with no
// address (lib/account-move.mjs landSaved).
export const landSaved = (stores, moves, options) =>
  landSavedOf(stores, moves, MOVERS, options);

export const landMoves = async (stores, email, {
  now, by, env, mail, drivers = {},
}) => {
  const options = { now, by, env, mail, drivers };

  await landLive(stores, email, MOVERS, options);

  for (const { value } of await listLatest(stores.customers, "credit")) {
    if (value && value.movingTo === email) {
      await landMove(stores, value, MOVERS, options);
    }
  }

  const own = await getLedger(stores, email);

  if (own.movingTo) await landMove(stores, own, MOVERS, options);
};

// The ledger closed, with everything owed to it landed first and every
// claim made meanwhile settled. A failure opens it again, and so does
// a hold for an order not yet recorded (HoldPending): read after the
// close, which refuses every new spend, so none is missed, and its
// give-back finds the money on the ledger. -> the closed ledger
const closed = async (stores, email, { now, by, env, mail }) => {
  await landMoves(stores, email, { now, by, env, mail });
  await finishOwedFor(stores, email, { now });

  await closeLedger(stores, email, { now });
  try {
    await settleClosed(stores, email, { now });

    const ledger = await getLedger(stores, email);
    const pending = await unsettledHolds(stores, ledger);

    if (pending.length) {
      throw new HoldPending(`Orders ${pending.join(", ")} hold some of ` +
        `the ledger of ${maskEmail(email)}, unsettled.`);
    }

    return ledger;
  } catch (error) {
    await reopenLedger(stores, email).catch(() => null);
    throw error;
  }
};

// The closed ledger with its seed, made once (`codeSeed`).
const seeded = async (stores, ledger) => (ledger.codeSeed ? ledger
  : seedLedger(stores, ledger.email, randomBytes(32).toString("hex")));

// A deletion that will make or send cards needs the codes' secret
// (codeFor): without it, it is refused before anything is written.
export const checkCodeSecret = async (stores, email, { env }) => {
  if (codeSecretSet(env)) return;

  const ledger = await getLedger(stores, email);
  const incoming = (await listLatest(stores.customers, "credit"))
    .some(({ value }) => value && value.movingTo === email);

  if (worth(ledger.entries, GIFT_CARD) > 0 || ledger.reissued || incoming) {
    throw new CodeSecretMissing("Set GIFT_CARD_CODE_SECRET (or " +
      "MAINTENANCE_SECRET) to delete an account with gift card money. " +
      "Nothing changed.");
  }
};

// The cards' numbers, held under their keys and put on the closed
// ledger (`reissued`) before any card is written, so the report counts
// each piece once, on the ledger until its card is written. A rerun
// takes the numbers the ledger holds.
export const numbersFor = async (stores, ledger, keys, at) => {
  if (ledger.reissued) return ledger.reissued;

  const numbers = [];

  for (const key of keys) {
    numbers.push(await holdNumber(stores, { key, now: at }));
  }
  await markReissued(stores, ledger.email, numbers);

  return (await getLedger(stores, ledger.email)).reissued;
};

// The cards, made or found, each with its code from the server's
// secret and the ledger's seed: the same codes on every retry. A card
// cut short after its code record is finished (issueCard). One whose
// code the farm has changed since gets a new one. -> { made: [{ card,
// code }], sent }, `sent` when an earlier run marked them all sent
const cardsFor = async (stores, closedLedger, amount, { env, now, by }) => {
  const ledger = await seeded(stores, closedLedger);
  const key = keyOf(ledger);
  const at = ledger.closing ? new Date(ledger.closing) : now;
  const parts = pieces(amount).map((piece, i) => ({
    piece, key: `${key}-${i + 1}`,
    code: codeFor(ledger.codeSeed, `${i + 1}`, { env }),
  }));
  const numbers = await numbersFor(stores, ledger, parts.map((p) => p.key),
    at);
  const made = [];

  for (const [i, { piece, key: cardKey, code }] of parts.entries()) {
    const { card } = await issueCard(stores, {
      amount: piece, origin: "reissue", now: at, key: cardKey, actor: by,
      code, number: numbers[i],
    });

    made.push(card.codeHash === hashCode(code) ? { card, code }
      : await reissueCode(stores, card.number, { now }));
  }

  return { made, sent: made.every(({ card }) => card.emails.reissued) };
};

// -> { cards, amount, credit }: the new cards' numbers, none when the
// account held no gift card money, with what it held of each kind.
// Their email goes unless an earlier run marked it sent: on any doubt
// the same codes go again. A move it cannot finish throws
// LedgerMoving, with nothing done.
export const reissueBalance = async (stores, email, {
  env, mail, now = new Date(), by = "customer",
} = {}) => {
  await checkCodeSecret(stores, email, { env });

  const ledger = await closed(stores, email, { now, by, env, mail });
  const amount = worth(ledger.entries, GIFT_CARD);
  const credit = worth(ledger.entries, CREDIT);

  if (amount <= 0) return { cards: [], amount: 0, credit };

  const { made, sent } = await cardsFor(stores, ledger, amount, {
    env, now, by,
  });
  const numbers = made.map(({ card }) => card.number);

  if (!sent) {
    const customer = await getCustomer(stores, email);

    await sendBalance(stores, made, {
      to: email, name: customer || "", credit,
      env, mail, now,
    });
    log.info({
      event: "giftcard.reissue", by, cards: numbers, amount,
      record: maskEmail(email),
    });
  }

  return { cards: numbers, amount, credit };
};

// A stopped deletion that something now refuses (`wait`: an order
// still open, a return or a payment still settling), dropped, once:
// the cards its gift card money went on, made now if a failure came
// first, are sent with the same codes in an email that keeps the
// account and names what refused it (A4's dropped form), and then the
// ledger is in use again with its store credit and none of that money.
// The cards are never voided and the money never returns to the
// ledger, so no run of failed emails, added cards and orders makes
// more than there was.
// A failed email leaves the ledger closed for the jobs' next run.
// -> whether it was dropped
export const dropDeletion = async (stores, email, {
  env, mail, now = new Date(), by = "jobs", wait = "open",
} = {}) => {
  const ledger = await getLedger(stores, email);

  if (!ledger.closing) return false;

  const amount = worth(ledger.entries, GIFT_CARD);
  const { made } = amount > 0
    ? await cardsFor(stores, ledger, amount, { env, now, by })
    : { made: [] };

  if (made.length) {
    const customer = await getCustomer(stores, email);

    await sendKept(made, {
      to: email, name: customer || "", env, mail, wait,
    });
  }

  const dropped = await dropClosing(stores, email, { now });

  if (dropped) {
    log.info({
      event: "credit.closing_dropped", by, record: maskEmail(email),
      cards: made.map(({ card }) => card.number),
      before: { giftcard: amount, credit: worth(ledger.entries, CREDIT) },
      after: {
        giftcard: worth(dropped.entries, GIFT_CARD),
        credit: worth(dropped.entries, CREDIT),
      },
    });
  }

  return !!dropped;
};
