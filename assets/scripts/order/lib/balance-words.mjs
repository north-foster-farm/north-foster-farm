// What the order page and the account page say of an account's
// balances (#1029, step 2), in the copy deck's words (C and D). Pure.
// Money is integer cents. Neither balance expires (2026-12-15).
//
// The customer reads both kinds as one amount, "credit" (2026-12-15):
// each function here takes the store credit and the gift card money
// added together. (Until then the two had a label and a head each.)

import { dollars } from "./totals.mjs";

// "Use credit ($95)".
export const useCreditLabel = (cents) => `Use credit (${dollars(cents)})`;

// The account head's one line: "Credit: $95".
export const creditHead = (cents) => `Credit: ${dollars(cents)}`;

// The note under Payment once credit comes off: what it covers and
// what is left to pay, or that it covers the order.
export const balanceNote = (used, total) => (total
  ? `${dollars(used)} of your credit comes off. ${dollars(total)} to pay.`
  : `Your credit covers this order: ${dollars(used)}, nothing to pay.`);

// What deleting the account does to its credit, for the deletion
// dialog: the part from gift cards goes out as a new gift card, the
// store credit goes with the account. Each part only above zero, and
// "" with no credit. Draft wording for the owner.
export const deletionCredit = (giftCard, store) => {
  const goes = giftCard > 0
    ? `We'll email you a gift card for ${dollars(giftCard)} of your credit.`
    : "";
  const rest = goes ? `The other ${dollars(store)} will be deleted with ` +
    "your account." : `${dollars(store)} of your credit will be deleted ` +
    "with your account.";

  return [goes, store > 0 ? rest : ""].filter(Boolean).join(" ");
};
