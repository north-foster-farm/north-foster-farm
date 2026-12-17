// A gift card in the cart (#1029, docs/gift-cards.md, "Buying a
// card"): the line the page posts, checked by the dialog's rules, and
// the line an order keeps. One source for the page's dialog and the
// server's gate.
//
// The page posts { giftCard: { amount, by, to, email, message, on } },
// `amount` in whole dollars. The order keeps { giftCard: { amount, by,
// to, email, message, on }, card, name, label, qty, unitPrice,
// lineTotal }, `amount` in cents, `on` the send day (today when none
// was chosen), and `card` the card's number once one is held for it.

import {
  MESSAGE_BROKEN, MESSAGE_LINKED, linked, multiline, plainMessage,
  plainText, recipientError,
} from "./gift-plain.mjs";
import { addDays, label, today } from "./zoned.mjs";
import { fieldError } from "../../utils/field-errors.mjs";
import { receivedEmail } from "../../utils/email.js";

export const BY = ["email", "print"];
export const MESSAGE_MAX = 300;
export const CARDS_MAX = 20;
// How a card sent anonymously names its giver (#1029, step 4).
export const ANONYMOUS = "an anonymous gifter";
const NAME_MAX = 100;

const DAY = /^\d{4}-\d{2}-\d{2}$/;

// Typed text in its plain form, trimmed (criterion 22).
const trimmed = (value, max) => (typeof value === "string"
  ? plainText(value).trim().slice(0, max) : "");

// Whether `raw` is a card line rather than an item.
export const isGiftLine = (raw) => !!raw && typeof raw === "object"
  && !!raw.giftCard && typeof raw.giftCard === "object";

// The same day a year on: "2026-10-06" -> "2027-10-06".
const yearOn = (day) => `${Number(day.slice(0, 4)) + 1}${day.slice(4)}`;

// Whether `day` is a real date: it survives a round trip.
const realDay = (day) => DAY.test(day) && addDays(day, 0) === day;

// The send day, or an error: none given is today, else a day from
// today to a year on.
const sendDay = (on, now, timeZone) => {
  const first = today(now, timeZone);

  if (on === undefined || on === null || on === "") return { on: first };

  const day = String(on);

  if (!realDay(day) || day < first || day > yearOn(first)) {
    return { error: "Choose a send day from today to a year from today." };
  }

  return { on: day };
};

// Dollars as posted, whole and within the caps: a number, or a string
// of digits alone. -> cents, or null.
const centsOf = (amount, caps) => {
  const n = typeof amount === "string" && /^\d{1,6}$/.test(amount)
    ? Number(amount) : amount;

  return Number.isInteger(n) && n >= caps.min && n <= caps.max
    ? n * 100 : null;
};

const amountError = (caps) =>
  `Enter a whole-dollar amount from $${caps.min} to $${caps.max}.`;

// A refusal of the field `field`: amount, by, to, email, on, message.
const refused = (field, error) => ({ field, error });

// The checks that differ by how the card travels. -> { error, field }
// or the fields they settle.
// With no address typed the card goes to its buyer, whose address the
// order's checks put on the line (toBuyer, James, 2026-12-16).
const byEmail = (card, now, timeZone) => {
  const blank = !trimmed(card.email, 254);
  const email = blank ? "" : receivedEmail(card.email);

  if (!blank && !email) {
    return refused("email", fieldError("email", card.email));
  }

  const day = sendDay(card.on, now, timeZone);

  return day.error ? refused("on", day.error) : { email, on: day.on };
};

const travel = (card, now, timeZone) => {
  if (!BY.includes(card.by)) {
    return refused("by", "Choose whether to email the card or print it.");
  }
  // A card may name nobody (James, 2026-12-16): its buyer hands it
  // on, printed or emailed.
  const named = trimmed(card.to, NAME_MAX)
    ? recipientError(plainText(card.to)) : "";

  if (named) return refused("to", named);

  return card.by === "email" ? byEmail(card, now, timeZone)
    : { email: null, on: null };
};

// The message as kept, or its refusal.
const messageOf = (card) => {
  const message = typeof card.message === "string"
    ? plainMessage(card.message) : "";

  if (multiline(message, { message: true })) {
    return refused("message", MESSAGE_BROKEN);
  }

  if (message.length > MESSAGE_MAX) {
    return refused("message", `Keep the message to ${MESSAGE_MAX} ` +
      "characters or fewer.");
  }

  return linked(message) ? refused("message", MESSAGE_LINKED) : { message };
};

// One card as the page posts it, checked: a card and nothing else.
// -> { line } or { error, field }.
export const readGiftLine = (raw, { now, timeZone, caps }) => {
  const card = raw.giftCard;

  if (raw.sku !== undefined) {
    return refused("by", "Add each gift card to the cart on its own.");
  }

  const cents = centsOf(card.amount, caps);

  if (cents === null) return refused("amount", amountError(caps));

  const { message, ...said } = messageOf(card);

  if (said.error) return said;

  const way = travel(card, now, timeZone);

  if (way.error) return way;

  const to = trimmed(card.to, NAME_MAX);

  // Sent anonymously, the card names no giver; nothing else changes.
  return { line: giftLine({
    amount: cents, ...(card.anonymous === true ? { anonymous: true } : {}),
    by: card.by, to, email: way.email, message, on: way.on,
  }) };
};

// The line an order keeps for a card, numbered or not yet.
export const giftLine = (giftCard, card = null) => {
  const name = card ? `Gift card No. ${card}` : "Gift card";

  return {
    giftCard, card, name, label: name, qty: 1,
    unitPrice: giftCard.amount / 100, lineTotal: giftCard.amount / 100,
  };
};

// Every card line of a posted order, checked. Without `caps` none is
// taken: only the order page sells cards. -> { cards, total, error }
export const readGiftLines = (lines, { now, timeZone, caps }) => {
  const posted = (Array.isArray(lines) ? lines : []).filter(isGiftLine);
  const cards = [];

  if (posted.length && !caps) {
    return { cards, total: 0, error: "Buy a gift card on the order page." };
  }
  if (posted.length > CARDS_MAX) {
    return { cards, total: 0,
      error: `An order holds up to ${CARDS_MAX} gift cards.` };
  }
  for (const raw of posted) {
    const read = readGiftLine(raw, { now, timeZone, caps });

    if (read.error) return { cards: [], total: 0, error: read.error };
    cards.push(read.line);
  }

  return { cards, total: totalOf(cards), error: null };
};

// What the cards of `lines` come to, in cents.
export const totalOf = (lines) => (lines || []).filter(isGiftLine)
  .reduce((sum, line) => sum + line.giftCard.amount, 0);

// The card lines with every emailed card addressed: one with no
// address goes to its buyer, at `email` (James, 2026-12-16).
export const toBuyer = (lines, email) => lines.map((line) => (
  line.giftCard.by === "email" && !line.giftCard.email
    ? { ...line, giftCard: { ...line.giftCard, email } } : line));

// Whether an order of `lines` holds cards and nothing to hand over:
// only cards, each by email.
export const emailOnly = (lines) => {
  const all = lines || [];

  return all.length > 0 && all.every((line) => isGiftLine(line)
    && line.giftCard.by === "email");
};

// What stands in for Pickup or delivery on an order of emailed cards
// alone.
export const NO_PICKUP = {
  one: "All items in your cart will be sent by email.",
  more: "All items in your cart will be sent by email.",
};

export const noPickup = (lines) =>
  ((lines || []).filter(isGiftLine).length > 1 ? NO_PICKUP.more
    : NO_PICKUP.one);

// The same fact in the order's emails, in the page's words but for the
// cart, which an email has none of (James, 2026-12-16: consistent
// wording. This said "Your gift card goes by email, so there's nothing
// to pick up.").
export const BY_EMAIL = {
  one: "All items in your order will be sent by email.",
  more: "All items in your order will be sent by email.",
};

export const goesByEmail = (lines) =>
  ((lines || []).filter(isGiftLine).length > 1 ? BY_EMAIL.more
    : BY_EMAIL.one);

// A send day half a year or more ahead is written with its year, as is
// one in another year.
const YEAR_AFTER_DAYS = 180;
const DAY_MS = 86_400_000;

// "Friday, October 9", or "Friday, January 8, 2027". `day` is today.
const sendLabel = (on, day) => {
  const ahead = (Date.parse(on) - Date.parse(day)) / DAY_MS;

  return on.slice(0, 4) !== day.slice(0, 4) || ahead >= YEAR_AFTER_DAYS
    ? `${label(on)}, ${on.slice(0, 4)}` : label(on);
};

// Whom an emailed card goes to: "Robin Example (robin@example.com)",
// the address alone for a card that names nobody, and "you" before
// the order's checks have put the buyer's address on it.
export const cardWhom = ({ to, email }) => {
  if (to && email) return `${to} (${email})`;

  return email || (to ? `you, for ${to}` : "you");
};

// Where a card goes, in words: "to Robin Example (robin@example.com)
// by email today", "... by email on Friday, October 9", "printed for
// Sam Example", or "printed" for a printed card that names nobody.
// `day` is the day the words are read from. A card
// `held` by its inbox's count (criterion 32) goes after the farm's
// check, never "today".
export const cardWhere = (giftCard, day, held = false) => {
  const from = giftCard.anonymous ? `, from ${ANONYMOUS}` : "";

  if (giftCard.by !== "email") {
    return `printed${giftCard.to ? ` for ${giftCard.to}` : ""}${from}`;
  }
  if (held) {
    return `to ${cardWhom(giftCard)}${from}, which we'll ` +
      "send by email after a quick check";
  }

  const when = giftCard.on && giftCard.on !== day
    ? `on ${sendLabel(giftCard.on, day)}` : "today";

  return `to ${cardWhom(giftCard)} by email ${when}${from}`;
};

// The order's card lines as a change of its items sends them, in the
// form they are stored. -> the lines
export const giftLinesOf = (lines) => (lines || []).filter(isGiftLine);

// A line sent back from the account may carry when its card's email
// went (`sentAt`), which the order never stores.
const unsent = (giftCard) => {
  const stored = { ...giftCard };

  delete stored.sentAt;

  return stored;
};

const sameLine = (a, b) => a.card === b.card
  && JSON.stringify(a.giftCard) === JSON.stringify(unsent(b.giftCard));

// Why a change of a paid order's items is refused for its cards, or
// null: each card line must come back as the order holds it. Draft.
export const cardChange = (stored, posted) => {
  const was = giftLinesOf(stored);
  const now = giftLinesOf(posted);

  return was.length === now.length
    && was.every((line, i) => sameLine(line, now[i])) ? null
    : "Gift cards on an order can't be changed. Call or email us for " +
      "help with one.";
};
