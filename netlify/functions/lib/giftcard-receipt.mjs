// A gift card's numbered receipt (#1029, docs/gift-cards.md, "What
// goes out"), on the customer's packing slip's page (James,
// 2026-12-16: the receipt "should match" the slips), drawn from the
// slip's own parts (lib/slip-parts.mjs): its header and footer, a
// PAID badge, the card and its sale in two columns, the card as the
// one item, and the totals. It carries the receipt number, the card's
// number, its value, the date and state of the sale, how it was paid,
// and the no-expiry line, and it names nobody. Every sale gets one,
// which covers Rhode Island's rule for cards over $50.

import terms from "../../../data/delivery.json" with { type: "json" };
import { dollars } from "../../../assets/scripts/order/lib/totals.mjs";
import { NO_EXPIRY } from "./giftcard-mail.mjs";
import { pdf, wrap } from "./pdf.mjs";
import {
  ALLER, GREEN, INK, ITEM_WIDTH, M, MUTED, RIGHT, badge, column, itemRow,
  ledger, slipHead, tableHead,
} from "./slip-parts.mjs";

const STATES = { RI: "Rhode Island" };

// "October 6, 2026", on the farm's clock.
const saleDay = (iso) => new Intl.DateTimeFormat("en-US", {
  timeZone: terms.timeZone, month: "long", day: "numeric", year: "numeric",
}).format(new Date(iso));

const titled = (word) => String(word || "").charAt(0).toUpperCase()
  + String(word || "").slice(1).toLowerCase();

// How the sale was paid, in a word or a card's brand and last four.
export const paidBy = (payment) => {
  const p = payment || {};

  if (p.brand && p.last4) return `${titled(p.brand)} ending in ${p.last4}`;
  if (p.via === "venmo") return "Venmo";

  return p.method === "cash" || p.method === "check" ? titled(p.method)
    : "Card";
};

// The card and its sale, side by side. -> the y below the taller.
const details = (doc, card, top) => Math.max(
  column(doc, [M, top, 220], "Gift card", [
    [`No. ${card.number}`, true], [`Value: ${dollars(card.amount)}`],
  ]),
  column(doc, [M + 260, top, RIGHT - M - 260], "Sale", [
    [`Sold ${saleDay(card.soldAt)}`, true],
    [`State of sale: ${STATES[card.state] || card.state}`],
  ]),
);

// The card as the table's one item. -> the y below it.
const item = (doc, card, top) => {
  const value = dollars(card.amount);

  tableHead(doc, top);

  return itemRow(doc, top + 33, {
    qty: "1", price: value, amount: value,
    rows: wrap(`Gift card No. ${card.number}`, ITEM_WIDTH, {
      ...ALLER, size: 11,
    }),
  });
};

// What was owed, what was paid and how. -> the y below it.
const totals = (doc, card, top) => {
  const at = { y: top };
  const { row, gap } = ledger(doc, at);
  const value = dollars(card.amount);

  row("Subtotal", value);
  gap();
  row("Total", value, true);
  row(`Paid by ${paidBy(card.payment)}`, `-${value}`);
  gap();
  row("Due", dollars(0), true);

  return at.y;
};

// One card's receipt, on a page of its own. -> the PDF's bytes.
export const receiptPdf = (card) => {
  const doc = pdf({ title: `Receipt ${card.receipt}` });

  slipHead(doc, "Receipt", card.receipt);
  doc.text("Gift card receipt", M, 146, {
    ...ALLER, size: 24, bold: true, color: GREEN,
  });
  badge(doc, { word: "PAID", solid: true }, [RIGHT - 150, 118, 150, 40]);
  doc.text(`Paid by ${paidBy(card.payment)}. Thank you!`, M, 178, {
    ...ALLER, size: 12, color: INK,
  });

  let y = totals(doc, card, item(doc, card, details(doc, card, 208) + 14))
    + 20;

  for (const line of wrap(NO_EXPIRY, RIGHT - M, { ...ALLER, size: 10 })) {
    doc.text(line, M, y, { ...ALLER, size: 10, color: MUTED });
    y += 14;
  }

  return doc.bytes();
};

// The receipt as an email attachment.
export const receiptAttachment = (card) => ({
  filename: `receipt-${card.receipt}.pdf`, contentType: "application/pdf",
  content: receiptPdf(card).toString("base64"),
});
