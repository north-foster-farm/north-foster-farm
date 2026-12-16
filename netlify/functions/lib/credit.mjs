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
  addressHash, deleteAddressed, dropOldForms, findAddressed, isTombstone,
  listLatest, liveAt, tombstoneOf,
} from "./address-key.mjs";
import { movingInto, renameInto } from "./closed-address.mjs";
import { refOf } from "./group-log.mjs";
import { ClaimLost } from "./job-words.mjs";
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
export const creditBalance = async (stores, email, now, kind = CREDIT) => {
  const ledger = await healedLedger(stores, email);

  return await movingInto(stores, email) ? 0 : balanceOf(ledger, now, kind);
};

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
    && await liveAt(stores.customers, `customer/${into.key}`);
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
    throw new LedgerMoving(`The credit of ${emailOf(email)} is moving ` +
      "to another address. Nothing changed. Try again in a moment.");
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

// Whether a closed mark stands at `at` (a time, or `true` for any).
const markedAt = (mark, at) => Boolean(mark) && (!(at instanceof Date)
  || at.getTime() - Date.parse(mark.at) < CLOSED_MS);

const closingError = (email) => new LedgerClosing(`The credit of ${
  emailOf(email)} is closing with its account. Nothing changed.`);

// The ledger stored under the hash `key`, or null for none or a
// tombstone (base property 38).
const ledgerUnder = async (stores, key) => {
  const value = await stores.customers.get(`credit/${key}`);

  return isTombstone(value) ? null : value;
};

// Whether a merge is moving a ledger onto this one: its `movingFrom`
// names a source ledger frozen by a merge.
const mergingInto = async (stores, ledger) => Boolean(ledger.movingFrom)
  && (await ledgerUnder(stores, ledger.movingFrom))?.movingBy === "merge";

// Reads the ledger, lets `change` decide from what is stored, and
// writes only if no one wrote in between. `change` -> the next
// ledger, or null to write nothing. -> what is stored after. A ledger
// frozen by a move (`movingTo`) throws LedgerMoving, with nothing
// changed, unless `moving` says this is the move. One closed
// (`closing`) throws LedgerClosing unless `closing` says this is the
// deletion. With `guard`, a ledger the change would make new at an
// address marked closed throws LedgerClosing: its account is gone;
// given as a time, a mark older than CLOSED_MS at it is gone.
// With `heal`, a ledger read with a move's mark is healed first (the
// merge's criterion 36), off the read the swap makes anyway, so an
// unmarked ledger costs no read more. A tombstone a job left (base
// property 38) is no ledger: the change is swapped over it on its etag.
const swapLedger = async (stores, email, change, {
  moving = false, closing = false, guard = false, heal = false,
} = {}) => {
  const key = creditKey(email);
  let healed = !heal;

  for (let i = 0; i < SWAPS; i++) {
    const found = await stores.customers.getTagged(key);
    const stood = found && !isTombstone(found.value) ? found : null;
    // A ledger still under its old key (#758) is the one to change; the
    // change is created at the hashed key, which reads take first. A
    // tombstone there ends the address's ledger, old keys and all.
    const old = found ? null
      : await findAddressed(stores.customers, "credit", email);
    const ledger = stood ? stood.value
      : (old ? old.value : { email: emailOf(email), entries: [] });

    if (!healed && marked(ledger)) {
      healed = true;
      await healMarks(stores, email);
      continue;
    }
    if (ledger.closing && !closing) throw closingError(email);
    // Read after the ledger: the deletion marks the address before it
    // ends the ledger, so a ledger gone means the mark is there. A
    // mark past its hour is gone, swept or not (#1044 criterion 30).
    if (guard && !stood && !old && markedAt(
      await stores.customers.get(closedKey(email)), guard)) {
      throw closingError(email);
    }
    // A ledger a merge is landing on (`movingFrom`, the source's hash)
    // refuses the same, until `drop-ledger` clears it (#1044, the
    // merge's criterion 24). A rename's new address takes a grant
    // (the rename's criterion 26).
    if ((ledger.movingTo || await mergingInto(stores, ledger)) && !moving) {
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

  // A farm grant made for an address that had moved (`via`, its hash,
  // bin/credit-grant.mjs) is its own grant beside one made for the
  // address it moved to at the same moment.
  const id = from.kind === "farm"
    ? `farm/${now.toISOString()}${from.via ? `/${from.via}` : ""}`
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
  }, { guard: now });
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

// The deletion job's mark (#1044 criterion 30): made by `create`,
// holding the ledger's `closing`, so a repeat writes nothing and a mark
// that stands is never moved on. -> whether this call made it
export const createClosedMark = (stores, email, { now, closing }) =>
  stores.customers.create(closedKey(email), { at: now.toISOString(),
    closing });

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
const freeze = async (stores, from, target, {
  now, movingBy = null, movingRun = null,
}) => {
  const into = await getLedger(stores, target);
  const before = blocked(null, into, target, from);

  if (before) throw before;

  const earlier = (ledger) => ledger.movingTo === target && movingRun
    && ledger.movingRun && ledger.movingRun !== movingRun;
  const seen = await getLedger(stores, from);
  // An earlier freeze is adopted only when its job is over and the
  // target holds no copy of the source's entries (base property 38): a
  // copy made is the farm's to finish by `jobs heal`, so the money is
  // never at both addresses.
  const adoptable = earlier(seen) && await overAt(stores, seen.movingBy,
    addressHash(emailOf(from)), seen.movingRun)
    && !await copiedOnto(stores, seen) ? seen.movingRun : null;

  return swapLedger(stores, from, (ledger) => {
    const error = blocked(ledger, into, target, from);

    if (error) throw error;

    // A source frozen toward the target by an earlier record of a
    // job, now over (one live move per address, the merge's criterion
    // 27), is this record's from here on.
    if (earlier(ledger)) {
      if (ledger.movingRun !== adoptable) {
        throw new LedgerMoving(`The credit of ${emailOf(from)} is ` +
          "moving to another address. Finish that move first. Nothing " +
          "changed.");
      }

      return { ...ledger, movingBy, movingRun };
    }

    return ledger.movingTo || !ledger.entries.length ? null : {
      ...ledger, movingTo: target, movingSince: now.toISOString(),
      ...(movingBy ? { movingBy } : {}),
      ...(movingRun ? { movingRun } : {}),
    };
  }, { moving: true });
};

// Whether the source is still frozen toward `target` by this move: its
// `movingRun`, when the move has one, the move's own (the merge's
// criterion 35).
const frozenBy = (source, target, movingRun) => source.movingTo === target
  && (!movingRun || !source.movingRun || source.movingRun === movingRun);

// The marks a move leaves on a ledger, taken off.
const unmarked = (ledger, names) => {
  const rest = { ...ledger };

  for (const name of names) delete rest[name];

  return rest;
};
const TARGET_MARKS = ["movingFrom", "movingBy", "movingRun", "movingSince"];
const SOURCE_MARKS = ["movingTo", "movingSince", "movingBy", "movingRun"];

// Whether the target holds this move's mark from `hash`.
const markedBy = (ledger, hash, movingRun) => ledger.movingFrom === hash
  && (!movingRun || !ledger.movingRun || ledger.movingRun === movingRun);

// The target's `movingFrom` mark for a move from `from`, refused as
// the freeze is, beside the move's `movingBy` and `movingRun`. Made
// only while the source is still frozen toward the target by this
// move, read before the swap and again after it: the two ledgers
// cannot be swapped as one, so a mark made as another run thawed or
// dropped the source is taken back by a guarded swap, and the run
// stops (ClaimLost). A crash between the swap and the take-back leaves
// a mark whose job is over, which its readers heal (healMarks).
const markTarget = async (stores, from, target, {
  movingBy = null, movingRun = null,
} = {}) => {
  const hash = addressHash(emailOf(from));
  const ours = async () => frozenBy(await getLedger(stores, from), target,
    movingRun);

  if (!await ours()) throw new ClaimLost();
  await swapLedger(stores, target, (ledger) => {
    const error = blocked(null, ledger, target, from);

    if (error) throw error;

    return markedBy(ledger, hash, movingRun) ? null
      : { ...ledger, movingFrom: hash, ...(movingBy ? { movingBy } : {}),
        ...(movingRun ? { movingRun } : {}) };
  }, { moving: true });
  if (await ours()) return;
  await swapLedger(stores, target, (ledger) => (markedBy(ledger, hash,
    movingRun) ? unmarked(ledger, TARGET_MARKS) : null), { moving: true });
  throw new ClaimLost();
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
    delete rest.movingRun;

    return rest;
  }, { moving: true });

// A job's freeze (lib/account-move.mjs): `movingBy`
// the job's name, and for a source with nothing to move today's
// `credit-moved/` mark, written once. -> whether there is a ledger to
// copy.
export const freezeLedger = async (stores, from, into, {
  movingBy, movingRun = null, now = new Date(),
}) => {
  const target = emailOf(into);

  const source = await freeze(stores, from, target,
    { now, movingBy, movingRun });

  // The target is marked `movingFrom` the source's hash, never its
  // address, so a spend, a claim or a grant there is answered as moving
  // until `drop-ledger` clears it (#1044: the rename's criterion 30,
  // the merge's 24). The mark is a compare-and-swap refused as the
  // freeze is, so of two moves into one target only one marks it: the
  // other's source is thawed and it is refused with nothing copied
  // (the merge's criterion 27). Between the freeze and this mark, the
  // target's tagged record leads to the frozen source
  // (lib/closed-address.mjs movingInto), and a cut there leaves the
  // frozen source for the job's rerun, which marks the target then.
  if (source.entries.length) {
    try {
      await markTarget(stores, from, target, { movingBy, movingRun });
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
const copyFrozen = async (stores, source, target, {
  by, now, movingRun, check = () => null,
}) => {
  const ref = refOf(source.email);
  const hash = addressHash(emailOf(source.email));
  const seen = { before: null, moved: 0 };
  const after = await swapLedger(stores, target, (ledger) => {
    // A target without this move's mark is no longer this move's to
    // write: the run stops (the merge's criterion 35).
    if (movingRun && !markedBy(ledger, hash, movingRun)) {
      throw new ClaimLost();
    }

    const error = check(ledger);

    if (error) throw error;

    return copyInto(ledger, source,
      { ref, at: now.toISOString() }, seen);
  }, { moving: true });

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
  by = null, now = new Date(), movingRun = null,
} = {}) => {
  const target = emailOf(into);
  const source = await getLedger(stores, from);

  if (!frozenBy(source, target, movingRun) || !source.entries.length) {
    return 0;
  }

  return copyFrozen(stores, source, target, { by, now, movingRun });
};

// A job's end of the ledger at `from` (base property 38): never a
// delete. `found` the ledger as read with its etag, before the job's
// fence: swapped to a tombstone of the job `by` on that etag, so a
// ledger another writer changed since is left alone, then its old
// forms deleted. One under an old key only gets a tombstone at the
// hashed key by `create`. -> whether it ended
const endLedger = async (stores, from, found, { by, now = new Date() }) => {
  const key = creditKey(from);
  const ended = found ? await stores.customers.swap(key, tombstoneOf(by,
    now), found.etag) : await stores.customers.create(key,
    tombstoneOf(by, now));

  if (ended) await dropOldForms(stores.customers, "credit", from, { by });

  return ended;
};

// A deletion's end of the closed ledger at `email` (Account deletion,
// criterion 30, "Ends, never deletes"): only the ledger closed with
// `closing`, read before the job's fence and swapped on that read's
// etag to a tombstone of the job `by`. -> true once it is ended, by
// this call or an earlier one, false on a miss, with nothing changed
export const endClosedLedger = async (stores, email, closing, {
  by, now = new Date(),
}) => {
  const found = await stores.customers.getTagged(creditKey(email));

  if (isTombstone(found?.value)) return true;

  const ledger = found ? found.value
    : (await findAddressed(stores.customers, "credit", email))?.value;

  if (!ledger) return true;
  if (ledger.closing !== closing) return false;

  return endLedger(stores, email, found, { by, now });
};

// A job's last ledger step: the source ended, every form of its key,
// once its grants are on `into`. Only a source frozen toward `into`
// goes: one that is not was never frozen, holding nothing. `by` is the
// job's name, which its tombstone carries.
export const dropMovedLedger = async (stores, from, into, {
  fromKey = null, movingRun = null, by = "job", now = new Date(),
} = {}) => {
  const hash = fromKey ?? (from ? addressHash(emailOf(from)) : null);
  const target = emailOf(into);

  // The target's mark goes first, so a mark never outlives its source:
  // until the source goes, the frozen source and the target's tagged
  // record still answer a spend as moving (lib/closed-address.mjs
  // movingInto). Only this move's mark goes (the merge's criterion 35).
  await swapLedger(stores, into, (ledger) => {
    if (!ledger.movingFrom || (movingRun
      && !markedBy(ledger, hash, movingRun))) return null;

    return unmarked(ledger, TARGET_MARKS);
  }, { moving: true });

  // A source whose address is no longer held (a merge's source gone,
  // #1044 criterion 33) left no ledger to delete.
  if (!from) return;

  // The source, read still frozen by this move, swapped to a
  // tombstone on that read's etag, so a source another run changed
  // since is left alone (base property 38).
  const found = await stores.customers.getTagged(creditKey(from));

  if (isTombstone(found?.value)) return;

  const source = found?.value ?? await getLedger(stores, from);

  if (!frozenBy(source, target, movingRun)) return;
  await endLedger(stores, from, found, { by, now });
};

// --- Marks whose job is over (the merge's criterion 36) -------------

// Whether a ledger's mark is over: its `movingBy` record, at the
// source's hash, has an end mark, is gone, or is live under another
// `createdAt` than `movingRun`. A mark with no `movingRun`, from
// before the base, is never over here: the jobs tell it as before.
const overAt = async (stores, job, key, movingRun) => {
  if (!job || !movingRun || !stores.jobs) return false;

  const record = await stores.jobs.get(`job/${job}/${key}`);

  return !record || Boolean(record.end) || record.createdAt !== movingRun;
};

const healed = (key, job, mark, by) => log.info({
  event: "credit.mark_healed", key, job, mark, by,
});

// The stamp a move puts on each entry it copies, `mergedRun` (the
// merge's criterion 35): its `movingRun`, or for a freeze from before
// the base, which has none, its `movingSince`.
const stampOf = (source) => source.movingRun ?? source.movingSince ?? null;

// Whether `entry`, on the target, is a copy the frozen `source`'s own
// move made: from the source's address with that move's stamp. A
// freeze from before the base also takes as its own an unstamped copy
// made at or after its `movingSince`, as the code before the base
// left one. A copy from an earlier move off the same address is not
// this move's.
export const copiedBy = (entry, source) => {
  if (entry.mergedFrom !== refOf(source.email)) return false;
  if (entry.mergedRun !== undefined) {
    return entry.mergedRun === stampOf(source);
  }

  return !source.movingRun && Boolean(source.movingSince
    && entry.mergedAt && entry.mergedAt >= source.movingSince);
};

// Whether the target holds a copy of the source's entries made by the
// source's own move (`copiedBy`).
const copiedOnto = async (stores, source) => {
  const target = await getLedger(stores, source.movingTo);

  return target.entries.some((e) => copiedBy(e, source));
};

// Whether a target's mark from the source at `key` stands over a copy:
// the source still frozen toward it, its entries copied there. That
// move is the farm's to finish (`jobs heal`), so neither mark is
// healed alone.
const overCopy = async (stores, target, key) => {
  const source = await ledgerUnder(stores, key);

  return Boolean(source?.movingTo === emailOf(target.email)
    && await copiedOnto(stores, source));
};

// The marks of the ledger at `email` whose job is over, healed by a
// guarded swap whose precondition is that same mark: a target's
// `movingFrom` cleared, and a source's `movingTo` thawed when the
// target holds no copy of its entries. A source whose entries were
// copied is left for the jobs run to tell (stuckMoves) and the farm's
// `jobs heal`. Each heal is logged `credit.mark_healed`. -> the marks
// healed, by name
export const healMarks = async (stores, email, { by = "read" } = {}) => {
  const ledger = await getLedger(stores, email);
  const done = [];

  if (ledger.movingFrom && await overAt(stores, ledger.movingBy,
    ledger.movingFrom, ledger.movingRun)
    && !await overCopy(stores, ledger, ledger.movingFrom)) {
    const { movingFrom: key, movingBy: job, movingRun } = ledger;
    const after = await swapLedger(stores, email, (now) => (markedBy(now,
      key, movingRun) ? unmarked(now, TARGET_MARKS) : null),
    { moving: true, closing: true });

    if (!after.movingFrom) {
      healed(key, job, "movingFrom", by);
      done.push("movingFrom");
    }
  }

  const key = addressHash(emailOf(ledger.email));

  if (ledger.movingTo && await overAt(stores, ledger.movingBy, key,
    ledger.movingRun) && !await copiedOnto(stores, ledger)) {
    const { movingTo, movingBy: job, movingRun } = ledger;
    const after = await swapLedger(stores, email, (now) => (now.movingTo
      === movingTo && now.movingRun === movingRun
      ? unmarked(now, SOURCE_MARKS) : null), { moving: true, closing: true });

    if (!after.movingTo) {
      healed(key, job, "movingTo", by);
      done.push("movingTo");
    }
  }

  return done;
};

// Whether a ledger carries a move's mark, so a reader heals first.
const marked = (ledger) => Boolean(ledger.movingTo || ledger.movingFrom);

// The ledger at `email` as a reader takes it: one that carries a mark
// healed first, read again after, so only a marked ledger costs a read
// or a write more.
export const healedLedger = async (stores, email) => {
  const ledger = await getLedger(stores, email);

  if (!marked(ledger)) return ledger;
  await healMarks(stores, email);

  return getLedger(stores, email);
};

// The source at `from` as stored, with the tagged read of its hashed
// key (null when it stands only under an old one, #758).
// -> { found, source }, source null for none or a tombstone
const frozenSource = async (stores, from) => {
  const found = await stores.customers.getTagged(creditKey(from));

  if (found) {
    return { found, source: isTombstone(found.value) ? null : found.value };
  }

  return { found: null,
    source: (await findAddressed(stores.customers, "credit", from))?.value
      ?? null };
};

// Whether `ledger` is still frozen as `source` was read: the same
// target, job and run, so no other move has it.
const sameFreeze = (ledger, source) => Boolean(ledger)
  && ledger.movingTo === source.movingTo
  && (ledger.movingBy ?? null) === (source.movingBy ?? null)
  && (ledger.movingRun ?? null) === (source.movingRun ?? null);

// The copy and the end of a move `finishMove` finishes, from one read
// of the source. -> whether the source ended
const finishFrom = async (stores, { found, source }, { by, end, now }) => {
  const target = source.movingTo;
  const hash = addressHash(emailOf(source.email));

  if (source.entries.length) {
    await copyFrozen(stores, source, target, { by, now,
      check: (ledger) => blocked(null, ledger, target, source.email) });
  } else {
    // Nothing to move, but a claim the old address made still follows,
    // as before the base. Written once.
    await stores.customers.create(movedKey(source.email), {
      to: target, at: now.toISOString(),
    });
  }
  // Ended on the etag first read: the frozen source refuses every
  // other write, and `healMarks` never thaws it once any entry is
  // copied (or ever, from before the base), so nothing comes between.
  if (!await endLedger(stores, source.email, found, { by: end, now })) {
    return false;
  }
  await swapLedger(stores, target, (ledger) => (markedBy(ledger, hash,
    source.movingRun) ? unmarked(ledger, TARGET_MARKS) : null),
  { moving: true });

  return true;
};

// A move whose job cannot finish it, finished from the two ledgers (the
// merge's criterion 38): a job that is over, or a freeze from before
// the base (no `movingBy` or no `movingRun`). Over with no entry at the
// target, both ledgers' marks are healed and the money stays at the
// source. Otherwise the entries not yet at the target are copied, the
// source ends as a tombstone of `end` (base property 38) on the etag
// first read while it is still frozen by that move, and the target's
// mark goes. `by` acted, for the logs. A source closing with its
// account throws LedgerClosing, nothing changed.
// -> { status: "none" (no frozen source), "live" (its job runs on),
// "stayed", "moved" or "changed" (read again too often), source }
export const finishMove = async (stores, from, {
  by = null, end = "job", now = new Date(),
} = {}) => {
  for (let i = 0; i < SWAPS; i++) {
    const read = await frozenSource(stores, from);
    const { source } = read;

    if (!source?.movingTo) return { status: "none", source };
    // A source closed for its account's deletion is that deletion's:
    // refused, as a move's freeze refuses it.
    if (source.closing) throw closingError(source.email);

    const hash = addressHash(emailOf(source.email));
    const legacy = !source.movingBy || !source.movingRun;

    if (!legacy && !await overAt(stores, source.movingBy, hash,
      source.movingRun)) {
      return { status: "live", source };
    }
    if (!legacy && !await copiedOnto(stores, source)) {
      await healMarks(stores, source.email, { by });
      await healMarks(stores, source.movingTo, { by });

      return { status: "stayed", source };
    }
    if (await finishFrom(stores, read, { by, end, now })) {
      return { status: "moved", source };
    }
    // The end lost its etag: read again, and go on only while the
    // source is still frozen by the same move.
    const again = (await frozenSource(stores, from)).source;

    if (!sameFreeze(again, source)) {
      return { status: again ? "changed" : "moved", source };
    }
  }

  return { status: "changed", source: null };
};

// The farm's `bin/nff jobs heal <job> <key>`: a source frozen by a job
// that is over, finished from the ledgers alone by `finishMove`, as a
// deletion's `land` finishes it (the merge's criteria 36 and 38),
// logged `credit.healed` when the money moved.
// -> words for the farm
export const healMove = async (stores, job, key) => {
  const source = await ledgerUnder(stores, key);

  if (!source?.movingTo || source.movingBy !== job) {
    return `No ledger is frozen by a ${job} under the key ${key}. ` +
      "Nothing changed.";
  }

  const { status } = await finishMove(stores, source.email,
    { by: "heal", end: job });

  if (status === "live") {
    return `The ${job} job ${key} is still under way. Nothing changed. ` +
      `Run bin/nff jobs resume ${job} ${key} to finish it.`;
  }
  if (status === "stayed") {
    return `The credit of ${maskEmail(source.email)} was not copied, ` +
      "so it stays where it was. Nothing else changed.";
  }
  if (status !== "moved") {
    return `The credit of ${maskEmail(source.email)} changed while it was ` +
      "healed. Nothing changed. Run the command again.";
  }
  log.info({ event: "credit.healed", key, job,
    record: maskEmail(source.email), target: maskEmail(source.movingTo) });

  return `The credit of ${maskEmail(source.email)} is on ` +
    `${maskEmail(source.movingTo)} now, and both balances show again.`;
};

// The target's change: the frozen source's grants this move has not
// copied yet (`copiedBy`, by `mergedId`), marked `mergedFrom`, the
// move's stamp `mergedRun`, and `mergedAt` when (#1029: a claim made
// before the move follows it, lib/giftcard-claims.mjs). A copy an
// earlier move off the same address left is not skipped. Notes on
// `seen` what the target held before and how many it took. -> the next
// ledger, or null.
const copyInto = (ledger, source, { ref, at }, seen) => {
  const ids = new Set(ledger.entries.map((e) => e.id));
  const done = new Set(ledger.entries.filter((e) => copiedBy(e, source))
    .map((e) => e.mergedId));
  const adding = source.entries.filter((e) => !done.has(e.id));
  const stamp = stampOf(source);
  const free = (id) => {
    let next = `${id}~merged`;

    for (let n = 2; ids.has(next); n += 1) next = `${id}~merged-${n}`;

    return next;
  };
  const placed = adding.map((e) => {
    const id = ids.has(e.id) ? free(e.id) : e.id;

    ids.add(id);

    return { ...e, id, mergedFrom: ref, mergedId: e.id, mergedRun: stamp,
      mergedAt: at };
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

// Whether a ledger holds a spend line for the order.
const spendsOn = (ledger, orderId) => (ledger.entries || []).some((e) =>
  (e.spent || []).some((x) => x.orderId === orderId));

// The address of the ledger the order's balances were spent from, for
// its refund, cancel or give back (docs/resumable-jobs.md, "Merge"):
// the one it names (`creditFrom`, else its customer's) when that ledger
// holds a spend line for it, else where that ledger went since the
// order was placed, when the ledger there holds one, else the one
// ledger of all that holds one (a merge before #1042 marked no time).
// -> the address, or null when no ledger, or more than one, holds it.
export const resolveLedger = async (stores, order) => {
  const named = emailOf(order.creditFrom || order.customer?.email);

  if (named) {
    if (spendsOn(await getLedger(stores, named), order.id)) return named;

    const went = await followLedger(stores, named, order.submittedAt || "");

    if (went !== named && spendsOn(await getLedger(stores, went), order.id)) {
      return went;
    }
  }

  const holding = (await listLatest(stores.customers, "credit"))
    .filter(({ value }) => value && spendsOn(value, order.id));

  return holding.length === 1 ? emailOf(holding[0].value.email) : null;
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
  }), { heal: true });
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

// The moves the jobs run tells the farm of (the merge's criterion 36),
// once every mark whose job is over has been healed where it can be,
// a target's `movingFrom` and a source's `movingTo` alike:
// - a source frozen by a job that is over after its entries were
//   copied, told at once, `copied` set, for the farm's `jobs heal`
// - a freeze from before the base (no `movingBy`) frozen longer than
//   STUCK_MS or with no time on it, told as before
// A live job's freeze is its job's to finish. -> the ledgers
export const stuckMoves = async (stores, {
  now = new Date(), by = "site",
} = {}) => {
  const listed = (await listLatest(stores.customers, "credit", { by }))
    .map(({ value }) => value).filter((ledger) => ledger && marked(ledger));
  const told = [];

  for (const ledger of listed) {
    const left = (await healMarks(stores, ledger.email, { by: "jobs" }))
      .includes("movingTo") ? null : await getLedger(stores, ledger.email);

    if (!left?.movingTo) continue;
    if (left.movingBy && await overAt(stores, left.movingBy,
      addressHash(emailOf(left.email)), left.movingRun)) {
      told.push({ ...left, copied: true });
    } else if (!left.movingBy
      && !(now.getTime() - Date.parse(left.movingSince) <= STUCK_MS)) {
      told.push(left);
    }
  }

  return told;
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
