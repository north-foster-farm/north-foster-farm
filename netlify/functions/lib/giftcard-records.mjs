// A gift card's records (#1029, docs/gift-cards.md, "Cards"), in the
// orders store, which the nightly backup covers whole:
//
//   giftcard/<number>          the card: its sale, value, where it went
//   giftcard-code/<sha256>     { number }, the only way from a code to
//                              its card
//   giftcard-seq/<year>        { last, held }, the last number given
//                              that year, and the number each keyed
//                              card took (`held`, by key)
//   giftcard-open/<number>     { since }, while the jobs owe the card a
//                              grant or an email
//
// A number is the year and its count, from 1 each year in the farm's
// time zone: three digits through 2026 (2026-001) and four from 2027
// (2027-0001), longer only past its width (#1106). The receipt is
// GC-<number>. A code is 16 characters of the
// passes' alphabet, shown as XXXX-XXXX-XXXX-XXXX, and only its hash is
// stored: the plain code is handed back once, to go in the one email
// that carries it, and never logged. A new code replaces the old one,
// which stops working.
//
// Over the 300-line file limit by the exception logged on #791 (Rule
// exceptions log), which ends with #1145 (Split giftcard-records.mjs to
// meet the size limits).
//
// Every write that changes a card is a compare-and-swap (swapCard), so
// two writers never both take it. The rest of the card's life is
// lib/giftcards.mjs.

import { createHash, createHmac, randomInt } from "node:crypto";

import caps from "../../../data/gift-cards.json" with { type: "json" };
import terms from "../../../data/delivery.json" with { type: "json" };
import { parts, today } from "../../../assets/scripts/order/lib/zoned.mjs";
import { log } from "./log.mjs";
import { swapRecord } from "./swap.mjs";
import { maskEmail } from "./mask.mjs";
import { ALPHABET } from "./passes.mjs";

export const CAPS = caps;

// Rhode Island asks for the state of each sale (docs/gift-cards.md,
// "The law, point by point").
const STATE = "RI";
const CODE_LENGTH = 16;
const SWAPS = 5;
// The numbers tried before giving up, for a year with hand-entered
// numbers ahead of its count.
const NUMBER_TRIES = 50;

export const cardKey = (number) => `giftcard/${number}`;
export const codeKey = (hash) => `giftcard-code/${hash}`;
export const openKey = (number) => `giftcard-open/${number}`;
const seqKey = (year) => `giftcard-seq/${year}`;

export const NUMBER = /^(\d{4})-(\d{3,})$/;

// What was typed, as hashed: no spaces or hyphens, upper case.
export const normalCode = (value) => String(value ?? "")
  .replace(/[\s-]/g, "").toUpperCase();

const CODE = new RegExp(`^[${ALPHABET}]{${CODE_LENGTH}}$`);

export const hashCode = (value) => createHash("sha256")
  .update(normalCode(value)).digest("hex");

export const shownCode = (value) => normalCode(value).match(/.{1,4}/g)
  .join("-");

const newCode = (pick = randomInt) => {
  let raw = "";

  for (let i = 0; i < CODE_LENGTH; i++) raw += ALPHABET[pick(ALPHABET.length)];

  return shownCode(raw);
};

// A server secret is missing, so no code can be drawn (codeFor).
export class CodeSecretMissing extends Error {}

// The key a deletion's codes are drawn under: GIFT_CARD_CODE_SECRET,
// or until it is set MAINTENANCE_SECRET, each under this label, so the
// codes' key is never the secret itself. Neither: CodeSecretMissing.
const CODE_LABEL = "nff gift card codes";

// Whether `env` holds a secret codeFor can draw under.
export const codeSecretSet = (env) =>
  !!(env && (env.GIFT_CARD_CODE_SECRET || env.MAINTENANCE_SECRET));

const codeKeyOf = (env) => {
  if (!codeSecretSet(env)) {
    throw new CodeSecretMissing("Set GIFT_CARD_CODE_SECRET (or " +
      "MAINTENANCE_SECRET) to make a deleted account's gift cards. " +
      "Nothing changed.");
  }

  return createHmac("sha256", env.GIFT_CARD_CODE_SECRET
    || env.MAINTENANCE_SECRET).update(CODE_LABEL).digest();
};

// A code drawn from the server's secret (`env`), `seed` and `label`,
// the same on every call: a deletion's new cards
// (lib/giftcard-reissue.mjs) take theirs from the closed ledger's seed,
// so each retry sends the same codes, and nothing the store holds
// yields one without the secret. Each character from an HMAC byte under
// 248 (8 x 31), so none is likelier than another.
export const codeFor = (seed, label, { env }) => {
  const key = codeKeyOf(env);
  const bytes = [];

  for (let block = 0; bytes.length < CODE_LENGTH * 2; block++) {
    bytes.push(...createHmac("sha256", key)
      .update(`${seed}:${label}:${block}`).digest().filter((b) => b < 248));
  }

  let at = 0;

  return newCode((n) => bytes[at++] % n);
};

const sum = (list) => (list || []).reduce((s, x) => s + x.amount, 0);

// What a card holds now, in cents: its value less what was spent at
// the stall, claimed by an account and voided.
export const cardBalance = (card) => (card
  ? card.amount - sum(card.spent) - (card.claimed ? card.claimed.amount : 0)
    - (card.voided ? card.voided.amount : 0)
  : 0);

export const getCard = (stores, number) => (NUMBER.test(String(number))
  ? stores.orders.get(cardKey(number)) : Promise.resolve(null));

// The card a code opens, or null. A code of the wrong form, one
// nobody holds and one replaced since are read the same way, two
// reads each, so the answer and its time tell them apart as little as
// the code can make it.
export const findByCode = async (stores, code) => {
  const raw = normalCode(code);
  const hash = hashCode(CODE.test(raw) ? raw : "");
  const link = await stores.orders.get(codeKey(hash));
  const card = await stores.orders.get(cardKey(link ? link.number : "none"));

  return card && card.codeHash === hash ? card : null;
};

// Reads the card, lets `change` decide from what is stored, and writes
// only if no one wrote in between. `change` -> the next card, or null
// to write nothing; it may throw to refuse. -> what was written, or
// null.
export const swapCard = (stores, number, change) => swapRecord(
  stores.orders, cardKey(number), change, `Gift card ${number}`);

// The cards left open for the jobs (giftcard-open/<number>): a claim
// whose grant is owed, or an email still to send. -> [{ key, number,
// card }], card null when it is gone.
export const openCards = async (stores) => {
  const prefix = openKey("");
  const keys = await stores.orders.list(prefix);

  return Promise.all(keys.map(async ({ key }) => {
    const number = key.slice(prefix.length);

    return { key, number, card: await getCard(stores, number) };
  }));
};

// Moves a year's count to `to`, or past it: -> the count after.
const countTo = async (stores, year, to) => {
  for (let i = 0; i < SWAPS * NUMBER_TRIES; i++) {
    const found = await stores.orders.getTagged(seqKey(year));
    const last = found ? found.value.last : 0;
    const next = {
      ...(found ? found.value : {}),
      last: to === null ? last + 1 : Math.max(last, to),
    };
    const written = found
      ? await stores.orders.swap(seqKey(year), next, found.etag)
      : await stores.orders.create(seqKey(year), next);

    if (written) return next.last;
  }

  throw new Error(`The gift card count for ${year} kept changing.`);
};

// A year's count as its card's number: three digits through 2026,
// four from 2027 (#1106). A count past its width only grows longer.
const FOUR_FROM = 2027;
const numberOf = (year, n) =>
  `${year}-${String(n).padStart(Number(year) < FOUR_FROM ? 3 : 4, "0")}`;

// The first number of the year a number entered by hand names, as an
// example of that year's form: 2027-0001 when it names no year.
const firstOf = (number) => {
  const year = /^(\d{4})-/.exec(String(number));

  return numberOf(year ? year[1] : FOUR_FROM, 1);
};

// A number entered by hand (`giftcards issue --number`), checked before
// anything is written: the form its year's count makes, so no card is
// filed under two forms (2027-001 and 2027-0001), and a count from 1.
// A number the system already holds is issued as held (issueCard).
// -> the number, or null for none
export const checkNumber = (number) => {
  if (number === null) return null;

  const found = NUMBER.exec(String(number));

  if (!found || numberOf(found[1], Number(found[2])) !== found[0]) {
    throw new Error("A gift card number is YYYY-NNN through 2026 and " +
      `YYYY-NNNN from 2027, such as ${firstOf(number)}.`);
  }
  if (Number(found[2]) === 0) {
    throw new Error(`A gift card number counts from 1: the first of ${
      found[1]} is ${numberOf(found[1], 1)}.`);
  }

  return found[0];
};

// A fresh code, or the `fixed` one given, its record made first, so
// no two cards share one. A fixed code's record already made for this
// number is a run cut short before its card was written: it is taken.
// -> { code, hash }
const mintCode = async (stores, number, fixed = null) => {
  for (let i = 0; i < (fixed ? 1 : SWAPS); i++) {
    const code = fixed || newCode();
    const hash = hashCode(code);

    if (await stores.orders.create(codeKey(hash), { number })) {
      return { code, hash };
    }

    const had = fixed ? await stores.orders.get(codeKey(hash)) : null;

    if (had && had.number === number) return { code, hash };
  }

  throw new Error("Could not make a gift card code. Try again.");
};

// The keys whose numbers a year's count remembers, the newest kept.
const HELD = 200;

// The number a keyed card holds, or the year's next number given to
// it, in the one compare-and-swap that counts it, so a rerun after a
// failure at any later step gets the number its first run took. A
// number `taken` by another card is given up for the next one.
// -> the number
const numberFor = async (stores, year, key, taken = null) => {
  for (let i = 0; i < SWAPS * NUMBER_TRIES; i++) {
    const found = await stores.orders.getTagged(seqKey(year));
    const seq = found ? found.value : { last: 0 };
    const held = seq.held || {};

    if (held[key] && held[key] !== taken) return held[key];

    const at = numberOf(year, seq.last + 1);
    const next = {
      ...seq, last: seq.last + 1,
      held: Object.fromEntries(Object.entries({ ...held, [key]: at })
        .slice(-HELD)),
    };

    if (found ? await stores.orders.swap(seqKey(year), next, found.etag)
      : await stores.orders.create(seqKey(year), next)) return at;
  }

  throw new Error(`The gift card count for ${year} kept changing.`);
};

// The number a keyed sale will have, held before anything else is
// written, so what is keyed on it (its Square order) can be made
// first: issueCard with the same key takes it. -> the number
export const holdNumber = (stores, { key, now = new Date() }) =>
  numberFor(stores, parts(now, terms.timeZone).year, key);

// A finished sale's key let go, so the same sale entered again is a
// new card. One kept by a run that failed stays, for its rerun.
export const releaseNumber = async (stores, { key, now = new Date() }) => {
  const year = parts(now, terms.timeZone).year;

  for (let i = 0; i < SWAPS; i++) {
    const found = await stores.orders.getTagged(seqKey(year));

    if (!found || !(found.value.held || {})[key]) return;

    const held = { ...found.value.held };

    delete held[key];
    if (await stores.orders.swap(seqKey(year), { ...found.value, held },
      found.etag)) return;
  }
};

// The number to try next: `number` as given, the one `key` holds, or
// the year's next.
const nextNumber = async (stores, year, { number, key, taken }) => {
  if (number) return number;
  if (key) return numberFor(stores, year, key, taken);

  return numberOf(year, await countTo(stores, year, null));
};

// The card written under `number`, the one `key` holds, or the year's
// next number, with its first code. A keyed card found there already
// is the one an earlier run made. -> { card, code }, code null for a
// card found
const writeCard = async (stores, record, {
  number, now, key = null, code: fixed = null,
}) => {
  const year = number ? number.slice(0, 4)
    : parts(now, terms.timeZone).year;
  let taken = null;

  for (let i = 0; i < NUMBER_TRIES; i++) {
    const at = await nextNumber(stores, year, { number, key, taken });
    const had = key ? await getCard(stores, at) : null;

    if (had && had.key === key) return { card: had, code: null };
    if (!had) {
      const { code, hash } = await mintCode(stores, at, fixed);
      const card = {
        ...record, key, number: at, receipt: `GC-${at}`, codeHash: hash,
        codeSetAt: now.toISOString(), codes: 1,
      };

      if (await stores.orders.create(cardKey(at), card)) {
        if (number) await countTo(stores, year, Number(NUMBER.exec(at)[2]));

        return { card, code };
      }
      await stores.orders.delete(codeKey(hash));

      const raced = key ? await getCard(stores, at) : null;

      if (raced && raced.key === key) return { card: raced, code: null };
    }
    if (number) throw new Error(`Gift card ${number} already exists.`);
    taken = at;
  }

  throw new Error(`No free gift card number for ${year}.`);
};

const person = (who) => {
  const name = String((who && who.name) || "").trim();
  const email = String((who && who.email) || "").trim().toLowerCase();

  return name || email ? { name, email } : null;
};

// A card's shape with nothing sold on it yet, `travel` "email" or
// "print".
const base = ({ origin, travel, now }) => ({
  number: null, receipt: null, amount: 0, soldAt: null, state: STATE,
  origin, order: null, by: travel, status: "blank", buyer: null,
  recipient: null, message: "", deliverOn: null, codeHash: null,
  codeSetAt: null, codes: 0, delivery: null, square: null, payment: null,
  spent: [], claimed: null, voided: null, emails: {},
  key: null, createdAt: now.toISOString(),
});

// A sale's value: a whole number of dollars within the card's caps,
// in cents. A card reissued from an account's balance carries what it
// held, cents and all, under the same top (`whole` false).
export const checkAmount = (amount, { whole = true } = {}) => {
  const ok = Number.isInteger(amount) && amount > 0
    && amount <= CAPS.max * 100
    && (!whole || (amount >= CAPS.min * 100 && amount % 100 === 0));

  if (!ok) {
    throw new Error(`A gift card is a whole number of dollars from $${
      CAPS.min} to $${CAPS.max}.`);
  }

  return amount;
};

// The hour, on the farm's clock, from which a send day's cards go out.
const SEND_HOUR = 8;

// Whether an emailed card with a send day is still owed its email. A
// card bought in the cart (#1029, step 4) waits as "pending" until its
// email goes.
export const deliveryOwed = (card) => !!card
  && ["active", "pending"].includes(card.status)
  && card.by === "email" && !!card.deliverOn && !card.delivery;

// Whether it is owed now: at the jobs' first run from 8:00 AM on its
// send day, or later.
export const deliveryDue = (card, now) => {
  if (!deliveryOwed(card)) return false;

  const day = today(now, terms.timeZone);

  return card.deliverOn < day || (card.deliverOn === day
    && parts(now, terms.timeZone).hour >= SEND_HOUR);
};

const sendsLater = (deliverOn, now) => !!deliverOn
  && deliverOn > today(now, terms.timeZone);

// Whether the jobs still owe a new card its email: a send day to come,
// or a cart card that waits for its email, and no delivery yet.
const owedEmail = (card, now) => !card.delivery
  && (sendsLater(card.deliverOn, now) || card.status === "pending");

// A new card marked for the jobs while they owe it its email.
const markOpen = async (stores, card, now) => {
  if (owedEmail(card, now)) {
    await stores.orders.set(openKey(card.number), {
      since: now.toISOString(),
    });
  }
};

// The log line for a card issued, its people masked.
const logIssue = (card, { actor, amount, origin }) => log.info({
  event: "giftcard.issue", by: actor, card: card.number, amount,
  origin, soldAt: card.soldAt,
  record: card.buyer ? maskEmail(card.buyer.email) : null,
  target: card.recipient ? maskEmail(card.recipient.email) : null,
});

// A sold card, active from `now`, with its first code. `key`, when
// given, makes a rerun after a failure at any step find the card the
// first run made, under the number it took: -> that card and no code.
// A card with a send day still to come is marked for the jobs.
// `actor` is who acted, for the log line. `code`, when given, is the
// card's first code (codeFor). `by` is how it travels, "email" or
// "print". `status` "pending" is a card bought in the cart that waits
// for its email (#1029, step 4): marked for the jobs whatever its day,
// and active once sent. -> { card, code }
export const issueCard = async (stores, {
  amount, buyer = null, recipient = null, message = "", deliverOn = null,
  origin = "site", order = null, now = new Date(), number = null,
  soldAt = null, payment = null, square = null, key = null,
  actor = "site", code = null, by = "email", status = "active",
  anonymous = false,
} = {}) => {
  checkAmount(amount, { whole: origin !== "reissue" });
  if (number !== null && !NUMBER.test(String(number))) {
    throw new Error("A gift card number is a year and a count: 2027-0001.");
  }

  const record = {
    ...base({ origin, travel: by, now }), amount, status,
    soldAt: soldAt || now.toISOString(), order, buyer: person(buyer),
    recipient: person(recipient), message: String(message || ""),
    deliverOn, payment, square, ...(anonymous ? { anonymous: true } : {}),
  };
  const made = await writeCard(stores, record, { number, now, key, code });

  if (made.code) logIssue(made.card, { actor, amount, origin });
  await markOpen(stores, made.card, now);

  return made;
};

// A blank card, for a market: a number and a code, no value and no
// sale until it is activated (lib/giftcards.mjs). -> { card, code }
export const blankCard = (stores, { now = new Date() } = {}) =>
  writeCard(stores, base({ origin: "print", travel: "print", now }), {
    number: null, now,
  });

// A new code for a card that is not void: the old one stops working.
// `code`, when given, is the code to set (setCardCode). -> { card, code }
export const reissueCode = async (stores, number, {
  now = new Date(), code: fixed = null,
} = {}) => {
  const { code, hash } = await mintCode(stores, number, fixed);
  let old = null;
  const card = await swapCard(stores, number, (stored) => {
    if (stored.status === "void") return null;
    old = stored.codeHash;

    return {
      ...stored, codeHash: hash, codeSetAt: now.toISOString(),
      codes: (stored.codes || 0) + 1,
    };
  });

  if (!card) {
    await stores.orders.delete(codeKey(hash));
    throw new Error(`Gift card ${number} is void or missing. Nothing changed.`);
  }
  if (old && old !== hash) await stores.orders.delete(codeKey(old));

  return { card, code };
};

// The card's code set to `code`, the same on every run (codeFor): a
// card that holds it already is left as it is. -> the card
export const setCardCode = async (stores, number, code, {
  now = new Date(),
} = {}) => {
  const card = await getCard(stores, number);

  if (card && card.codeHash === hashCode(code)) return card;

  return (await reissueCode(stores, number, { now, code })).card;
};
