// Size limits excepted on #791 (Rule exceptions log) until #1131.

// The gift card emails (#1029), in the form of lib/templates.mjs and
// from its blocks (lib/mail-kit.mjs). Every word is the copy deck's
// draft for James (A1 to A4; A4 for several cards is the site's own
// draft), shown in the staging library. A code appears once in each
// email that carries one, in the button's link and as
// XXXX-XXXX-XXXX-XXXX, and nowhere else.

import creditMail from "../../../data/emails/credit.json" with { type: "json" };
import { dollars } from "../../../assets/scripts/order/lib/totals.mjs";
import { ANONYMOUS } from "../../../assets/scripts/order/lib/gift-lines.mjs";
import { company } from "./company.mjs";
import { CAPS, cardBalance, shownCode } from "./giftcard-records.mjs";
import { kit } from "./mail-kit.mjs";
import { subjectOf, typed } from "./typed-text.mjs";
import "./templates.mjs";

const {
  p, pLinked, heading, button, list, mono, row, render,
  greetingName, greeting, contactUrl, customerFooter, quoted,
} = kit;

// The fixed sentence a card and its receipt carry, word for word.
export const NO_EXPIRY = "This gift card has no expiration date and " +
  "carries no fees. Any balance left after a purchase stays available for " +
  "later use.";

// Where the value sits on an account (the deck's call H): its credit,
// the one balance a customer reads (2026-12-15: "Your gift card
// balance" and "Use gift card balance").
const NO_EXPIRY_BALANCE = "Your credit has no expiration date and " +
  "carries no fees.";

// The page that adds a card, the code in the link's fragment, which
// never reaches the server's request log.
export const redeemUrl = (site, code) =>
  `${site}/gift-cards/redeem/#${shownCode(code)}`;

// The site's host, as a card prints it: "northfosterfarm.com".
export const shortSite = (site) => {
  try {
    return new URL(site).host;
  } catch {
    return "northfosterfarm.com";
  }
};

// Who a card is from: the buyer's full name, "an anonymous gifter"
// for a card sent anonymously, or "" when nobody is named. The one
// place a card's giver is named, so a card made anonymous later reads
// the same everywhere.
export const giverOf = (card) => {
  if (card.anonymous) return ANONYMOUS;

  return (card.buyer && card.buyer.name) || "";
};

// What a card with no message says in its place, around the redeem
// page's address. Draft.
const RECEIVED = [
  `You've received a ${company.name} gift card. Add it to your account at `,
  " with the code below.",
];

// The redeem page as an email writes it: "northfosterfarm.com/
// gift-cards/redeem".
const redeemShown = (site) => `${shortSite(site)}/gift-cards/redeem`;

export const receivedLine = (site) =>
  `${RECEIVED[0]}${redeemShown(site)}${RECEIVED[1]}`;

// The same line as a block, its address a link to the page (James,
// 2026-12-16: it was plain text).
const received = (site) => pLinked(RECEIVED[0], redeemShown(site),
  `${site}/gift-cards/redeem/`, RECEIVED[1]);

const capital = (s) => s.charAt(0).toUpperCase() + s.slice(1);

// The farm's own line beside a card's message, so a message that asks
// for anything is plainly not ours (#1029, step 4). Draft.
export const NEVER_ACTIVATED = `${company.name} gift cards never need ` +
  "activating and never expire.";

// A card's message, set apart as its giver's own words: on the line
// that names them, or, over several lines, each one marked as theirs.
const said = (giver, message) => {
  const whose = giver ? `${capital(giver)}'s message` : "The message";

  return message.includes("\n")
    ? [p(`${whose}, in their own words:`), quoted(message)]
    : [p(`${whose}: _**${message}**_`)];
};

// "Gift card code: XXXX-XXXX-XXXX-XXXX", the code bold and copyable.
const codeLine = (code) => {
  const shown = mono(shownCode(code));

  return {
    text: `Gift card code: ${shown.text}`,
    html: `<p>Gift card code: <strong>${shown.html}</strong></p>`,
  };
};

const details = (code, rows) => [
  heading("Gift card details"), codeLine(code), list(rows), p(NO_EXPIRY),
  p("Your gift card is attached as a PDF, to print or keep."),
];

// Whether a card goes to its own buyer, who left its address empty
// (James, 2026-12-16). Its email names no giver.
const toSelf = (card) => !!card.buyer && !!card.recipient
  && !!card.buyer.email && card.buyer.email === card.recipient.email;

// A1's opening: the recipient greeted as typed, and who the card of
// `value` is from.
const cardOpening = (card, giver, value) => [
  p(greeting(typed(greetingName(card.recipient && card.recipient.name)))),
  p(giver ? `Good news! ${capital(giver)} sent you a ${value} gift card ` +
    `to ${company.name}.` : `Good news! You have a ${value} gift card ` +
    `to ${company.name}.`),
];

// A1, to the recipient on the send day: from the buyer, by name when
// one was given.
export const giftCard = (card, code, { links = {} } = {}) => {
  const giver = toSelf(card) ? "" : typed(giverOf(card));
  const value = dollars(card.amount);
  const title = giver
    ? `${capital(giver)} sent you a gift card to ${company.name}`
    : `You have a gift card to ${company.name}`;
  const blocks = [
    ...cardOpening(card, giver, value),
    ...(card.message ? said(giver, typed(card.message))
      : [received(links.site)]),
    p(NEVER_ACTIVATED),
    button("Add this gift card to your account", redeemUrl(links.site, code)),
    p("Your email address is your account with us. Sign in any time with a " +
      "link we email you. There's no password."),
    p(`Once the card is added, it's credit on your account. ${
      creditMail.useCredit}`),
    ...details(code, [`Value: ${value}`, `Card number: ${card.number}`]),
    row([["Contact us", contactUrl(links)]]),
  ];

  return { subject: subjectOf(title), ...render(title, blocks, links) };
};

// A2, to the account a card was added to. `name` is who to greet: the
// account's record, or a name. `balance` is the account's
// credit after it, both kinds (2026-12-15: its gift card money).
export const giftCardAdded = ({ name, amount, number, balance }, {
  links = {},
} = {}) => {
  const title = "Your gift card is added";
  const first = greetingName(name);
  const added = `we added ${dollars(amount)} from gift card No. ${number} ` +
    "to your account.";
  const blocks = [
    p(first ? `${first}, ${added}` : `We${added.slice(2)}`),
    p(`**Your credit is now ${dollars(balance)}.**`),
    button("Start an order", links.order),
    p(creditMail.useCredit),
    p(NO_EXPIRY_BALANCE),
    customerFooter(links),
  ];

  return { subject: title, ...render(title, blocks, links) };
};

// A3, a lost card's new code.
export const giftCardReissued = (card, code, {
  links = {}, name = "",
} = {}) => {
  const value = dollars(cardBalance(card));
  const title = "Your gift card has a new code";
  const blocks = [
    p(greeting(typed(greetingName(name
      || (card.recipient && card.recipient.name))))),
    p(`Here's a new code for gift card No. ${card.number}.`),
    p("**The old code no longer works.**"),
    button("Add this gift card to your account", redeemUrl(links.site, code)),
    ...details(code, [`Balance: ${value}`, `Card number: ${card.number}`]),
    row([["Contact us", contactUrl(links)]]),
  ];

  return { subject: title, ...render(title, blocks, links) };
};

// Dollars with a thousands comma and cents only when there are any:
// "$1,234.56", "$600".
const amount = (cents) => `$${(cents / 100).toLocaleString("en-US", {
  minimumFractionDigits: cents % 100 ? 2 : 0, maximumFractionDigits: 2,
})}`;

// The page a code is added on, with no code in it: the several-cards
// email's one button.
const redeemPage = (site) => `${site}/gift-cards/redeem/`;

// One card of several: its code and value as text, no button of its
// own.
const pieceOf = ({ card, code }) => [
  heading(`Gift card No. ${card.number}`),
  codeLine(code),
  list([`Value: ${amount(cardBalance(card))}`,
    `Card number: ${card.number}`]),
];

// The one card: its button, code and value, in the deck's words.
const onlyCard = ({ card, code }, links) => [
  button("Add this gift card to an account", redeemUrl(links.site, code)),
  heading("Gift card details"),
  codeLine(code),
  list([`Value: ${dollars(cardBalance(card))}`,
    `Card number: ${card.number}`]),
];

// The cards a balance went on, with their codes, for A4 and its
// dropped form: one card in the deck's words, or several with one
// button and each code as text.
const cardsOf = (made, links) => {
  const one = made.length === 1;

  return [
    p(`You, or anyone you give ${one ? "the code" : "a code"} to, can add ` +
      "it to an account later. Keep this email until then."),
    ...(one ? onlyCard(made[0], links) : [
      button("Add a gift card to an account", redeemPage(links.site)),
      ...made.flatMap(pieceOf),
    ]),
    p(NO_EXPIRY),
    p(one ? "Your gift card is attached as a PDF, to print or keep."
      : "Your gift cards are attached as PDFs, to print or keep."),
    row([["Contact us", contactUrl(links)]]),
  ];
};

// Where A4's balance, `total` as shown, went: on one new card or on
// `count` of them.
const whereBalance = (count, total) => (count === 1
  ? `**a balance of ${total} is now on a new gift card, and its code ` +
    "is below.**"
  : `**a balance of ${total} is now on ${count} new gift cards, and ` +
    "their codes are below.** One card holds at most " +
    `${amount(CAPS.max * 100)}.`);

// A4, the part of an account's credit that came from gift cards, on
// new cards when the account is deleted, `made` [{ card, code }]: one
// card, or as many as it took at no more than one card's cap (draft
// wording: one button for the email, each code as text, amounts with a
// thousands comma), with the store credit that ended with it
// (`credit`, cents). The customer reads one balance, "credit"
// (2026-12-15: this said "gift card balance" and "store credit").
export const giftCardBalance = (made, {
  links = {}, name = "", credit = 0,
} = {}) => {
  const one = made.length === 1;
  const sum = made.reduce((s, m) => s + cardBalance(m.card), 0);
  const total = one ? dollars(sum) : amount(sum);
  const title = one ? "Your credit on a new gift card"
    : "Your credit on new gift cards";
  const blocks = [
    p(greeting(name)),
    p("We deleted your account, as you asked. The credit that came from " +
      `gift cards keeps its value: ${whereBalance(made.length, total)}`),
    ...(credit > 0
      ? [p(`The other ${one ? dollars(credit) : amount(credit)} of your ` +
        "credit ended with the account.")]
      : []),
    ...cardsOf(made, links),
  ];

  return { subject: title, ...render(title, blocks, links) };
};

// Why a dropped deletion could not finish, by what refused it
// (lib/forget.mjs WAIT, and "order" for a payment still settling), and
// when to ask again. Draft wording.
const KEPT_BECAUSE = {
  open: ["an order is in progress", "the order is done"],
  return: ["a return is in progress", "the return is settled"],
  checkout: ["a payment is still settling", "the payment has settled"],
  order: ["a payment is still settling", "the payment has settled"],
};

// A deletion the jobs dropped because something now refuses it (lib/
// giftcard-reissue.mjs dropDeletion, `wait`): the cards its balance
// went on, `made` [{ card, code }], as A4 carries them, and the account
// kept. Draft wording, the customer's one name for the money "credit"
// (2026-12-15: "Your gift card balance").
export const giftCardKept = (made, {
  links = {}, name = "", wait = "open",
} = {}) => {
  const [because, until] = KEPT_BECAUSE[wait] || KEPT_BECAUSE.open;
  const one = made.length === 1;
  const title = one ? "Your credit on a gift card"
    : "Your credit on gift cards";
  const blocks = [
    p(greeting(name)),
    p(`We couldn't delete your account because ${because}. The credit ` +
      `that came from gift cards is on the ${one ? "card" : "cards"} ` +
      `below. Your account is still here. You can ask again once ${
        until}.`),
    ...cardsOf(made, links),
  ];

  return { subject: title, ...render(title, blocks, links) };
};

// The one confirming email James's final message promises a customer
// whose deletion did not finish on its first try, when the account
// held no gift card money (#1044, choice H, the draft the open choice
// recommends).
export const accountDeleted = ({ links = {}, name = "" } = {}) => {
  const title = `Your ${company.name} account was deleted`;
  const blocks = [
    hi(firstName(name)),
    p("We deleted your account, as you asked. If you have questions, " +
      "get in touch."),
  ];

  return { subject: title, ...render(title, blocks, links) };
};
