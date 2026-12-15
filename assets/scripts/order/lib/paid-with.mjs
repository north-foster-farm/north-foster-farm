// How a payment was made, as a customer reads it, the one copy the
// order page's thank-you card and the account page share (#1029, step
// 2; #732, credit and family orders read "paid with Card"): "Visa
// ending 4242", "Apple Pay", "Venmo", "Credit".

const NAMED = {
  applepay: "Apple Pay", googlepay: "Google Pay", cashapp: "Cash App Pay",
  venmo: "Venmo",
};

// The account's balances and a family order (#514), which took no
// card: each names itself, never a card. Both kinds of balance read
// "Credit" (2026-12-15: "Gift card" and "Store credit").
const NO_CARD = {
  giftcard: "Credit", credit: "Credit", family: "Nothing to pay",
};

export const paidWith = (payment) => {
  const p = payment || {};
  const named = NAMED[p.method] || NO_CARD[p.via] || NO_CARD[p.method];

  if (named) return named;

  const brand = String(p.brand || "card").toLowerCase()
    .replace(/_/g, " ")
    .replace(/\b\w/g, (ch) => ch.toUpperCase());

  return p.last4 ? `${brand} ending ${p.last4}` : brand;
};

// Where each payment stands in the line: store credit, then gift card
// money, then the money, as the balances came off first.
const RANK = { credit: 0, giftcard: 1 };
const rankOf = (p) => RANK[(p || {}).via] ?? 2;

// "Credit, then Visa ending 4242": every payment an order took, in the
// form the account page joins them, both kinds of credit named once.
// Draft copy for the owner.
export const paidWithLine = (payments) => [...(payments || [])]
  .sort((a, b) => rankOf(a) - rankOf(b)).map(paidWith)
  .filter((name, i, names) => name !== "Credit" || names.indexOf(name) === i)
  .join(", then ");
