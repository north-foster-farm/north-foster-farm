// A gift card's numbered receipt (#1029, docs/gift-cards.md, "What
// goes out"), drawn with the packing slips' writer (lib/pdf.mjs) in
// their look: the receipt number, the card's number, its value, the
// date and state of the sale, how it was paid, and the no-expiry line.
// Every sale gets one, which covers Rhode Island's rule for cards over
// $50.

import terms from "../../../data/delivery.json" with { type: "json" };
import { dollars } from "../../../assets/scripts/order/lib/totals.mjs";
import { company } from "./company.mjs";
import { NO_EXPIRY } from "./giftcard-mail.mjs";
import { LETTER, pdf, wrap } from "./pdf.mjs";
import { wordmark } from "./slip-assets.mjs";

const GREEN = "#186243";
const INK = "#212529";
const MUTED = "#5e5e5f";
const ALLER = { font: "aller" };
const LEFT = 72;
const WIDTH = LETTER.width - LEFT * 2;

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

// The receipt's rows, label and value.
const rowsOf = (card) => [
  ["Receipt number", card.receipt],
  ["Gift card number", card.number],
  ["Value", dollars(card.amount)],
  ["Date of sale", saleDay(card.soldAt)],
  ["State of sale", STATES[card.state] || card.state],
  ["Paid by", paidBy(card.payment)],
];

// One card's receipt, on a page of its own. -> the PDF's bytes.
export const receiptPdf = (card) => {
  const doc = pdf({ title: `Receipt ${card.receipt}` });
  let top = 72;

  doc.page();
  doc.art(wordmark, LEFT, top, { height: 14, color: GREEN });
  top += 48;
  doc.text("Gift card receipt", LEFT, top, {
    ...ALLER, size: 20, bold: true, color: GREEN,
  });
  top += 36;
  for (const [name, value] of rowsOf(card)) {
    doc.text(name, LEFT, top, { ...ALLER, size: 11, color: MUTED });
    doc.text(value, LEFT + 160, top, { ...ALLER, size: 11, bold: true,
      color: INK });
    top += 22;
  }
  top += 14;
  for (const line of wrap(NO_EXPIRY, WIDTH, { size: 11, ...ALLER })) {
    doc.text(line, LEFT, top, { ...ALLER, size: 11, color: INK });
    top += 16;
  }
  top += 20;
  doc.text(`${company.name}, ${company.address.street}, ${
    company.address.city}, ${company.address.state} ${company.address.zip}`,
  LEFT, top, { ...ALLER, size: 9, color: MUTED });

  return doc.bytes();
};

// The receipt as an email attachment.
export const receiptAttachment = (card) => ({
  filename: `receipt-${card.receipt}.pdf`, contentType: "application/pdf",
  content: receiptPdf(card).toString("base64"),
});
