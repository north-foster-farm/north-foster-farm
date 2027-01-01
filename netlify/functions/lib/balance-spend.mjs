// An account's balances at checkout (#1029, step 2): which the
// customer chose (`use`), what the ledger holds of each, the spend
// before any money moves, the give back after a payment that took
// none, and the record's payments for them. Store credit and gift
// card money live on one ledger (lib/credit.mjs), each its own kind.
//
// The order record names the ledger it spends as `creditFrom`, the
// signed-in account's address, never the email typed on the form.

import { liveAt } from "./address-key.mjs";
import { deletingAt, movingInto } from "./closed-address.mjs";
import { alert } from "./health.mjs";
import {
  CREDIT, GIFT_CARD, LedgerMoving, balanceOf, getLedger, heldBy,
  resolveLedger, restoreCredit, spendCredit, taggedAs,
} from "./credit.mjs";
import { log } from "./log.mjs";
import { maskEmail } from "./mask.mjs";
import { deleteCheckout, getOrder } from "./records.mjs";

// Each kind on the ledger, with the totals' field that says what the
// order takes of it, store credit first: it comes off first and goes
// back first.
const KINDS = [[CREDIT, "credit"], [GIFT_CARD, "giftCard"]];

const amountOf = (order, field) => (order.totals && order.totals[field]) || 0;

// The refusals a customer can act on (the copy deck, E). The customer
// reads both kinds as one, "credit" (2026-12-15: these said "your
// balance", and a changed balance named its kind or "balances").
export const NO_SESSION = "Sign in to use your credit.";
export const MOVING = "We're moving your credit to your new email " +
  "address, so we couldn't use it just now. Try again in a minute.";
// A ledger closed with its account's deletion (#1029). Draft wording.
export const CLOSING = "Your account is being deleted, so we couldn't " +
  "take this order. Nothing was charged.";
const CHANGED = "Your credit changed since this page loaded. Check the " +
  "new total, then place your order again.";

// The request's `use`, held to its shape: absent, or an object whose
// `credit` and `giftCard` are each a boolean or absent, and nothing
// else. -> { credit, giftCard } as booleans, or null for any other.
export const readUse = (value) => {
  if (value === undefined) return { credit: false, giftCard: false };
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }

  const keys = Object.keys(value);
  const known = keys.every((k) => k === "credit" || k === "giftCard");

  if (!known || keys.some((k) => typeof value[k] !== "boolean")) return null;

  return { credit: value.credit === true, giftCard: value.giftCard === true };
};

export const wantsBalance = (use) => !!use && (use.credit || use.giftCard);

// What the account can spend on this submission, of each kind: its
// balance, and what a retry's reserved id already holds (a timeout
// kept the spend for it), or the retry would price the order without
// it and the hold would be lost (security re-re-review, 6427102482).
// `moving` says the ledger is frozen for a move to another address, or
// marked for one into it (`movingFrom`, or a rename's frozen source,
// lib/closed-address.mjs movingInto),
// `closing` that it is closed with its account's deletion, or that
// the deletion's job closes its address (lib/closed-address.mjs).
export const available = async (stores, email, { reservedId, now }) => {
  const ledger = await getLedger(stores, email);
  const of = (kind) => balanceOf(ledger, now, kind)
    + (reservedId ? heldBy(ledger, reservedId, kind) : 0);

  return {
    credit: of(CREDIT), giftCard: of(GIFT_CARD),
    moving: Boolean(ledger.movingTo || ledger.movingFrom)
      || await movingInto(stores, email),
    closing: !!ledger.closing || await deletingAt(stores, email),
  };
};

// The words for a balance that fell short of the order since the page
// priced it, whichever kind it was.
export const changedMessage = () => CHANGED;

// A balance that changed since the page priced the order, as the total
// the page claimed shows it: the ledger gives less than the page took
// off (`total` is above `claimed`), and with every balance plentiful
// the claim would stand (`plenty()`, the total then, is at or below
// it). -> the words, or null for a total that changed for another
// reason.
export const balanceMoved = ({ use, claimed, total, plenty }) => {
  if (!wantsBalance(use) || !Number.isInteger(claimed)) return null;
  if (claimed >= total || plenty() > claimed) return null;

  return CHANGED;
};

// Enough of each balance for any order, to price one as if nothing
// had changed.
export const PLENTY = { credit: Number.MAX_SAFE_INTEGER,
  giftCard: Number.MAX_SAFE_INTEGER };

// One masked line for each change checkout makes to a ledger: the
// order, the kind, the amount, and the account, masked.
const noted = (order, { id, kind, amount, event }) => log.info({
  event, id, kind, amount, by: "customer",
  account: maskEmail(order.creditFrom),
});

// The kinds the order takes something of, with the amount.
const usedKinds = (order) => KINDS
  .map(([kind, field]) => ({ kind, amount: amountOf(order, field) }))
  .filter(({ amount }) => amount > 0);

// Brings the order's hold of one kind to `amount`, under `tag` when
// given.
const holdAt = (stores, order, { id, kind, amount, now, tag }) =>
  spendCredit(stores, order.creditFrom, {
    orderId: id, amount, now, kind, tag,
  });

// What the order id holds of each kind on the account's ledger: a
// retry under the same key may hold some from its first try.
export const holdsAny = async (stores, email, id) => {
  const ledger = await getLedger(stores, email);

  return KINDS.reduce((s, [kind]) => s + heldBy(ledger, id, kind), 0);
};

// One kind brought from what the order held to what it takes, logged
// as spent or as returned by the difference.
const moveHold = async (stores, order, {
  id, kind, from, to, now, tag,
}) => {
  await holdAt(stores, order, { id, kind, amount: to, now, tag });
  if (from === to) return;
  noted(order, {
    id, kind, amount: Math.abs(to - from),
    event: to > from ? "credit.spent" : "credit.returned",
  });
};

// Brings the order's hold of each kind to what its totals say, store
// credit first, a kind it no longer uses to nothing: a retry that
// changed a box leaves the ledger agreeing with the order (QA on gift
// cards, step 2). A spend that fails puts each kind this call changed
// back to what it held before, and throws: LedgerMoving for a ledger
// frozen for a move, any other error for a balance short. With `tag`,
// the `createdAt` of the checkout's record, every hold it leaves
// carries the tag, one made before levelled and tagged.
export const spendBalances = async (stores, order, { id, now, tag }) => {
  const before = await getLedger(stores, order.creditFrom);
  const done = [];

  try {
    for (const [kind, field] of KINDS) {
      const from = heldBy(before, id, kind);
      const to = amountOf(order, field);

      if (from === to && (!tag || to === 0
        || taggedAs(before, id, kind, tag))) continue;
      await moveHold(stores, order, { id, kind, from, to, now, tag });
      done.push(kind);
    }
  } catch (error) {
    // Put back, but never in place of the spend's own failure: a put
    // back that fails is logged, and the hold is the sweep's.
    for (const kind of done) {
      await holdAt(stores, order, {
        id, kind, amount: heldBy(before, id, kind), now,
      }).catch((undone) => log.warn({
        event: "credit.restore_failed", id, kind,
        error: String(undone && undone.message),
      }));
    }
    throw error;
  }
};

// Everything the order id holds on `email`'s ledger, of both kinds,
// back on it and logged: a retry by someone else leaves the first
// try's account whole (gift cards step 2, 22).
export const releaseHolds = (stores, email, { id, now }) =>
  spendBalances(stores, { creditFrom: email }, { id, now });

// One kind back on the ledger, logged; a failure is logged too.
const giveBackOne = async (stores, order, { id, kind, amount, now }) => {
  try {
    // A deletion waits for this give-back, so it may meet the ledger
    // closed (lib/giftcard-reissue.mjs). The ledger is the one that
    // holds the spend (resolveLedger), wherever a move has taken it.
    const ledger = await resolveLedger(stores, { ...order, id })
      || order.creditFrom;
    const { restored } = await restoreCredit(stores, ledger, {
      orderId: id, amount, now, kind, closing: true,
    });

    if (restored) {
      noted(order, { id, kind, amount: restored, event: "credit.returned" });
    }
  } catch (error) {
    log.warn({
      event: "credit.restore_failed", id, kind, error: String(error.message),
    });
  }
};

// Every balance the order spent goes back, after a payment that
// certainly took no money. No refund, so no refund id (#684): the
// whole of what was spent goes back, and a second run finds nothing
// held. A failure stops none of the others.
export const giveBackBalances = async (stores, order, { id, now }) => {
  for (const { kind, amount } of usedKinds(order)) {
    await giveBackOne(stores, order, { id, kind, amount, now });
  }
};

// Every hold the order id has under `tag` on the ledger `credit/<hash>`
// back on it, unless the order is recorded: a checkout's record giving
// back what it holds (docs/resumable-jobs.md, "Checkout", `release`).
// A hold under another tag, or none, is another record's or the
// sweep's (sweepStrandedCredit). -> how much went back.
export const giveBackTagged = async (stores, hash, { id, tag, now }) => {
  const ledger = hash ? await liveAt(stores.customers, `credit/${hash}`) : null;

  if (!ledger || !Array.isArray(ledger.entries) || await getOrder(stores, id)) {
    return 0;
  }

  let back = 0;

  for (const [kind] of KINDS) {
    const amount = heldBy(ledger, id, kind);

    if (amount <= 0 || !taggedAs(ledger, id, kind, tag)) continue;

    const { restored } = await restoreCredit(stores, ledger.email, {
      orderId: id, amount, now, kind, closing: true, tag,
    });

    if (restored) {
      noted({ creditFrom: ledger.email }, { id, kind, amount: restored,
        event: "credit.returned" });
    }
    back += restored;
  }

  return back;
};

// A Venmo checkout whose balance changed under it is ended, so neither
// the page nor the jobs ever capture it: the customer starts again.
export const endVenmoCheckout = async (stores, { key, paypalOrderId, id }) => {
  await deleteCheckout(stores, key, paypalOrderId);
  log.warn({ event: "venmo.balance_changed", id, paypalOrderId });
};

// The Venmo capture's hold (#1029, security review of step 2): the
// balances come off before PayPal is asked to capture, the page's or
// the jobs', and once they are short the checkout ends with nothing
// captured. A capture already completed is never refused. -> null when
// held, or the words for the page.
export const holdForCapture = async (stores, order, {
  key, paypalOrderId, now, tag,
}) => {
  if (!order.creditFrom) return null;
  try {
    await spendBalances(stores, order, { id: order.id, now, tag });

    return null;
  } catch (error) {
    if (error instanceof LedgerMoving) throw error;
    await endVenmoCheckout(stores, { key, paypalOrderId, id: order.id });

    return changedMessage(order, await available(stores, order.creditFrom, {
      reservedId: order.id, now,
    }));
  }
};

// The record's payments for the balances, after the money: gift card
// money, then store credit, so a refund, which walks the payments
// newest first, returns store credit first.
export const balancePayments = (order, at) => [...KINDS].reverse()
  .filter(([, field]) => amountOf(order, field) > 0)
  .map(([kind, field]) => ({
    at, amount: amountOf(order, field), via: kind, method: kind,
  }));

// Whether a payment is one of the balances, not money.
export const balancePaid = (payment) => !!payment
  && (payment.via === CREDIT || payment.via === GIFT_CARD);

// The payment an order answer names: the money payment when there is
// one, else the gift card if its money paid any part, else store
// credit, else the last.
export const answerPayment = (payments) => payments
  .find((p) => !balancePaid(p))
  || payments.find((p) => p.via === GIFT_CARD)
  || payments.at(-1) || {};

// How a covered order is recorded as paid.
export const coveredBy = (order) => {
  if (amountOf(order, "giftCard") > 0) {
    return { via: GIFT_CARD, method: GIFT_CARD };
  }

  return amountOf(order, "credit") > 0 ? { via: CREDIT, method: CREDIT }
    : null;
};

// Every path holds the balances before money moves: the order handler
// before a card or a covered order, holdForCapture before a Venmo
// capture by the page or the jobs. One path still reaches here with a
// hold gone: PayPal reports a capture already completed (the page's
// request died after it) and the stranded sweep has since given the
// hold back. The money is in, so the order stands, the balance is
// spent if it is there, and the farm hears if it is not (security
// re-review, 6426747224).
const settleOne = async (stores, order, { kind, amount, now }) => {
  const ledger = await getLedger(stores, order.creditFrom);

  if (heldBy(ledger, order.id, kind) >= amount) return;
  await holdAt(stores, order, { id: order.id, kind, amount, now });
  noted(order, { id: order.id, kind, amount, event: "credit.spent" });
};

export const settleBalances = async (stores, order, { env, mail, now }) => {
  if (!order.creditFrom) return;

  for (const { kind, amount } of usedKinds(order)) {
    try {
      await settleOne(stores, order, { kind, amount, now });
    } catch (error) {
      // `balance`, not `kind`: the alert's line names its own kind.
      const detail = {
        id: order.id, credit: amount, balance: kind,
        error: String(error && error.message),
      };

      log.error({ event: "credit.unspent", ...detail });
      await alert(stores, "credit.unspent", detail, { env, mail, now });
    }
  }
};
