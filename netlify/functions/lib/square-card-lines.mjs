// An order with gift cards in it, as Square gets it (#1029, step 4;
// docs/gift-cards.md, "Buying a card"). Each card is a custom line of
// its own, "Gift card No. 2026-002", untaxed and outside every
// discount. Square applies an order-scope discount to every line, so
// on such an order each discount is split across the product lines
// instead: line-item discounts, each applied to one product line and
// no more than is left of it, which sum to the discount the site
// works out. A product-only order keeps its order-scope discounts.

import { isGiftLine } from "../../../assets/scripts/order/lib/gift-lines.mjs";

// What Square reads on a card's line.
export const CARD_NOTE = "Sold in Rhode Island. No expiration.";

const money = (amount) => ({ amount, currency: "USD" });

// Whether the order sells a gift card.
export const sellsCards = (order) => (order.lines || []).some(isGiftLine);

// A built line item with the card's note, for a card line.
export const withCardNote = (item, line) =>
  (isGiftLine(line) ? { ...item, note: CARD_NOTE } : item);

// What each line has left to discount, in cents: a product's value
// less the line-item discounts already applied to it, a card's none.
const roomOf = (order, built) => {
  const amounts = new Map((built.discounts || [])
    .filter((d) => d.uid).map((d) => [d.uid, d.amount_money.amount]));

  return order.lines.map((line, i) => (isGiftLine(line) ? 0
    : Math.round(line.lineTotal * 100) - (built.line_items[i]
      .applied_discounts || [])
      .reduce((s, a) => s + (amounts.get(a.discount_uid) || 0), 0)));
};

// One order-scope discount as pieces on the lines with room, in order.
// -> [{ line, amount }]
const piecesOf = (amount, room) => {
  const pieces = [];
  let owed = amount;

  room.forEach((left, line) => {
    const take = Math.min(owed, left);

    if (take > 0) pieces.push({ line, amount: take });
    owed -= take;
  });

  return pieces;
};

// The built order with every order-scope discount split across its
// product lines, when it sells a card. -> the order to send
export const scopeToProducts = (order, built) => {
  if (!sellsCards(order) || !(built.discounts || []).length) return built;

  const room = roomOf(order, built);
  const applied = order.lines.map(() => []);
  const discounts = [];

  built.discounts.forEach((d, n) => {
    if (d.scope === "LINE_ITEM") {
      discounts.push(d);

      return;
    }
    for (const [k, piece] of piecesOf(d.amount_money.amount, room)
      .entries()) {
      const uid = `discount-${n}-${k}`;

      discounts.push({
        uid, name: d.name, amount_money: money(piece.amount),
        scope: "LINE_ITEM",
      });
      applied[piece.line].push({ discount_uid: uid });
      room[piece.line] -= piece.amount;
    }
  });

  return {
    ...built,
    discounts,
    line_items: built.line_items.map((item, i) => (applied[i].length
      ? { ...item, applied_discounts: [...item.applied_discounts || [],
        ...applied[i]] }
      : item)),
  };
};
