// A buying group's credit (#471): stored value the farm grants a
// member, the host reward or a share of it (lib/rounds.mjs), spent on
// a later order alongside member pricing. It is the site's own, in
// the customers store under `credit/<hashed email>` (#758), never
// Square's: a
// ledger of grants, each with what has been spent of it, so the
// books show every dollar and where it went.
//
// Credit expires at the end of the year it was granted (James,
// 6405284935: a firm rule), by the farm's clock. An expired grant
// stays on the ledger, worth nothing. A refund of an order paid with
// credit puts the credit back on the grants it came from, first
// (James, 6405215783).
//
// Gift card money (#1029, 2026-12-15) is a second balance on the same
// ledger: an entry whose `from.kind` is "giftcard", which never
// expires (`expiresAt: null`). Every other entry, one from before
// gift cards included, is store credit. Each function that reads or
// changes a balance takes a `kind`, store credit unless told, and
// touches entries of that kind alone.

import { randomUUID } from "node:crypto";

import {
  instant, parts,
} from "../../../assets/scripts/order/lib/zoned.mjs";
import {
  addressHash, deleteAddressed, dropOldForms, findAddressed, listLatest,
} from "./address-key.mjs";
import { refOf } from "./group-log.mjs";
import { log } from "./log.mjs";
import { maskEmail } from "./mask.mjs";
import { getOrder } from "./records.mjs";

const emailOf = (value) => String(value || "").trim().toLowerCase();

export const creditKey = (email) => `credit/${addressHash(email)}`;

// Every form of a ledger's key, old ones included (#758).
export const deleteLedger = (stores, email) =>
  deleteAddressed(stores.customers, "credit", email);

// When a grant made at `now` expires: 11:59 PM on 31 December of the
// same year, or, for a grant made in December, of the following year
// (James, 2026-10-26: credit granted in December 2026 runs to the end
// of 2027), as an instant.
export const yearEnd = (now, timeZone) => {
  const { year, month } = parts(now, timeZone);

  return instant(`${month === 12 ? year + 1 : year}-12-31`, 23, 59, timeZone)
    .toISOString();
};

// Under its hashed key, or a key from before the switch (#758).
export const getLedger = async (stores, email) => {
  const found = await findAddressed(stores.customers, "credit", email);

  return found ? found.value : { email: emailOf(email), entries: [] };
};

export const spentOf = (entry) =>
  (entry.spent || []).reduce((s, x) => s + x.amount, 0);

// What the farm voided of a grant (#495).
export const voidedOf = (entry) =>
  (entry.voided || []).reduce((s, x) => s + x.amount, 0);

export const leftOf = (entry) => entry.amount - spentOf(entry)
  - voidedOf(entry);

// The two kinds of money on a ledger.
export const CREDIT = "credit";
export const GIFT_CARD = "giftcard";

// The one test of an entry's kind.
export const kindOf = (entry) =>
  (entry.from && entry.from.kind === GIFT_CARD ? GIFT_CARD : CREDIT);

// The entries of one kind, and the one check of a `kind` a caller
// passes: every function that takes one comes through here first.
// The message names the bad value's type, never the value.
const ofKind = (kind) => {
  if (kind !== CREDIT && kind !== GIFT_CARD) {
    throw new TypeError(`A ledger's kind is "${CREDIT}" or "${GIFT_CARD}"` +
      `, not this ${kind === null ? "null" : typeof kind}.`);
  }

  return (entry) => kindOf(entry) === kind;
};

// Gift card money is live at any date. Store credit is live until its
// expiry, and one with none on it is not.
export const live = (entry, now) => kindOf(entry) === GIFT_CARD
  || (typeof entry.expiresAt === "string"
    && now.toISOString() <= entry.expiresAt);

// Soonest expiry first, and no expiry last.
export const bySoonest = (a, b) => {
  if (a.expiresAt === b.expiresAt) return 0;
  if (!a.expiresAt) return 1;
  if (!b.expiresAt) return -1;

  return a.expiresAt.localeCompare(b.expiresAt);
};

// What entries hold now of one kind, in cents: the unexpired grants,
// less what was spent of them.
const worth = (entries, now, kind) => {
  const mine = ofKind(kind);

  return entries.filter((e) => mine(e) && live(e, now))
    .reduce((s, e) => s + leftOf(e), 0);
};

// What a ledger holds now of one kind. A ledger moving to another
// address holds nothing to spend until it lands there.
export const balanceOf = (ledger, now, kind = CREDIT) => {
  const value = worth(ledger.entries, now, kind);

  return ledger.movingTo ? 0 : value;
};

export const creditBalance = async (stores, email, now = new Date(),
  kind = CREDIT) => balanceOf(await getLedger(stores, email), now, kind);

// The store credit's live grants with something left, soonest to
// expire first, for the account page, and none while the ledger moves.
// -> [{ amount, expiresAt }]
export const creditExpiries = (ledger, now) => ledger.entries
  .filter((e) => !ledger.movingTo && kindOf(e) === CREDIT && live(e, now)
    && leftOf(e) > 0)
  .sort(bySoonest)
  .map((e) => ({ amount: leftOf(e), expiresAt: e.expiresAt }));

// How many times a change reads the ledger again after losing a swap
// to another writer before giving up.
const SWAPS = 5;

// A ledger frozen for its move to another address refuses every
// change but the move's own, so nothing written to it mid-move is lost.
export class LedgerMoving extends Error {}

// Reads the ledger, lets `change` decide from what is stored, and
// writes only if no one wrote in between. `change` -> the next
// ledger, or null to write nothing. -> what is stored after. A ledger
// frozen by a move (`movingTo`) throws LedgerMoving, with nothing
// changed, unless `moving` says this is the move.
const swapLedger = async (stores, email, change, { moving = false } = {}) => {
  const key = creditKey(email);

  for (let i = 0; i < SWAPS; i++) {
    const found = await stores.customers.getTagged(key);
    // A ledger still under its old key (#758) is the one to change; the
    // change is created at the hashed key, which reads take first.
    const old = found ? null
      : await findAddressed(stores.customers, "credit", email);
    const ledger = found ? found.value
      : (old ? old.value : { email: emailOf(email), entries: [] });

    if (ledger.movingTo && !moving) {
      throw new LedgerMoving(`The credit of ${emailOf(email)} is moving ` +
        "to another address. Nothing changed. Try again in a moment.");
    }

    const next = change(ledger);

    if (!next) return ledger;
    if (found ? await stores.customers.swap(key, next, found.etag)
      : await stores.customers.create(key, next)) {
      // The hashed ledger replaces any old one (#758, qa on #787).
      await dropOldForms(stores.customers, "credit", email);

      return next;
    }
  }

  throw new Error(`The credit of ${emailOf(email)} kept changing; try again.`);
};

// A grant, once: the same `from` (the group, the round and the kind,
// host or share) is never granted twice. A grant from the farm itself
// (`from.kind` "farm", `bin/nff credit grant`, #1029) is keyed on its
// moment. Each starts untold (`toldAt: null`). -> the ledger.
export const grantCredit = async (stores, email, {
  amount, from, now = new Date(), timeZone,
}) => {
  if (!(Number.isInteger(amount) && amount > 0)) {
    throw new Error("A grant is a whole number of cents above zero.");
  }
  if (kindOf({ from }) !== CREDIT) {
    throw new Error("Gift card money is granted with grantGiftCard.");
  }

  const id = from.kind === "farm" ? `farm/${now.toISOString()}`
    : `${from.group}/${from.round}/${from.kind}`;

  return swapLedger(stores, email, (ledger) => (
    ledger.entries.some((e) => e.id === id) ? null : {
      ...ledger,
      entries: [...ledger.entries, {
        id, amount, from, grantedAt: now.toISOString(),
        expiresAt: yearEnd(now, timeZone), spent: [],
        // Untold until its email goes (lib/credit-notice.mjs). A grant
        // from before #1029 has no field at all, and is never told.
        toldAt: null,
        // The key its email goes under, the grant's own: a move to a
        // new address keeps it, so a second send is the same message.
        noticeKey: randomUUID(),
      }],
    }
  ));
};

// Marks a grant as told to its account (#1029, lib/credit-notice.mjs):
// its email went, so it is never sent again. A grant told already, or
// gone, changes nothing. -> the ledger.
export const markTold = (stores, email, id, now = new Date()) =>
  swapLedger(stores, email, (ledger) => {
    const untold = (e) => e.id === id && !e.toldAt;

    return ledger.entries.some(untold) ? {
      ...ledger,
      entries: ledger.entries.map((e) => (untold(e)
        ? { ...e, toldAt: now.toISOString() } : e)),
    } : null;
  });

// A gift card's money on the account (#1029), once per card: a card
// the ledger already names, under any id, adds nothing. `amount` is a
// whole number of dollars, in cents. It never expires. -> the ledger.
export const grantGiftCard = async (stores, email, {
  amount, card, now = new Date(),
}) => {
  if (!(Number.isInteger(amount) && amount > 0 && amount % 100 === 0)) {
    throw new Error("A gift card is a whole number of dollars above zero.");
  }
  if (typeof card !== "string" || !card.trim()) {
    throw new Error("A gift card grant names its card.");
  }

  const id = `${GIFT_CARD}/${card}`;
  const from = { kind: GIFT_CARD, card };

  const named = (e) => e.id === id
    || (kindOf(e) === GIFT_CARD && e.from.card === card);

  return swapLedger(stores, email, (ledger) => (
    ledger.entries.some(named) ? null : {
      ...ledger,
      entries: [...ledger.entries, {
        id, amount, from, grantedAt: now.toISOString(),
        expiresAt: null, spent: [],
      }],
    }
  ));
};

// One customer's grants added to another's, for `bin/nff customers
// merge` (#776): each keeps its amount, spends and expiry, and the
// source's ledger goes. A grant whose id the target already holds
// keeps its own under the id with "~merged" (or "~merged-2" and on,
// when that is taken too). Each moved grant is marked `mergedFrom`,
// the hash of the source's address (group-log.mjs's refOf), and only
// a grant so marked with the source's id counts as already moved, so
// a rerun after a failed delete moves nothing twice, while the
// target's own grant, never marked, is never mistaken for one: two
// members' equal shares of one round match on every value (security,
// PR #780).
//
// The move is safe by construction (security and QA on gift cards,
// step 1). First it freezes the source, a compare-and-swap on the
// very ledger it copies, marking it `movingTo` the target: from then
// on every other write to it is refused with nothing changed
// (swapLedger), and it reads as holding nothing to spend. Then the
// target takes the frozen grants, then the source is deleted. A crash
// after the freeze leaves a frozen source that the rerun copies and
// deletes. One after the copy leaves a frozen source whose grants the
// target holds marked, so the rerun only deletes it. A write to the
// target that fails with none of the grants there unfreezes the
// source before the failure is raised. A source frozen for another
// address, or a target frozen itself, is refused: that move is
// finished first.
//
// One masked credit.moved line, `by` who acted, for the move that
// copied anything, written from values in hand before the delete.
// -> how many moved.
export const mergeLedger = async (stores, from, into, {
  by = null, now = new Date(),
} = {}) => {
  const target = emailOf(into);
  const source = await freeze(stores, from, target, now);
  const { entries } = source;
  const ref = refOf(from);
  const seen = { before: null, moved: 0 };
  let after;

  if (!entries.length) return 0;
  try {
    after = await swapLedger(stores, into, (ledger) =>
      copyInto(ledger, entries, ref, seen));
  } catch (error) {
    await thaw(stores, from, into, ref);
    throw error;
  }

  if (seen.moved) {
    const both = (list) => ({
      credit: worth(list, now, CREDIT), giftCard: worth(list, now, GIFT_CARD),
    });

    log.info({
      event: "credit.moved", by, record: maskEmail(from),
      target: maskEmail(target), grants: seen.moved,
      before: { record: both(entries), target: both(seen.before.entries) },
      after: { record: both([]), target: both(after.entries) },
    });
  }
  // Every form of its key, one from before #758 included. Frozen, so
  // nothing has changed it since it was copied.
  await deleteLedger(stores, from);

  return seen.moved;
};

// The move's first step: the source frozen toward `target`, by
// compare-and-swap on the ledger the move then copies, with when it
// froze (`movingSince`, which the jobs read to tell the farm of a move
// left frozen). A source already frozen toward `target` is a rerun
// and stays as it is. Refused, with nothing frozen, when the source
// is frozen toward another address or the target is frozen itself:
// two moves crossing never freeze both. -> the frozen source.
const freeze = async (stores, from, target, now) => {
  if ((await getLedger(stores, target)).movingTo) {
    throw new LedgerMoving(`The credit of ${target} is moving to another ` +
      "address. Finish that move first. Nothing changed.");
  }

  return swapLedger(stores, from, (ledger) => {
    if (ledger.movingTo && ledger.movingTo !== target) {
      throw new LedgerMoving(`The credit of ${emailOf(from)} is moving to ` +
        "another address. Finish that move first. Nothing changed.");
    }

    return ledger.movingTo || !ledger.entries.length ? null
      : { ...ledger, movingTo: target, movingSince: now.toISOString() };
  }, { moving: true });
};

// The target's change: the source's grants it does not hold yet,
// marked `mergedFrom`. Notes on `seen` what the target held before
// and how many it took. -> the next ledger, or null.
const copyInto = (ledger, entries, ref, seen) => {
  const ids = new Set(ledger.entries.map((e) => e.id));
  const done = new Set(ledger.entries.filter((e) => e.mergedFrom === ref)
    .map((e) => e.mergedId));
  const adding = entries.filter((e) => !done.has(e.id));
  const free = (id) => {
    let next = `${id}~merged`;

    for (let n = 2; ids.has(next); n += 1) next = `${id}~merged-${n}`;

    return next;
  };
  const placed = adding.map((e) => {
    const id = ids.has(e.id) ? free(e.id) : e.id;

    ids.add(id);

    return { ...e, id, mergedFrom: ref, mergedId: e.id };
  });

  seen.before = ledger;
  seen.moved = adding.length;

  return !adding.length ? null : {
    ...ledger, entries: [...ledger.entries, ...placed],
  };
};

// After a failed write to the target: when the target holds none of
// the source's grants, the source is unfrozen, by compare-and-swap,
// whole and usable. When it holds some, or cannot be read, the source
// stays frozen for a rerun to finish. Never throws: the write's own
// failure is the one raised.
const thaw = async (stores, from, into, ref) => {
  try {
    const held = (await getLedger(stores, into)).entries
      .some((e) => e.mergedFrom === ref);

    if (held) return;
    await swapLedger(stores, from, (ledger) => {
      if (ledger.movingTo !== emailOf(into)) return null;

      const rest = { ...ledger };

      delete rest.movingTo;
      delete rest.movingSince;

      return rest;
    }, { moving: true });
    log.info({
      event: "credit.thawed", record: maskEmail(from),
      before: { movingTo: maskEmail(into) }, after: { movingTo: null },
    });
  } catch (error) {
    log.warn({
      event: "credit.thaw_failed", record: maskEmail(from),
      error: String(error && error.message),
    });
  }
};

// What an order still holds of one kind on a ledger, across its
// grants: its spends less what refunds put back.
export const heldBy = (ledger, orderId, kind = CREDIT) => ledger.entries
  .filter(ofKind(kind))
  .reduce((s, e) => s + (e.spent || [])
    .filter((x) => x.orderId === orderId)
    .reduce((t, x) => t + x.amount, 0), 0);

// Brings what an order holds of the ledger to exactly `amount`: more
// is spent from the grants that expire soonest, less is put back on
// the grants the order spent (security re-re-review, 6427102482: a
// retry under the same order id may hold some already, or too much).
// A hold already at `amount` leaves the ledger. Throws when the
// balance is short of what more is needed. Only `kind`'s grants are
// spent or given back. -> the ledger.
export const spendCredit = async (stores, email, {
  orderId, amount, now = new Date(), kind = CREDIT,
}) => {
  const mine = ofKind(kind);

  return swapLedger(stores, email, (ledger) => spendFrom(ledger, {
    email, orderId, amount, now, kind, mine,
  }));
};

// The change spendCredit makes, from what is stored. -> the next
// ledger.
const spendFrom = (ledger, { email, orderId, amount, now, kind, mine }) => {
  const held = heldBy(ledger, orderId, kind);

  if (held === amount) return null;

  const at = now.toISOString();
  const entries = ledger.entries.map((e) => ({ ...e, spent: [...e.spent] }));

  if (held > amount) {
    // Too much held: give the difference back, newest spends first.
    let back = held - amount;

    for (const e of [...entries].reverse().filter(mine)) {
      if (back === 0) break;

      const ours = (e.spent || []).filter((x) => x.orderId === orderId)
        .reduce((s, x) => s + x.amount, 0);

      if (ours <= 0) continue;

      const give = Math.min(ours, back);

      e.spent.push({ orderId, amount: -give, at, trimmed: true });
      back -= give;
    }

    return { ...ledger, entries };
  }

  let left = amount - held;

  if (balanceOf(ledger, now, kind) < left) {
    throw new Error(`${emailOf(email)} has less ${
      kind === GIFT_CARD ? "gift card money" : "credit"} than ${left}.`);
  }
  for (const e of entries.sort(bySoonest)) {
    if (left === 0) break;
    if (!mine(e) || !live(e, now) || leftOf(e) === 0) continue;

    const take = Math.min(leftOf(e), left);

    e.spent.push({ orderId, amount: take, at });
    left -= take;
  }

  return { ...ledger, entries };
};

// The ledger's lines a refund put back, by the order and the refund's
// id. The order counts too: an edit's key comes from the browser, and
// one key reused on two orders must not swallow the second restore.
// The kind counts too: one refund may put back some of each.
const linesOf = (ledger, orderId, refundId, kind) => ledger.entries
  .filter(ofKind(kind))
  .flatMap((e) => (e.spent || []).filter((x) =>
    x.orderId === orderId && x.refundId === refundId));

// Puts credit back after a refund: onto the grants the order spent,
// up to `amount`, whatever their expiry (the member lost nothing by
// the refund). Each line it adds names `refundId`, and a refund the
// ledger already names changes nothing (#684): a write the store kept
// but answered with an error, read back after another writer's, would
// otherwise put the same money back twice. Without a `refundId` it
// restores every time, as a ledger from before #684 did; only a give
// back of a whole hold, which a second run finds empty, omits it.
// Only `kind`'s grants take money back. With `whole`, a restore the
// ledger cannot make in full is refused and nothing goes back: a
// refund must never be recorded for credit that did not return.
// -> the ledger, and how much went back (for a refund restored
// before, how much it put back then).
export const restoreCredit = async (stores, email, {
  orderId, amount, refundId, now = new Date(), kind = CREDIT, whole = false,
}) => {
  const mine = ofKind(kind);
  let restored = 0;
  const ledger = await swapLedger(stores, email, (stored) => {
    let left = amount;
    const at = now.toISOString();
    const done = refundId ? linesOf(stored, orderId, refundId, kind) : [];

    restored = -done.reduce((s, x) => s + x.amount, 0);
    if (done.length) return null;
    if (whole && heldBy(stored, orderId, kind) < amount) {
      throw new Error(`The ledger of ${emailOf(email)} holds less than ${
        amount} against ${orderId}. Nothing went back.`);
    }

    const entries = stored.entries.map((e) => {
      const spent = [...(e.spent || [])];
      // What the order still holds of this grant: its spends less
      // what earlier refunds put back.
      const held = spent.filter((x) => x.orderId === orderId)
        .reduce((s, x) => s + x.amount, 0);

      if (left === 0 || held <= 0 || !mine(e)) return e;

      const give = Math.min(held, left);

      left -= give;
      restored += give;
      spent.push({
        orderId, amount: -give, at, refund: true,
        ...(refundId ? { refundId } : {}),
      });

      return { ...e, spent };
    });

    return restored > 0 ? { ...stored, entries } : null;
  });

  return { ledger, restored };
};

// Voids what is left of every live grant of store credit (#495), for
// abuse: `bin/nff groups credit <email> --void`, logged. Gift card
// money is paid for, so it is never voided. Each grant keeps
// what was voided, when and why, so the books still show every dollar.
// -> { ledger, voided, byGroup } in cents, `byGroup` holding only the
// groups whose grants were voided.
export const voidCredit = async (stores, email, {
  now = new Date(), reason = "",
} = {}) => {
  let voided = 0;
  let byGroup = {};
  const ledger = await swapLedger(stores, email, (stored) => {
    const at = now.toISOString();

    voided = 0;
    byGroup = {};

    const entries = stored.entries.map((e) => {
      const left = kindOf(e) === CREDIT && live(e, now) ? leftOf(e) : 0;

      if (left <= 0) return e;
      voided += left;
      // A grant from the farm itself has no group to log it in.
      if (e.from.group) {
        byGroup[e.from.group] = (byGroup[e.from.group] || 0) + left;
      }

      return {
        ...e, voided: [...(e.voided || []), { amount: left, at, reason }],
      };
    });

    return voided > 0 ? { ...stored, entries } : null;
  });

  return { ledger, voided, byGroup };
};

// How long a move may hold its source frozen before the jobs tell the
// farm (lib/jobs.mjs): a move takes a moment, so one frozen an hour
// was cut short, and its rename or merge must be run again.
export const STUCK_MS = 60 * 60_000;

// Every ledger frozen for a move longer than STUCK_MS, or with no
// time on its freeze. -> the ledgers
export const stuckMoves = async (stores, {
  now = new Date(), by = "site",
} = {}) => {
  const listed = await listLatest(stores.customers, "credit", { by });

  return listed.map(({ value }) => value)
    .filter((ledger) => ledger && ledger.movingTo
      && !(now.getTime() - Date.parse(ledger.movingSince) <= STUCK_MS));
};

// How long a spend may stand with no order to show for it: a
// submission the page would have retried has long since been
// abandoned (lib/records.mjs CHECKOUT_TTL is a day too).
export const STRANDED_MS = 24 * 60 * 60_000;

// Credit a submission spent and never settled (a failure the page
// would have retried, then a closed tab; security re-review,
// 6426747224): the spend stays on the ledger for an order id that
// has no record. Once it is a day old it goes back, so the member
// loses nothing. For the jobs; every ledger is read, and an old twin
// cleaned on the way is logged as `by` (#794).
// -> [{ email, orderId, restored }]
// One ledger's stranded holds back, each noted on `out`.
const sweepLedger = async (stores, ledger, now, out) => {
  const since = new Map();

  for (const e of ledger.entries) {
    for (const s of e.spent || []) {
      if (s.amount > 0 && (!since.has(s.orderId)
        || s.at < since.get(s.orderId))) since.set(s.orderId, s.at);
    }
  }

  for (const [orderId, at] of since) {
    const kinds = [CREDIT, GIFT_CARD].filter((kind) =>
      heldBy(ledger, orderId, kind) > 0);

    if (!kinds.length) continue;
    if (now.getTime() - Date.parse(at) < STRANDED_MS) continue;
    if (await getOrder(stores, orderId)) continue;

    // No refund, so no refund id: the whole hold of each kind goes
    // back, and a second run finds nothing held.
    let restored = 0;

    for (const kind of kinds) {
      restored += (await restoreCredit(stores, ledger.email, {
        orderId, amount: heldBy(ledger, orderId, kind), now, kind,
      })).restored;
    }

    if (restored > 0) out.push({ email: ledger.email, orderId, restored });
  }
};

export const sweepStrandedCredit = async (stores, {
  now = new Date(), by = "site",
} = {}) => {
  const out = [];

  // One ledger per address: a hashed one wins over an old twin (#758).
  for (const { value: ledger } of await listLatest(
    stores.customers, "credit", { by }
  )) {
    // A ledger frozen for a move is swept where it lands, also when
    // the move freezes it while the sweep is on it.
    if (!ledger || !Array.isArray(ledger.entries) || ledger.movingTo) continue;
    try {
      await sweepLedger(stores, ledger, now, out);
    } catch (error) {
      if (!(error instanceof LedgerMoving)) throw error;
    }
  }

  return out;
};
