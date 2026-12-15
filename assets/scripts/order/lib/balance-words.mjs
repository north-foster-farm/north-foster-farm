// What the order page and the account page say of an account's
// balances (#1029, step 2), in the copy deck's words (C and D). Pure.
// Money is integer cents; `expires` is /api/me's `creditExpires`,
// [{ amount, expiresAt }], soonest first.

import { writtenDate } from "./balances.mjs";
import { dollars } from "./totals.mjs";

// "Use gift card balance ($50)".
export const useGiftCardLabel = (cents) =>
  `Use gift card balance (${dollars(cents)})`;

// The soonest expiry of the store credit, as a clause: ", expires
// December 31, 2026", or, when only part of it ends then, ", $12 of it
// expires December 31, 2026", so the whole balance doesn't read as
// ending on the soonest date.
const expiryClause = (cents, expires, timeZone) => {
  const soonest = (expires || [])[0];

  if (!soonest) return "";

  const on = writtenDate(soonest.expiresAt, timeZone);
  // Grants that end on the same day count together.
  const ending = expires
    .filter((e) => writtenDate(e.expiresAt, timeZone) === on)
    .reduce((sum, e) => sum + e.amount, 0);

  return ending >= cents ? `, expires ${on}`
    : `, ${dollars(ending)} of it expires ${on}`;
};

// "Use store credit ($12, expires December 31, 2026)".
export const useCreditLabel = (cents, expires, timeZone) =>
  `Use store credit (${dollars(cents)}${
    expiryClause(cents, expires, timeZone)})`;

// The account head's store credit: the pinned "Store credit: $45",
// and apart from it the expiry, ", expires December 31, 2026".
export const creditHead = (cents, expires, timeZone) => ({
  balance: `Store credit: ${dollars(cents)}`,
  expiry: expiryClause(cents, expires, timeZone),
});

// "Gift card: $50".
export const giftCardHead = (cents) => `Gift card: ${dollars(cents)}`;

// The note under Payment once a balance comes off: what it covers and
// what is left to pay, or that it covers the order.
export const balanceNote = (used, total) => (total
  ? `${dollars(used)} of your balance comes off. ${dollars(total)} to pay.`
  : `Your balance covers this order: ${dollars(used)}, nothing to pay.`);
