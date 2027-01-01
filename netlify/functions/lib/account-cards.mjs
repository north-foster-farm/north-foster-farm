// The gift cards and passes an address holds, moved to another by a
// rename (docs/resumable-jobs.md, the rename's criterion 39) or a
// merge (the merge's criterion 37): each card's buyer and claimer, and
// each pass tied to the address. A merge leaves a recipient as typed,
// since the card was meant for that inbox. Each record is one swap
// against what is stored, so a rerun finds none left and a stale run's
// swap after another run's write lands nothing.

import { addressHash } from "./address-key.mjs";
import { NUMBER, swapCard } from "./giftcard-records.mjs";
import { swapRecord } from "./swap.mjs";

const PARTS = ["buyer", "claimed", "recipient"];

// -> the record with each of its `parts` that `isFrom` matches naming
// `to`, or null when none does
const readdressed = (value, parts, isFrom, to) => {
  const moving = parts.filter((part) => value[part]?.email
    && isFrom(value[part].email));

  if (!moving.length) return null;

  return { ...value, ...Object.fromEntries(moving.map((part) =>
    [part, { ...value[part], email: to }])) };
};

// Each card and pass `isFrom(email)` names, moved to `to`; a card's
// recipient only when `recipient` is set. -> { cards, passes }, how
// many this call moved
export const moveCards = async (stores, isFrom, to, { recipient = false }) => {
  const parts = recipient ? PARTS : PARTS.filter((p) => p !== "recipient");
  let cards = 0;
  let passes = 0;

  for (const { key } of await stores.orders.list("giftcard/")) {
    const number = key.slice("giftcard/".length);

    if (NUMBER.test(number) && await swapCard(stores, number,
      (card) => readdressed(card, parts, isFrom, to))) cards += 1;
  }
  for (const { key } of await stores.orders.list("pass/")) {
    if (await swapRecord(stores.orders, key, (pass) => (pass.email
      && isFrom(pass.email) ? { ...pass, email: to } : null),
    `Pass ${key.slice("pass/".length)}`)) passes += 1;
  }

  return { cards, passes };
};

// Whether an address is the one `key`, its hash, names.
export const hashedAs = (key) => (email) => addressHash(email) === key;

// Whether an address is `from`, as typed or stored.
export const sameAs = (from) => (email) => String(email).trim()
  .toLowerCase() === from;
