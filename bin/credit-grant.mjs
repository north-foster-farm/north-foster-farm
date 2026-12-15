// `bin/nff credit grant <email> --amount N --reason <key>` (#1029,
// step 2): store credit from the farm itself, to the end of the year
// (December's to the next year's), logged, and told to the account by
// email (lib/credit-notice.mjs). The reason is a key from
// CREDIT_REASONS, whose sentence the email prints, or the farm's own
// sentence with `--reason-text "..."`; one of the two is required.
// bin/confirm.mjs asks on production.

import terms from "../netlify/functions/lib/terms.mjs";
import { dollars, toCents } from "../assets/scripts/order/lib/totals.mjs";
import { writtenDate } from "../assets/scripts/order/lib/balances.mjs";
import {
  creditBalance, grantCredit,
} from "../netlify/functions/lib/credit.mjs";
import { tellGrants } from "../netlify/functions/lib/credit-notice.mjs";
import { log } from "../netlify/functions/lib/log.mjs";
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
  const email = rest[0];

  if (!email) throw new Error(USAGE);

  const amount = centsOf(flags);
  const from = fromOf(flags);
  const now = new Date();
  const before = await creditBalance(stores, email, now);
  const ledger = await grantCredit(stores, email, {
    amount, from, now, timeZone: terms.timeZone,
  });
  const entry = ledger.entries.at(-1);

  log.info({
    event: "credit.grant", by: "farm", id: entry.id, amount,
    reason: from.reason, expiresAt: entry.expiresAt,
    account: maskEmail(email),
    before: { balance: before },
    after: { balance: await creditBalance(stores, email, now) },
  });

  const told = await tellGrants(stores, email, { now });

  out(`Granted ${dollars(amount)} of store credit to ${email}, to ${
    writtenDate(entry.expiresAt, terms.timeZone)}.${
    told ? " Emailed." : ""}`);
};
