// `bin/nff credit grant <email> --amount N --reason <key>` (#1029,
// step 2): store credit from the farm itself, which never expires
// (2026-12-15), logged, and told to the account by email
// (lib/credit-notice.mjs). The reason is a key from CREDIT_REASONS,
// whose sentence the email prints, or the farm's own sentence with
// `--reason-text "..."`. One of the two is required. bin/confirm.mjs
// asks on production.

import { addressHash } from "../netlify/functions/lib/address-key.mjs";
import {
  closedBy, closingWords,
} from "../netlify/functions/lib/closed-address.mjs";
import { dollars, toCents } from "../assets/scripts/order/lib/totals.mjs";
import {
  LedgerClosing, getLedger, grantCredit, heldBalance, refuseMoving,
} from "../netlify/functions/lib/credit.mjs";
import { tellGrants } from "../netlify/functions/lib/credit-notice.mjs";
import { log } from "../netlify/functions/lib/log.mjs";
import { refuseMergedAway } from "../netlify/functions/lib/merge-job.mjs";
import { maskEmail } from "../netlify/functions/lib/mask.mjs";
import { CREDIT_REASONS } from "../netlify/functions/lib/templates.mjs";

export const USAGE = "bin/nff credit grant <email> --amount N " +
  `--reason ${Object.keys(CREDIT_REASONS).join("|")} | --reason-text "..."`;

const given = (value) => typeof value === "string" && value.trim() !== "";

// The grant's `from`, from the flags. Throws, naming the keys, on an
// unknown key, and on neither or both.
const fromOf = (flags) => {
  const key = flags.reason;
  const text = flags["reason-text"];

  if (given(key) === given(text)) {
    throw new Error(`Give a reason, by key or in words: ${USAGE}`);
  }
  if (given(text)) return { kind: "farm", reason: "text", text: text.trim() };
  // Only a reason the farm defined: an inherited name such as
  // `constructor` is no reason.
  if (!Object.hasOwn(CREDIT_REASONS, key)) {
    throw new Error(`Unknown reason "${key}". The reasons are ${
      Object.keys(CREDIT_REASONS).join(", ")}, or --reason-text "...".`);
  }

  return { kind: "farm", reason: key };
};

// The amount in cents, from dollars.
const centsOf = (flags) => {
  const cents = toCents(flags.amount);

  if (!(Number.isInteger(cents) && cents > 0)) {
    throw new Error(`An amount in dollars above zero: ${USAGE}`);
  }

  return cents;
};

/**
 * -> nothing; says what it did through `out`.
 *
 * @public bin/nff imports it; Knip reads no file without an extension.
 */
export const grantCommand = async (rest, { stores, flags = {}, out }) => {
  if (!rest[0]) throw new Error(USAGE);
  // A merge's source left with no account (the merge's criterion 29).
  await refuseMergedAway(stores, rest[0], {
    newAddress: Boolean(flags["new-address"])
      && flags["new-address"] !== "false",
  });

  // A grant to an address a rename closes is granted at the address it
  // moves to (lib/closed-address.mjs, #1044: the rename's criterion 26).
  // A merge's source goes there once its own ledger has, and while that
  // ledger is frozen the grant is refused in its words (the merge's 24).
  // An address its deletion closes takes none, in today's words (#1044
  // phase 6, criterion 22).
  const closed = await closedBy(stores, rest[0]);

  if (closed?.job === "deletion") {
    throw new LedgerClosing(closingWords(rest[0]));
  }

  const frozen = closed?.job === "merge"
    && (await getLedger(stores, rest[0])).movingTo;
  const email = closed && !frozen ? closed.to : rest[0];

  const amount = centsOf(flags);
  const named = fromOf(flags);
  const from = email === rest[0] ? named
    : { ...named, via: addressHash(rest[0]) };
  const now = new Date();

  // Refused while a move holds the ledger, and logged in true amounts
  // (#1044 criterion 30).
  await refuseMoving(stores, email);

  const before = await heldBalance(stores, email);
  const ledger = await grantCredit(stores, email, { amount, from, now });
  const entry = ledger.entries.at(-1);

  log.info({
    event: "credit.grant", by: "farm", id: entry.id, amount,
    reason: from.reason, account: maskEmail(email),
    before: { balance: before },
    after: { balance: await heldBalance(stores, email) },
  });

  const told = await tellGrants(stores, email, { now });

  out(`Granted ${dollars(amount)} of store credit to ${email}.${
    told ? " Emailed." : ""}`);
};
