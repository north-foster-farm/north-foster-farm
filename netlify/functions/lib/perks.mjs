// Customer perks on the record (#514): `bin/nff perks add`, `list` and
// `remove`, and what the order path reads. The types and what each
// does are assets/scripts/order/lib/perks.mjs, shared with the page.
//
// Every change is logged (#497): who acted, the action, the customer's
// address masked (#496), never a name, and the types in force before
// and after. A perk is never deleted: removing one dates it, so the
// record keeps what applied when.

import {
  DAY, PERKS, PERK_TYPES, activePerks, perkActive, perksOf,
} from "../../../assets/scripts/order/lib/perks.mjs";
import { today } from "../../../assets/scripts/order/lib/zoned.mjs";
import { normalizeEmail, validEmail } from "./auth.mjs";
import { now as clock } from "./clock.mjs";
import { refuseClosed } from "./closed-address.mjs";
import { log } from "./log.mjs";
import { maskEmail } from "./mask.mjs";
import { grantMark, noticeAfter } from "./perk-notice.mjs";
import { allCustomers, getCustomer, saveCustomer } from "./records.mjs";
import terms from "./terms.mjs";

const dayOf = (now) => today(now, terms.timeZone);

const typesOn = (customer, day) => activePerks(customer, day)
  .map((p) => p.type).sort();

// The types that apply to the customer's orders now. -> ["friends", ..]
export const perkTypes = (customer, now = clock()) =>
  activePerks(customer, dayOf(now)).map((p) => p.type);

const checkType = (type) => {
  if (!PERKS[type]) {
    throw new Error(`Unknown perk "${type}". Known: ${
      PERK_TYPES.join(", ")}.`);
  }
};

const checkDay = (value, what) => {
  if (value && !(DAY.test(value) && !Number.isNaN(Date.parse(value)))) {
    throw new Error(`${what} is a date, YYYY-MM-DD.`);
  }
};

// A customer the farm serves who has never ordered online has no
// record yet: one is made, with nothing on it but the address, so the
// perk has somewhere to live and the farm's first order for them finds
// it. Farm news stays off.
const blankRecord = (email, now) => ({
  email, name: "", firstName: "", lastName: "", phone: "", avatar: null,
  discountGroup: null, address: null, marketing: false, marketingAt: null,
  createdAt: now.toISOString(),
});

// Refuses a grant that cannot be made, naming why.
const checkAdd = (address, type, { start, end, owner, from }) => {
  if (!validEmail(address)) throw new Error("Give an email address.");
  // A rename's closed address takes no perk (#1044 criterion 35).
  await refuseClosed(stores, address, { now });
  checkType(type);
  checkDay(start, "--start");
  checkDay(end, "--end");
  if (PERKS[type].owner && !owner) {
    throw new Error(`Only James sets the ${type} perk: add --owner if ` +
      "you are James.");
  }
  if (end && end < from) throw new Error("--end is before the start.");
};

// Where in `list` the perk of `type` that applies on `day`, or is still
// to come, sits. -> its index, or -1.
const heldAt = (list, type, day) => list.findIndex((p) => p.type === type
  && !p.removedAt && (!p.end || p.end >= day));

// Refuses a second grant of a type the customer already holds.
const refuseHeld = (customer, type, day) => {
  const list = perksOf(customer);
  const held = list[heldAt(list, type, day)];

  if (held) {
    throw new Error(`This customer already holds ${type}${
      held.end ? ` through ${held.end}` : ""}. Remove it first.`);
  }
};

// The record a grant of `type` goes on, made if there is none, with a
// type the customer already holds refused. -> { customer, made }.
const holderFor = async (stores, address, type, now) => {
  const existing = await getCustomer(stores, address);
  const customer = existing || blankRecord(address, now);

  refuseHeld(customer, type, dayOf(now));

  return { customer, made: !existing };
};

// The perk a grant makes, marked `quiet` under --no-email
// (lib/perk-notice.mjs).
const grant = (type, { from, end, by, now }) => ({
  type, start: from, end: end || null, setBy: by || "cli",
  setAt: now.toISOString(), ...grantMark(),
});

// Where the open perk of `type` sits on the record, with a missing
// customer or perk refused. -> its index.
const openAt = (customer, type, now) => {
  if (!customer) throw new Error("No such customer.");

  const at = heldAt(perksOf(customer), type, dayOf(now));

  if (at < 0) throw new Error(`This customer holds no ${type} perk.`);

  return at;
};

// Saves the customer's new `perks`, with the perk email's notice moved
// (`open` says the change is one to tell), and logs `line` with the
// types in force before and after, then `extra`.
const saveChange = async (stores, customer, {
  perks, now, open, line, extra = {},
}) => {
  const day = dayOf(now);
  const before = typesOn(customer, day);
  const saved = await saveCustomer(stores, {
    ...customer, perks, ...noticeAfter(customer, now, { open }),
  });

  log.info({ ...line, before, after: typesOn(saved, day), ...extra });
};

// Grants a perk. `start` defaults to today; `end`, the last day it
// applies, to none. `owner` says James himself is setting it, which
// the family perk needs. A type the customer already holds and that
// has not ended is refused: remove it first. Unless `tell` is false,
// the grant opens or extends the account's perk email
// (lib/perk-notice.mjs).
// -> { record (masked), perk, made } where `made` says the customer
// record was new.
export const addPerk = async (stores, email, type, {
  start = null, end = null, by = null, owner = false, now = clock(),
  tell = true,
} = {}) => {
  const address = normalizeEmail(email);
  const from = start || dayOf(now);

  checkAdd(address, type, { start, end, owner, from });

  const { customer, made } = await holderFor(stores, address, type, now);
  const perk = grant(type, { from, end, by, now });

  await saveChange(stores, customer, {
    perks: [...perksOf(customer), perk], now, open: tell && !perk.quiet,
    line: {
      event: "perk.added", by: perk.setBy, record: maskEmail(address), type,
      start: perk.start, end: perk.end,
    },
    extra: made ? { madeRecord: true } : {},
  });

  return { record: maskEmail(address), perk, made };
};

// Ends the customer's perk of `type` now: the open one is dated
// removed, and stops applying at once. -> { record (masked), perk }.
export const removePerk = async (stores, email, type, {
  by = null, now = clock(),
} = {}) => {
  const address = normalizeEmail(email);

  await refuseClosed(stores, address, { now });
  checkType(type);

  const customer = await getCustomer(stores, address);
  const at = openAt(customer, type, now);
  const list = perksOf(customer);
  const perk = {
    ...list[at], removedAt: now.toISOString(), removedBy: by || "cli",
  };

  await saveChange(stores, customer, {
    perks: list.map((p, i) => (i === at ? perk : p)), now, open: false,
    line: {
      event: "perk.removed", by: perk.removedBy, record: maskEmail(address),
      type,
    },
  });

  return { record: maskEmail(address), perk };
};

// Every customer's perks, or one customer's, each with its state on
// the day: active, ended (past its end), removed or future. Read only,
// but for an old twin the list cleans, logged as `by` (#794).
export const listPerks = async (stores, {
  email = null, now = clock(), by = "site",
} = {}) => {
  const day = dayOf(now);
  const people = email
    ? [await getCustomer(stores, normalizeEmail(email))].filter(Boolean)
    : await allCustomers(stores, { by });
  const state = (p) => (p.removedAt ? "removed"
    : perkActive(p, day) ? "active"
      : p.start && p.start > day ? "future" : "ended");

  return people.flatMap((c) => perksOf(c).map((p) => ({
    email: c.email, ...p, state: state(p),
  })));
};
