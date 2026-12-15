// What an account's balances pay of an order (#1029, step 2): store
// credit and gift card money, each only when the customer chose it
// (`use`). Nothing applies by itself. Money is integer cents.
//
// The customer reads the two as one amount, "credit" (2026-12-15), and
// both cover the same things: the products after discounts, then the
// delivery fee, then the outside-area fee. Store credit comes off
// first, then gift card money, and the order never owes less than
// nothing. (2026-12-15: store credit covered the products alone.)

// A held balance as a count of cents: anything else is none.
const cents = (value) => Math.max(0, Math.floor(Number(value) || 0));

// `products` is the items after discounts, `fees` the delivery fee
// and the outside-area fee together. -> { credit, giftCard, fee,
// creditFee? }: what each kind pays, the part of the gift card money
// that went to the fees, and the part of the store credit that did,
// that last only when above zero.
export const balancesUsed = ({ products, fees, credit, giftCard, use }) => {
  const chose = use || {};
  const goods = Math.max(0, products);
  const byCredit = chose.credit === true
    ? Math.min(cents(credit), goods + fees) : 0;
  const creditFee = Math.max(0, byCredit - goods);
  const goodsLeft = goods - (byCredit - creditFee);
  const byGift = chose.giftCard === true
    ? Math.min(cents(giftCard), goods + fees - byCredit) : 0;

  return { credit: byCredit, giftCard: byGift,
    fee: Math.max(0, byGift - goodsLeft),
    ...(creditFee > 0 ? { creditFee } : {}) };
};

// The totals' fields for what the balances paid, each only when above
// zero, so an order that used none reads as it always has.
export const balanceFields = (used) => ({
  ...(used.credit > 0 ? { credit: used.credit } : {}),
  ...(used.creditFee > 0 ? { creditFee: used.creditFee } : {}),
  ...(used.giftCard > 0 ? { giftCard: used.giftCard } : {}),
  ...(used.fee > 0 ? { giftCardFee: used.fee } : {}),
});
