// A buying group's credit (#471): stored value the farm grants a
// member, the host reward or a share of it (lib/rounds.mjs), spent on
// a later order alongside member pricing. It is the site's own, in
// the customers store under `credit/<hashed email>` (#758), never
// Square's: a
// ledger of grants, each with what has been spent of it, so the
// books show every dollar and where it went.
//
// Credit never expires (James, 2026-12-15, as gift card money never
// does; until then it ran to the end of the year it was granted). A
// grant counts until it is spent or voided, whatever `expiresAt` an
// older grant recorded, and a new one records `expiresAt: null`. A
// refund of an order paid with credit puts the credit back on the
// grants it came from, first (James, 6405215783).
//
// Gift card money (#1029, 2026-12-15) is a second balance on the same
// ledger: an entry whose `from.kind` is "giftcard". Every other entry,
// one from before gift cards included, is store credit. Each function
// that reads or changes a balance takes a `kind`, store credit unless
// told, and touches entries of that kind alone.

import { randomUUID } from "node:crypto";

import {
  addressHash, deleteAddressed, dropOldForms, findAddressed, listLatest,
} from "./address-key.mjs";
import { movingInto, renameInto } from "./closed-address.mjs";
import { refOf } from "./group-log.mjs";
import { log } from "./log.mjs";
import { maskEmail } from "./mask.mjs";
import { getOrder } from "./records.mjs";
import caps from "../../../data/gift-cards.json" with { type: "json" };

const emailOf = (value) => String(value || "").trim().toLowerCase();

export const creditKey = (email) => `credit/${addressHash(email)}`;

// Every form of a ledger's key, old ones included (#758).
export const deleteLedger = (stores, email) =>
  deleteAddressed(stores.customers, "credit", email);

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

// Every entry is live at any date: neither kind expires (2026-12-15).
export const live = () => true;

// Oldest grant first.
const byOldest = (a, b) => String(a.grantedAt || "")
  .localeCompare(String(b.grantedAt || ""));

// What entries hold of one kind, in cents: the grants, less what was
// spent and voided of them.
export const worth = (entries, kind) => entries.filter(ofKind(kind))
  .reduce((s, e) => s + leftOf(e), 0);

// What a ledger holds of one kind. A ledger moving to another address
// holds nothing to spend until it lands there, and one closed for its
// account's deletion (`closing`) nothing at all. Its callers still
// pass `now`, though no date changes what a ledger holds.
export const balanceOf = (ledger, now, kind = CREDIT) => {
  const value = worth(ledger.entries, kind);

  // A ledger mid-move, either side, spends nothing, so it shows none
  // (#1044 criterion 30).
  return ledger.movingTo || ledger.movingFrom || ledger.closing ? 0 : value;
};

// What the ledger at `email` can spend of one kind, in cents: what
// balanceOf gives, and none for a ledger a rename's frozen source moves
// into (lib/closed-address.mjs movingInto), so on either side of a move,
// from the freeze until `drop-ledger`, every reader that states a
// balance shows what a spend there can use (#1044 criterion 30).
export const creditBalance = async (stores, email, now, kind = CREDIT) =>
  (await movingInto(stores, email) ? 0
    : balanceOf(await getLedger(stores, email), now, kind));

// What the ledger at `email` truly holds of one kind, in cents, mid-move
// or not: the farm's views, logs and audits read this, never the $0 a
// page shows (#1044 criterion 30).
export const heldBalance = async (stores, email, kind = CREDIT) =>
  worth((await getLedger(stores, email)).entries, kind);

// What a claim's cap check counts at `email` (#1044 criterion 30): its
// own gift card money and, in a rename's window, the old ledger's, so
// no claim lands that the cap would refuse at the account as it will
// stand. A move itself is never refused or trimmed by the cap.
export const capBalance = async (stores, email) => {
  const into = await renameInto(stores, email);
  const old = into
    && await stores.customers.get(`customer/${into.key}`);
  const own = await heldBalance(stores, email, GIFT_CARD);

  return old && old.email ? own + await heldBalance(stores, old.email,
    GIFT_CARD) : own;
};

// The farm's writes to a ledger (`credit grant`, `groups credit
// --void`) are refused, with nothing written, while a move holds it:
// frozen toward another address, marked for one into it, or the target
// of a rename's frozen source (#1044 criterion 30). Throws LedgerMoving.
export const refuseMoving = async (stores, email) => {
  const ledger = await getLedger(stores, email);

  if (ledger.movingTo || ledger.movingFrom
    || await movingInto(stores, email)) {
    throw new LedgerMoving(`The credit of ${emailOf(email)} is moving. ` +
      "Finish that move first. Nothing changed.");
  }
};

// How many times a change reads the ledger again after losing a swap
// to another writer before giving up.
const SWAPS = 5;

// A ledger frozen for its move to another address refuses every
// change but the move's own, so nothing written to it mid-move is lost.
export class LedgerMoving extends Error {}

// A ledger closed for its account's deletion (#1029, `closing`)
// refuses every change but the deletion's own, so nothing lands on it
// once its gift card money is being reissued.
export class LedgerClosing extends LedgerMoving {}

// A grant of gift card money that would take the account past its cap
// (data/gift-cards.json `accountMax`), refused with nothing changed.
export class OverCap extends Error {}

// A deletion refused while an order not yet recorded holds some of the
// ledger (#1029): its payment may still fail, and its give-back must
// find the money where it was.
export class HoldPending extends Error {}

// Where a deleted account's address is marked closed for CLOSED_MS
// after its ledger goes, so a grant still in flight cannot make it a
// new one: `credit-closed/<hashed email>` { at }.
const closedKey = (email) => `credit-closed/${addressHash(email)}`;

export const CLOSED_MS = 60 * 60_000;

// Where an address that held no ledger was moved to, by an email
// change's merge, so a claim it made before the move follows it
// (lib/giftcard-claims.mjs): `credit-moved/<hashed email>` { to, at },
// kept MOVED_MS.
const movedKey = (email) => `credit-moved/${addressHash(email)}`;

export const MOVED_MS = 7 * 24 * 60 * 60_000;

const closingError = (email) => new LedgerClosing(`The credit of ${
  emailOf(email)} is closing with its account. Nothing changed.`);

// Reads the ledger, lets `change` decide from what is stored, and
// writes only if no one wrote in between. `change` -> the next
// ledger, or null to write nothing. -> what is stored after. A ledger
// frozen by a move (`movingTo`) throws LedgerMoving, with nothing
// changed, unless `moving` says this is the move. One closed
// (`closing`) throws LedgerClosing unless `closing` says this is the
// deletion. With `guard`, a ledger the change would make new at an
// address marked closed throws LedgerClosing: its account is gone.
const swapLedger = async (stores, email, change, {
  moving = false, closing = false, guard = false,
} = {}) => {
  const key = creditKey(email);

  for (let i = 0; i < SWAPS; i++) {
    const found = await stores.customers.getTagged(key);
    // A ledger still under its old key (#758) is the one to change; the
    // change is created at the hashed key, which reads take first.
    const old = found ? null
      : await findAddressed(stores.customers, "credit", email);
    const ledger = found ? found.value
      : (old ? old.value : { email: emailOf(email), entries: [] });

    if (ledger.closing && !closing) throw closingError(email);
    // Read after the ledger: the deletion marks the address before it
    // deletes the ledger, so a ledger gone means the mark is there.
    if (guard && !found && !old
      && await stores.customers.get(closedKey(email))) {
      throw closingError(email);
    }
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
// moment. Each starts untold (`toldAt: null`) and never expires
// (`expiresAt: null`). -> the ledger.
export const grantCredit = async (stores, email, {
  amount, from, now = new Date(),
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
        expiresAt: null, spent: [],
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
// whole number of dollars, in cents, or for a card reissued from a
// deleted account's balance (`reissued`) whatever it held, cents and
// all: the whole-dollar rule binds what is sold. It never expires. No
// more than one card's cap (data/gift-cards.json), and never past the
// account's: that check is made on the very ledger the grant writes,
// so two grants at once cannot pass it together (OverCap). An address
// whose account was just deleted takes none (LedgerClosing). -> the
// ledger.
export const grantGiftCard = async (stores, email, {
  amount, card, now = new Date(), reissued = false,
}) => {
  if (!(Number.isInteger(amount) && amount > 0
    && (reissued || amount % 100 === 0))) {
    throw new Error("A gift card is a whole number of dollars above zero.");
  }
  if (amount > caps.max * 100) {
    throw new Error(`One gift card holds at most $${caps.max}.`);
  }
  if (typeof card !== "string" || !card.trim()) {
    throw new Error("A gift card grant names its card.");
  }

  const id = `${GIFT_CARD}/${card}`;
  const from = { kind: GIFT_CARD, card };

  const named = (e) => e.id === id
    || (kindOf(e) === GIFT_CARD && e.from.card === card);

  return swapLedger(stores, email, (ledger) => {
    if (ledger.entries.some(named)) return null;
    if (worth(ledger.entries, GIFT_CARD) + amount
      > caps.accountMax * 100) {
      throw new OverCap(`Gift card ${card} would take the account past $${
        caps.accountMax}. Nothing changed.`);
    }

    return {
      ...ledger,
      entries: [...ledger.entries, {
        id, amount, from, grantedAt: now.toISOString(),
        expiresAt: null, spent: [],
      }],
    };
  }, { guard: true });
};

// Takes a ledger out of use for its account's deletion (#1029), by
// compare-and-swap: from then on every change but the deletion's is
// refused and it reads as holding nothing, so its gift card money can
// go on new cards with nothing landing in between. An address with no
// ledger gets an empty one, closed, which the deletion deletes. One
// closed already is a rerun. A ledger moving throws LedgerMoving.
// -> the closed ledger.
export const closeLedger = (stores, email, { now = new Date() } = {}) =>
  swapLedger(stores, email, (ledger) => (ledger.closing ? null
    : { ...ledger, closing: now.toISOString() }), { closing: true });

// A closed ledger's gift card money on its new cards (#1029,
// lib/giftcard-reissue.mjs): `reissued`, their numbers, so the report
// counts that money on the cards alone. -> the ledger.
export const markReissued = (stores, email, numbers) =>
  swapLedger(stores, email, (ledger) => (ledger.reissued ? null
    : { ...ledger, reissued: numbers }), { closing: true });

// A closed ledger's seed for its new cards' codes (`codeSeed`), made
// once, so every retry of the deletion sends the same codes. It goes
// with the ledger, or when the deletion is dropped. -> the ledger.
export const seedLedger = (stores, email, seed) =>
  swapLedger(stores, email, (ledger) => (ledger.codeSeed ? null
    : { ...ledger, codeSeed: seed }), { closing: true });

// A closed ledger back in use, for a deletion that failed before any
// new card was tried. One whose money went on new cards stays closed
// (dropClosing is the way back for that one). -> the ledger.
export const reopenLedger = (stores, email) =>
  swapLedger(stores, email, (ledger) => {
    if (!ledger.closing || ledger.reissued) return null;

    const rest = { ...ledger };

    delete rest.closing;

    return rest;
  }, { closing: true });

// A deletion dropped (lib/giftcard-reissue.mjs dropDeletion): the
// ledger in use again with its store credit, and its gift card money
// voided onto the new cards it went on (`reissued`), so it never returns
// to the ledger. -> the ledger, or null when it was not closed.
export const dropClosing = async (stores, email, { now = new Date() } = {}) => {
  let dropped = false;
  const ledger = await swapLedger(stores, email, (stored) => {
    if (!stored.closing) return null;

    const numbers = stored.reissued || [];
    const onCards = (e) => numbers.length && kindOf(e) === GIFT_CARD
      && leftOf(e) > 0;
    const rest = {
      ...stored,
      entries: stored.entries.map((e) => (onCards(e) ? {
        ...e, voided: [...(e.voided || []), {
          amount: leftOf(e), at: now.toISOString(), reason: "reissued",
          cards: numbers,
        }],
      } : e)),
    };

    delete rest.closing;
    delete rest.reissued;
    delete rest.codeSeed;
    dropped = true;

    return rest;
  }, { closing: true });

  return dropped ? ledger : null;
};

// The address marked closed, as the deletion does before it deletes
// the ledger.
export const markClosed = (stores, email, now = new Date()) =>
  stores.customers.set(closedKey(email), { at: now.toISOString() });

// Every closed mark older than CLOSED_MS deleted, for the jobs, so an
// address can open a new account, and every move mark older than
// MOVED_MS. -> how many went.
export const dropClosedMarks = async (stores, { now = new Date() } = {}) => {
  let dropped = 0;

  for (const [prefix, life] of [["credit-closed/", CLOSED_MS],
    ["credit-moved/", MOVED_MS]]) {
    for (const { key } of await stores.customers.list(prefix)) {
      const mark = await stores.customers.get(key);

      if (!mark || now.getTime() - Date.parse(mark.at) >= life) {
        await stores.customers.delete(key);
        dropped += 1;
      }
    }
  }

  return dropped;
};

// One customer's grants added to another's, for `bin/nff customers
// merge` (#776): each keeps its amount, spends and dates, and the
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
// target that fails leaves the source frozen for the rerun, which
// resumes it (2026-12-16, phase 3 of #1044: this thawed the source
// when the target held none of it). A source frozen for another
// address, or a target frozen itself, is refused: that move is
// finished first. The jobs that move a ledger (lib/account-move.mjs)
// take these three as steps: freezeLedger, copyLedger and
// dropMovedLedger.
//
// One masked credit.moved line, `by` who acted, for the move that
// copied anything, written from values in hand before the delete.
// -> how many moved.
export const mergeLedger = async (stores, from, into, {
  by = null, now = new Date(),
} = {}) => {
  const target = emailOf(into);
  const source = await freeze(stores, from, target, { now });

  if (!source.entries.length) {
    // Nothing to move, but a claim the old address made still follows.
    await stores.customers.set(movedKey(from), {
      to: target, at: now.toISOString(),
    });

    return 0;
  }

  const moved = await copyFrozen(stores, source, target, { by, now });

  // Every form of its key, one from before #758 included. Frozen, so
  // nothing has changed it since it was copied.
  await deleteLedger(stores, from);

  return moved;
};

// Why a move may not start: the target closed for its account's
// deletion or frozen by a move of its own, or the source frozen toward
// another address. -> the error to throw, or null.
const blocked = (source, into, target, from = null) => {
  if (into.closing) return closingError(target);
  // The target receiving another move (`movingFrom` another source's
  // hash) is blocked as a frozen one is (#1044, the merge's criterion
  // 27).
  if (into.movingTo || (into.movingFrom && from
    && into.movingFrom !== addressHash(emailOf(from)))) {
    return new LedgerMoving(`The credit of ${target} is moving to another ` +
      "address. Finish that move first. Nothing changed.");
  }
  if (source && ((source.movingTo && source.movingTo !== target)
    || source.movingFrom)) {
    return new LedgerMoving(`The credit of ${emailOf(source.email)} is ` +
      "moving to another address. Finish that move first. Nothing " +
      "changed.");
  }

  return null;
};

// The freeze's own checks read ahead, writing nothing, so a job refuses
// before it moves anything (docs/resumable-jobs.md, "Email change and
// the farm's rename", `start`). Throws what the freeze would.
export const checkFreeze = async (stores, from, into) => {
  const target = emailOf(into);
  const source = await getLedger(stores, from);

  if (source.closing) throw closingError(from);

  const error = blocked(source, await getLedger(stores, target), target,
    from);

  if (error) throw error;
};

// The move's first step: the source frozen toward `target`, by
// compare-and-swap on the ledger the move then copies, with when it
// froze (`movingSince`, which the jobs read to tell the farm of a move
// left frozen) and, from a job, which job moves it (`movingBy`). A
// source already frozen toward `target` is a rerun and stays as it is.
// Refused, with nothing frozen, when the source is frozen toward
// another address or the target is frozen itself: two moves crossing
// never freeze both. A source or a target closed for its account's
// deletion is refused too (LedgerClosing, thrown by swapLedger for the
// source). -> the frozen source.
const freeze = async (stores, from, target, { now, movingBy = null }) => {
  const into = await getLedger(stores, target);
  const before = blocked(null, into, target, from);

  if (before) throw before;

  return swapLedger(stores, from, (ledger) => {
    const error = blocked(ledger, into, target, from);

    if (error) throw error;

    return ledger.movingTo || !ledger.entries.length ? null : {
      ...ledger, movingTo: target, movingSince: now.toISOString(),
      ...(movingBy ? { movingBy } : {}),
    };
  }, { moving: true });
};

// The target's `movingFrom` mark for a move from `from`, refused as
// the freeze is.
const markTarget = (stores, from, target) => {
  const hash = addressHash(emailOf(from));

  return swapLedger(stores, target, (ledger) => {
    const error = blocked(null, ledger, target, from);

    if (error) throw error;

    return ledger.movingFrom === hash ? null
      : { ...ledger, movingFrom: hash };
  });
};

// The source's freeze toward `target` taken back when the target's
// mark was refused, so a refused freeze leaves both ledgers as they
// were.
const thaw = (stores, from, target) => swapLedger(stores, from,
  (ledger) => {
    if (ledger.movingTo !== target) return null;

    const rest = { ...ledger };

    delete rest.movingTo;
    delete rest.movingSince;
    delete rest.movingBy;

    return rest;
  }, { moving: true });

// A job's freeze (lib/account-move.mjs): as mergeLedger's, `movingBy`
// the job's name, and for a source with nothing to move today's
// `credit-moved/` mark, written once. -> whether there is a ledger to
// copy.
export const freezeLedger = async (stores, from, into, {
  movingBy, now = new Date(),
}) => {
  const target = emailOf(into);

  const source = await freeze(stores, from, target, { now, movingBy });

  // The target is marked `movingFrom` the source's hash, never its
  // address, so a spend or a claim there is answered as moving until
  // `drop-ledger` clears it (#1044 criterion 30). The mark is a
  // compare-and-swap refused as the freeze is, so of two moves into one
  // target only one marks it: the other's source is thawed and it is
  // refused with nothing copied (the merge's criterion 27). Between the
  // freeze and this mark, the target's tagged record leads to the
  // frozen source (lib/closed-address.mjs movingInto).
  if (source.entries.length) {
    try {
      await markTarget(stores, from, target);
    } catch (error) {
      // Refused, never a write that failed: that one is the rerun's.
      if (error instanceof LedgerMoving || error instanceof LedgerClosing) {
        await thaw(stores, from, target);
      }
      throw error;
    }

    return true;
  }

  const mark = await stores.customers.get(movedKey(from));

  if (!mark || mark.to !== target) {
    await stores.customers.set(movedKey(from), {
      to: target, at: now.toISOString(),
    });
  }

  return false;
};

// The frozen source's grants onto the target, logged once when any
// moved. -> how many moved.
const copyFrozen = async (stores, source, target, { by, now }) => {
  const ref = refOf(source.email);
  const seen = { before: null, moved: 0 };
  const after = await swapLedger(stores, target, (ledger) =>
    copyInto(ledger, source.entries, { ref, at: now.toISOString() }, seen));

  if (seen.moved) {
    const both = (list) => ({
      credit: worth(list, CREDIT), giftCard: worth(list, GIFT_CARD),
    });

    log.info({
      event: "credit.moved", by, record: maskEmail(source.email),
      target: maskEmail(target), grants: seen.moved,
      before: { record: both(source.entries),
        target: both(seen.before.entries) },
      after: { record: both([]), target: both(after.entries) },
    });
  }

  return seen.moved;
};

// A job's copy: the source, frozen toward `into`, copied onto it. A
// failure leaves the source frozen, and the job's rerun copies again,
// moving nothing twice. -> how many moved (0 for a source not frozen
// toward `into`, which has nothing to move).
export const copyLedger = async (stores, from, into, {
  by = null, now = new Date(),
} = {}) => {
  const target = emailOf(into);
  const source = await getLedger(stores, from);

  if (source.movingTo !== target || !source.entries.length) return 0;

  return copyFrozen(stores, source, target, { by, now });
};

// A job's last ledger step: the source deleted, every form of its key,
// once its grants are on `into`. Only a source frozen toward `into`
// goes: one that is not was never frozen, holding nothing.
export const dropMovedLedger = async (stores, from, into) => {
  // The target's mark goes first, so a mark never outlives its source:
  // until the source goes, the frozen source and the target's tagged
  // record still answer a spend as moving (lib/closed-address.mjs
  // movingInto).
  await swapLedger(stores, into, (ledger) => {
    if (!ledger.movingFrom) return null;

    const rest = { ...ledger };

    delete rest.movingFrom;

    return rest;
  });

  const source = await getLedger(stores, from);

  if (source.movingTo === emailOf(into)) await deleteLedger(stores, from);
};

// The target's change: the source's grants it does not hold yet,
// marked `mergedFrom`, and `mergedAt` when (#1029: a claim made before
// the move follows it, lib/giftcard-claims.mjs). Notes on `seen` what
// the target held before and how many it took. -> the next ledger, or
// null.
const copyInto = (ledger, entries, { ref, at }, seen) => {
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

    return { ...e, id, mergedFrom: ref, mergedId: e.id, mergedAt: at };
  });

  seen.before = ledger;
  seen.moved = adding.length;

  return !adding.length ? null : {
    ...ledger, entries: [...ledger.entries, ...placed],
  };
};

// The most moves followLedger follows, so a cycle cannot hold it.
const HOPS = 5;

// Where the ledger that `email` held at `since` is now (#1029): the
// address a move is taking it to, or the one a finished move took it
// to (a grant there marked `mergedFrom` the address at or after
// `since`), else `email`. An address with its own ledger, open or
// closed, keeps it. -> the address
export const followLedger = async (stores, email, since) => {
  let address = emailOf(email);

  for (let hop = 0; hop < HOPS; hop += 1) {
    const ledger = await getLedger(stores, address);

    if (ledger.movingTo) {
      address = ledger.movingTo;
      continue;
    }
    if (ledger.entries.length || ledger.closing) return address;

    const moved = await stores.customers.get(movedKey(address));

    if (moved && moved.at >= since) {
      address = emailOf(moved.to);
      continue;
    }

    const ref = refOf(address);
    const went = (await listLatest(stores.customers, "credit"))
      .find(({ value }) => value && (value.entries || []).some((e) =>
        e.mergedFrom === ref && e.mergedAt && e.mergedAt >= since));

    if (!went) return address;
    address = emailOf(went.value.email);
  }

  return address;
};

// What an order still holds of one kind on a ledger, across its
// grants: its spends less what refunds put back.
export const heldBy = (ledger, orderId, kind = CREDIT) => ledger.entries
  .filter(ofKind(kind))
  .reduce((s, e) => s + (e.spent || [])
    .filter((x) => x.orderId === orderId)
    .reduce((t, x) => t + x.amount, 0), 0);

// The order's lines on the grants of one kind.
const linesFor = (ledger, orderId, mine) => ledger.entries.filter(mine)
  .flatMap((e) => (e.spent || []).filter((x) => x.orderId === orderId));

// Whether every line the order has of one kind carries `tag`, the
// `createdAt` of the checkout's record that holds it (docs/
// resumable-jobs.md, "A job"): a hold made before the base has none.
export const taggedAs = (ledger, orderId, kind, tag) => {
  const lines = linesFor(ledger, orderId, ofKind(kind));

  return lines.length > 0 && lines.every((x) => x.tag === tag);
};

// A line without its tag.
const untagged = (line) => Object.fromEntries(Object.entries(line)
  .filter(([name]) => name !== "tag"));

// The entry with the order's lines untagged.
const untagEntry = (entry, orderId) => ({ ...entry,
  spent: (entry.spent || []).map((x) => (x.orderId === orderId
    ? untagged(x) : x)) });

// The order's lines with their tags dropped once it is recorded: a
// recorded order's holds never go back, so the tag has done its work
// and the ledger keeps the shape it had before the base. Writes
// nothing when no line carries one. -> the ledger.
export const untagCredit = (stores, email, orderId) => swapLedger(stores,
  email, (ledger) => (linesFor(ledger, orderId, () => true)
    .some((x) => "tag" in x)
    ? { ...ledger, entries: ledger.entries
      .map((e) => untagEntry(e, orderId)) }
    : null));

// Every line of the order, of the grants `mine` picks, under `tag`.
const retag = (entries, orderId, mine, tag) => entries.map((e) => (mine(e)
  ? { ...e, spent: e.spent.map((x) => (x.orderId === orderId
    ? { ...x, tag } : x)) } : e));

// Brings what an order holds of the ledger to exactly `amount`: more
// is spent from the oldest grants (`grantedAt`) first, less is put
// back on the grants the order spent (security re-re-review, 6427102482: a
// retry under the same order id may hold some already, or too much).
// A hold already at `amount` leaves the ledger. Throws when the
// balance is short of what more is needed. Only `kind`'s grants are
// spent or given back. With `tag`, every line of the order's hold,
// old and new, carries it, so a hold made before is levelled and
// tagged. -> the ledger.
export const spendCredit = async (stores, email, {
  orderId, amount, now = new Date(), kind = CREDIT, tag,
}) => {
  const mine = ofKind(kind);

  return swapLedger(stores, email, (ledger) => spendFrom(ledger, {
    email, orderId, amount, now, kind, mine, tag,
  }));
};

// The change spendCredit makes, from what is stored. -> the next
// ledger.
const spendFrom = (ledger, {
  email, orderId, amount, now, kind, mine, tag,
}) => {
  const held = heldBy(ledger, orderId, kind);
  const tagged = !tag || !linesFor(ledger, orderId, mine).length
    || taggedAs(ledger, orderId, kind, tag);

  if (held === amount && tagged) return null;

  const at = now.toISOString();
  const marks = tag ? { tag } : {};
  const copied = ledger.entries.map((e) => ({ ...e, spent: [...e.spent] }));
  const entries = tag ? retag(copied, orderId, mine, tag) : copied;

  if (held === amount) return { ...ledger, entries };

  if (held > amount) {
    // Too much held: give the difference back, newest grants first.
    let back = held - amount;

    for (const e of [...entries].sort(byOldest).reverse().filter(mine)) {
      if (back === 0) break;

      const ours = (e.spent || []).filter((x) => x.orderId === orderId)
        .reduce((s, x) => s + x.amount, 0);

      if (ours <= 0) continue;

      const give = Math.min(ours, back);

      e.spent.push({ orderId, amount: -give, at, trimmed: true, ...marks });
      back -= give;
    }

    return { ...ledger, entries };
  }

  let left = amount - held;

  if (balanceOf(ledger, now, kind) < left) {
    throw new Error(`${emailOf(email)} has less ${
      kind === GIFT_CARD ? "gift card money" : "credit"} than ${left}.`);
  }
  for (const e of [...entries].sort(byOldest)) {
    if (left === 0) break;
    if (!mine(e) || leftOf(e) === 0) continue;

    const take = Math.min(leftOf(e), left);

    e.spent.push({ orderId, amount: take, at, ...marks });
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
// up to `amount`, whatever their age (the member lost nothing by the
// refund). Each line it adds names `refundId`, and a refund the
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
// With `closing` it lands on a ledger closed for its account's
// deletion too: a give-back for an order never recorded, which the
// deletion waits for (unsettledHolds). With `tag`, only a hold whose
// every line carries it goes back (taggedAs), and its lines keep it.
export const restoreCredit = async (stores, email, {
  orderId, amount, refundId, now = new Date(), kind = CREDIT, whole = false,
  closing = false, tag,
}) => {
  const mine = ofKind(kind);
  let restored = 0;
  const ledger = await swapLedger(stores, email, (stored) => {
    let left = amount;
    const at = now.toISOString();
    const done = refundId ? linesOf(stored, orderId, refundId, kind) : [];

    restored = -done.reduce((s, x) => s + x.amount, 0);
    if (done.length) return null;
    if (tag && !taggedAs(stored, orderId, kind, tag)) return null;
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
        ...(refundId ? { refundId } : {}), ...(tag ? { tag } : {}),
      });

      return { ...e, spent };
    });

    return restored > 0 ? { ...stored, entries } : null;
  }, { closing });

  return { ledger, restored };
};

// Voids what is left of every grant of store credit (#495), for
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
      const left = kindOf(e) === CREDIT ? leftOf(e) : 0;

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
// time on its freeze, that no job froze: a job's freeze (`movingBy`)
// is finished by its job, and told by the base if it stops for good
// (2026-12-16, phase 3 of #1044). -> the ledgers
export const stuckMoves = async (stores, {
  now = new Date(), by = "site",
} = {}) => {
  const listed = await listLatest(stores.customers, "credit", { by });

  return listed.map(({ value }) => value)
    .filter((ledger) => ledger && ledger.movingTo && !ledger.movingBy
      && !(now.getTime() - Date.parse(ledger.movingSince) <= STUCK_MS));
};

// How long a spend may stand with no order to show for it: a
// submission the page would have retried has long since been
// abandoned (lib/records.mjs CHECKOUT_TTL is a day too).
export const STRANDED_MS = 24 * 60 * 60_000;

// The orders, not yet recorded, that hold some of `ledger`: a
// submission's spend whose payment has not settled. An order a refund
// named (a line with `refundId`) was recorded, so it is settled even
// with its record gone. -> their ids
export const unsettledHolds = async (stores, ledger) => {
  const lines = ledger.entries.flatMap((e) => e.spent || []);
  const refunded = new Set(lines.filter((s) => s.refundId)
    .map((s) => s.orderId));
  const ids = new Set(lines.map((s) => s.orderId)
    .filter((id) => id && !refunded.has(id)));
  const held = [...ids].filter((id) => [CREDIT, GIFT_CARD]
    .some((kind) => heldBy(ledger, id, kind) > 0));
  const recorded = await Promise.all(held.map((id) => getOrder(stores, id)));

  return held.filter((id, i) => !recorded[i]);
};

// Credit a submission spent and never settled (a failure the page
// would have retried, then a closed tab; security re-review,
// 6426747224): the spend stays on the ledger for an order id that
// has no record. Once it is a day old it goes back, so the member
// loses nothing. For the jobs; every ledger is read, and an old twin
// cleaned on the way is logged as `by` (#794).
// -> [{ email, orderId, restored }]
// One ledger's stranded holds back, each noted on `out`.
const sweepLedger = async (stores, ledger, now, out, { keep, release }) => {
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

    if (!kinds.length || keep.has(orderId)) continue;
    if (!release.has(orderId)
      && now.getTime() - Date.parse(at) < STRANDED_MS) continue;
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

// `keep` names orders whose holds stay however old: a payment for each
// is known and not yet recorded (lib/checkout-job.mjs heldForPayment).
// `release` names orders whose holds go back now, however new: the
// farm dropped the checkout that held them (lib/checkout-job.mjs
// freedByDrop).
export const sweepStrandedCredit = async (stores, {
  now = new Date(), by = "site", keep = new Set(), release = new Set(),
} = {}) => {
  const out = [];

  // One ledger per address: a hashed one wins over an old twin (#758).
  for (const { value: ledger } of await listLatest(
    stores.customers, "credit", { by }
  )) {
    // A ledger frozen for a move is swept where it lands, also when
    // the move freezes it while the sweep is on it.
    if (!ledger || !Array.isArray(ledger.entries) || ledger.movingTo
      || ledger.closing) continue;
    try {
      await sweepLedger(stores, ledger, now, out, { keep, release });
    } catch (error) {
      if (!(error instanceof LedgerMoving)) throw error;
    }
  }

  return out;
};
