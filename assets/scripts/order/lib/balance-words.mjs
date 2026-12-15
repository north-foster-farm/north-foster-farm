// What the order page and the account page say of an account's
// balances (#1029, step 2), in the copy deck's words (C and D). Pure.
// Money is integer cents. Neither balance expires (2026-12-15).

import { dollars } from "./totals.mjs";

// "Use gift card balance ($50)".
export const useGiftCardLabel = (cents) =>
  `Use gift card balance (${dollars(cents)})`;

// "Use store credit ($12)".
export const useCreditLabel = (cents) =>
  `Use store credit (${dollars(cents)})`;

// The account head's store credit: "Store credit: $45".
export const creditHead = (cents) => `Store credit: ${dollars(cents)}`;

// "Gift card: $50".
export const giftCardHead = (cents) => `Gift card: ${dollars(cents)}`;

// The note under Payment once a balance comes off: what it covers and
// what is left to pay, or that it covers the order.
export const balanceNote = (used, total) => (total
  ? `${dollars(used)} of your balance comes off. ${dollars(total)} to pay.`
  : `Your balance covers this order: ${dollars(used)}, nothing to pay.`);
