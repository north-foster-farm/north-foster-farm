// A gift card as a PDF (#1029, the copy deck's B1), drawn with the
// packing slips' writer (lib/pdf.mjs). One card on a page of its own,
// attached to the email that carries its code: the certificate the
// farm issued by hand as No. 2026-001, redrawn (James, 2026-12-16:
// "I want that to be how all the gift cards that we mail and print
// look"), over what its holder needs to use it. Or a sheet of blank
// cards for a market, eight to a page, to print and cut along the
// lines, still in the slips' look: the wordmark, Aller and the brand
// green.

import { dollars } from "../../../assets/scripts/order/lib/totals.mjs";
import { company } from "./company.mjs";
import { cardBalance, shownCode } from "./giftcard-records.mjs";
import {
  NO_EXPIRY, giverOf, redeemUrl, shortSite,
} from "./giftcard-mail.mjs";
import { signature } from "./card-assets.mjs";
import { LETTER, pdf, wrap } from "./pdf.mjs";
import { qrArt } from "./qr.mjs";
import { mark, wordmark } from "./slip-assets.mjs";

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

// --- The one card: certificate No. 2026-001, redrawn ------------------
//
// The certificate was one picture, 2470 by 1008 pixels. Each part is
// placed by where its ink sat in that picture, so the page matches it:
// `px` below are its pixels. The type is Montserrat, SemiBold and
// Black Italic, sized by its capitals' height in the picture and
// letter-spaced to each line's width there.

const CERT = {
  x: 54, top: 54, width: LETTER.width - 108, px: 2470, rows: 1008,
};
const PT = CERT.width / CERT.px;
const pt = (px) => px * PT;
const across = (px) => CERT.x + pt(px);
const down = (px) => CERT.top + pt(px);

// The certificate's green, its hairline border and the rule its
// signature sits on, as sampled from the picture.
const CERT_GREEN = "#1f7b54";
const HAIR = "#56615d";
const SIGN_RULE = "#bec2c1";
const SEMIBOLD = { font: "montserrat" };
const BLACK_ITALIC = { font: "montserrat-black-italic" };

// The one term the site has for the thing; the certificate of 2026
// said "GIFT CERTIFICATE".
const HEADING = "GIFT CARD";

// The owner's signature, when the repository holds it
// (bin/card-assets.mjs): the card is whole without it.
const SIGNED = signature ? Buffer.from(signature, "base64") : null;

// The farm's side: the hen in its arc, the wordmark and the address.
const farmSide = (doc) => {
  doc.art(mark, across(377), down(139), {
    height: pt(470), color: CERT_GREEN,
  });
  doc.art(wordmark, across(200), down(670), {
    height: pt(62), color: CERT_GREEN,
  });
  doc.text(company.email.split("@")[1].toUpperCase(), across(615.5),
    down(804), { ...SEMIBOLD, size: 7.87, track: 0.44, align: "center" });
};

// The card's side: what it is, what it is worth, the signature's
// rule and the card's number.
const cardSide = (doc, card) => {
  doc.text(HEADING, across(1834), down(316), {
    ...BLACK_ITALIC, size: 18.66, track: 0.29, align: "center",
  });
  doc.text("REDEEMABLE FOR:", across(1832), down(494), {
    ...SEMIBOLD, size: 10.2, track: 0.88, align: "center",
  });
  doc.text(dollars(cardBalance(card)), across(1832), down(600), {
    ...BLACK_ITALIC, size: 17.2, align: "center", color: CERT_GREEN,
  });
  doc.line(across(1337), down(820), across(2331), down(820), {
    width: 0.3, color: SIGN_RULE,
  });
  if (SIGNED) doc.image(SIGNED, across(1540), down(725), { width: pt(590) });
  doc.text(`NO. ${card.number}`, across(2391), down(933), {
    ...SEMIBOLD, size: 7.29, track: 0.89, align: "right",
    color: CERT_GREEN,
  });
};

// The certificate at the top of the page, inside its hairline border.
const certificate = (doc, card) => {
  doc.rect(across(35), down(34), pt(2398), pt(938), {
    stroke: 0.25, color: HAIR,
  });
  farmSide(doc);
  cardSide(doc, card);
};

// Under it, what the holder needs, in a panel joined to the
// certificate so one cut takes both and the code goes with the card
// (James, 2026-12-16: whoever gets it cuts it out): who it is for,
// the message, the code, where to add it, a QR that goes there, and
// the no-expiry line.
const QR_SIDE = 96;
const INSET = 18;

// Who the card is for and its message. -> the y below them.
const greeting = (doc, face, { left, top, width }) => {
  let at = top;

  if (face.name) {
    doc.text(face.name, left, at, { ...ALLER, size: 14, color: INK });
    at += 20;
  }
  if (!face.message) return at;

  return lines(doc, face.message, {
    x: left, top: at, width, gap: 15, size: 11, rows: 4, ...ALLER,
    bold: true, color: INK,
  });
};

const holderPart = (doc, { card, code, site }) => {
  const edge = down(972);
  const left = across(35) + INSET;
  const right = across(2433) - INSET;
  const width = right - left - QR_SIDE - 24;
  const top = edge + 32;
  let at = greeting(doc, faceOf(card), { left, top, width }) + 12;

  doc.art(qrArt(redeemUrl(site, code)), right - QR_SIDE, edge + INSET, {
    height: QR_SIDE,
  });
  doc.text("Gift card code", left, at, { ...ALLER, size: 9, color: MUTED });
  doc.text(shownCode(code), left, at + 22, {
    size: 19, bold: true, color: INK,
  });
  at = lines(doc, `Add it to your account at ${shortSite(site)}/gift-cards/` +
    "redeem, or scan the QR code.", {
    x: left, top: at + 44, width, gap: 14, size: 10.5, rows: 2, ...ALLER,
    color: INK,
  });
  at = lines(doc, NO_EXPIRY, {
    x: left, top: Math.max(at, edge + INSET + QR_SIDE + 8) + 8,
    width: right - left, gap: 12, size: 9, rows: 2, ...ALLER, color: MUTED,
  });
  doc.rect(across(35), edge, pt(2398), at - edge + 4, {
    stroke: 0.25, color: HAIR,
  });
};

// One card on its own page, for the email that carries its code.
// -> the PDF's bytes.
export const cardPdf = (card, code, { site }) => {
  const doc = pdf({ title: `Gift card No. ${card.number}` });

  doc.page();
  certificate(doc, card);
  holderPart(doc, { card, code, site });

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
