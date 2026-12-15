// What an account's balances pay of an order (#1029, step 2): store
// credit and gift card money, each only when the customer chose it
// (`use`). Nothing applies by itself. Money is integer cents.
//
// Store credit comes off first, so the value that expires goes
// first, and it covers the products after discounts, never a fee
// (Square carries it as an order discount, which reaches the items
// alone). Gift card money then covers what is left of the products,
// then the fees, and the order never owes less than nothing.

// A held balance as a count of cents: anything else is none.
const cents = (value) => Math.max(0, Math.floor(Number(value) || 0));

// `products` is the items after discounts, `fees` the delivery fee
// and the outside-area fee together. -> { credit, giftCard, fee }:
// what each balance pays, and the part of the gift card money that
// went to the fees.
export const balancesUsed = ({ products, fees, credit, giftCard, use }) => {
  const chose = use || {};
  const byCredit = chose.credit === true
    ? Math.min(cents(credit), Math.max(0, products)) : 0;
  const rest = Math.max(0, products) - byCredit;
  const byGift = chose.giftCard === true
    ? Math.min(cents(giftCard), rest + fees) : 0;

  return { credit: byCredit, giftCard: byGift,
    fee: Math.max(0, byGift - rest) };
};

// A day written out in the farm's zone, as the pages and the emails
// give an expiry: "December 31, 2026".
export const writtenDate = (iso, timeZone) => new Intl.DateTimeFormat(
  "en-US", { month: "long", day: "numeric", year: "numeric", timeZone }
).format(new Date(iso));

// The totals' fields for what the balances paid, each only when above
// zero, so an order that used none reads as it always has.
export const balanceFields = (used) => ({
  ...(used.credit > 0 ? { credit: used.credit } : {}),
  ...(used.giftCard > 0 ? { giftCard: used.giftCard } : {}),
  ...(used.fee > 0 ? { giftCardFee: used.fee } : {}),
});
