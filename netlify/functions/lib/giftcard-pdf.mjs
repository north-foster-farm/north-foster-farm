// A gift card as a PDF (#1029, the copy deck's B1), drawn with the
// packing slips' writer (lib/pdf.mjs) in their look: the hen's
// wordmark, Aller and the brand green. One card attached to the email
// that carries its code, or a sheet of blank cards for a market,
// eight to a page, to print and cut along the lines.

import { dollars } from "../../../assets/scripts/order/lib/totals.mjs";
import { company } from "./company.mjs";
import { cardBalance, shownCode } from "./giftcard-records.mjs";
import {
  NO_EXPIRY, giverOf, redeemUrl, shortSite,
} from "./giftcard-mail.mjs";
import { LETTER, pdf, wrap } from "./pdf.mjs";
import { qrArt } from "./qr.mjs";
import { wordmark } from "./slip-assets.mjs";

const GREEN = "#186243";
const INK = "#212529";
const MUTED = "#5e5e5f";
const RULE = "#c5d6cc";
const ALLER = { font: "aller" };

// A card on the sheet, in points: four inches by two and a half.
const CARD = { w: 288, h: 180 };
const COLUMNS = 2;
const ROWS = 4;
const PAD = 14;
const QR = 64;

// Each line of `text` wrapped to `width`, from `top`, `gap` apart.
// -> the top after it.
const lines = (doc, text, { x, top, width, gap, size, rows, ...face }) => {
  let at = top;

  for (const line of wrap(text, width, { size, rows, ...face })) {
    doc.text(line, x, at, { size, ...face });
    at += gap;
  }

  return at;
};

// What a sold card with no message says in its place, and who it is
// from when anyone is named. Draft.
const received = (card) => {
  const giver = giverOf(card);

  return `You've received a ${company.name} gift card${
    giver ? ` from ${giver}` : ""}.`;
};

// A sold card's message, an anonymous one's under its giver, or the
// words in place of none.
const messageOf = (card) => {
  if (!card.message) return received(card);

  return card.anonymous ? `From ${giverOf(card)}: ${card.message}`
    : card.message;
};

// What a card says of its value and who it is for: a sold card's own,
// a blank card's lines to write on.
const faceOf = (card) => ({
  value: card.status === "blank" ? "Value: $________"
    : dollars(cardBalance(card)),
  name: card.status === "blank" ? "For: ____________________"
    : (card.recipient && card.recipient.name
      ? `For: ${card.recipient.name}` : ""),
  message: card.status === "blank" ? "" : messageOf(card),
});

// One card, its top left at (x, top), `k` times the sheet's size.
const drawCard = (doc, { card, code, site }, { x, top, k }) => {
  const s = (n) => n * k;
  const left = x + s(PAD);
  const width = s(CARD.w - PAD * 3 - QR);
  const face = faceOf(card);

  doc.rect(x, top, s(CARD.w), s(CARD.h), { stroke: 0.5, color: RULE });
  doc.art(wordmark, left, top + s(PAD), { height: s(7), color: GREEN });
  doc.text("Gift card", left, top + s(38), {
    ...ALLER, size: s(13), bold: true, color: GREEN,
  });
  doc.text(face.value, left, top + s(58), {
    ...ALLER, size: s(face.value.startsWith("$") ? 18 : 10), bold: true,
    color: INK,
  });

  let at = top + s(74);

  if (face.name) {
    at = lines(doc, face.name, {
      x: left, top: at, width, gap: s(11), size: s(9), rows: 1, ...ALLER,
      color: INK,
    });
  }
  if (face.message) {
    lines(doc, face.message, {
      x: left, top: at, width, gap: s(9), size: s(7.5), rows: 2, ...ALLER,
      bold: true, color: INK,
    });
  }
  doc.text("Gift card code", left, top + s(112), {
    ...ALLER, size: s(7), color: MUTED,
  });
  doc.text(shownCode(code), left, top + s(125), {
    size: s(11), bold: true, color: INK,
  });
  doc.art(qrArt(redeemUrl(site, code)), x + s(CARD.w - PAD - QR),
    top + s(PAD + 30), { height: s(QR) });
  lines(doc, `Add it to your account at ${shortSite(site)}/gift-cards/` +
    "redeem, or scan the QR code.", {
    x: left, top: top + s(137), width: s(CARD.w - PAD * 2), gap: s(7.5),
    size: s(6.5), rows: 2, ...ALLER, color: INK,
  });
  lines(doc, NO_EXPIRY, {
    x: left, top: top + s(155), width: s(CARD.w - PAD * 2), gap: s(7),
    size: s(5.5), rows: 2, ...ALLER, color: MUTED,
  });
  doc.text(`Card number: ${card.number}`, x + s(CARD.w - PAD),
    top + s(PAD + 6), { ...ALLER, size: s(7), color: MUTED, align: "right" });
};

// One card on its own page, twice the sheet's size, for the email
// that carries its code. -> the PDF's bytes.
export const cardPdf = (card, code, { site }) => {
  const doc = pdf({ title: `Gift card No. ${card.number}` });
  const k = 1.75;

  doc.page();
  drawCard(doc, { card, code, site }, {
    x: (LETTER.width - CARD.w * k) / 2, top: 72, k,
  });

  return doc.bytes();
};

// Blank cards for a market, eight to a page in order, each with its
// own code. -> the PDF's bytes.
export const sheetPdf = (cards, codes, { site }) => {
  const doc = pdf({ title: "Gift cards" });
  const x0 = (LETTER.width - CARD.w * COLUMNS) / 2;
  const top0 = (LETTER.height - CARD.h * ROWS) / 2;

  cards.forEach((card, i) => {
    const slot = i % (COLUMNS * ROWS);

    if (slot === 0) doc.page();
    drawCard(doc, { card, code: codes[i], site }, {
      x: x0 + (slot % COLUMNS) * CARD.w,
      top: top0 + Math.floor(slot / COLUMNS) * CARD.h, k: 1,
    });
  });

  return doc.bytes();
};
