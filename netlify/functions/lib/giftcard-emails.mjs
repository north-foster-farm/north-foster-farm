// Sending a gift card's emails (#1029): the card to its recipient, a
// new code for a lost card, and the note to an account a card was
// added to. A message that carries a code goes with the card's PDF
// and is marked a credential, so the staging toolbar shows it to its
// own session only. Each send is noted on the card (`delivery`,
// `emails`), never what it said. A card's own email on its day, at
// payment and from the farm goes through its job, `giftcard-send`
// (lib/giftcard-send.mjs), which sends it with `mailCard`.

import { GIFT_CARD, creditBalance } from "./credit.mjs";
import {
  accountDeleted, giftCard, giftCardAdded, giftCardBalance, giftCardKept,
  giftCardReissued,
} from "./giftcard-mail.mjs";
import { unhold } from "./giftcard-held.mjs";
import { cardPdf } from "./giftcard-pdf.mjs";
import { swapCard } from "./giftcard-records.mjs";
import { log } from "./log.mjs";
import { sendMail } from "./mail.mjs";
import { maskEmail } from "./mask.mjs";
import { getCustomer } from "./records.mjs";
import { mailLinks } from "./site.mjs";

// A card's PDF as an email attachment (2026-12-15: named "Gift card
// <number>.pdf").
export const cardAttachment = (card, code, links) => ({
  filename: `gift-card-${card.number}.pdf`, contentType: "application/pdf",
  content: cardPdf(card, code, { site: links.site }).toString("base64"),
});

// Where a card's own email goes: its recipient, else its buyer.
export const addressOf = (card) =>
  (card.recipient && card.recipient.email)
  || (card.buyer && card.buyer.email) || "";

// The card and its code to `to`, as `letter` words it, under `key`,
// with nothing noted on the card.
const mailWith = (card, code, { to, letter, key, env, mail }) => {
  const links = mailLinks(env);

  return mail({
    to, credential: true, idempotencyKey: key, ...letter(links),
    attachments: [cardAttachment(card, code, links)],
  }, { env });
};

// The card as a send of `kind` at `now` leaves it. A card bought in
// the cart waits as "pending" until its own email carries its code
// (#1029, step 4), and a card held by its inbox's count is held no
// more once that email goes.
export const noted = (stored, kind, now) => {
  const own = kind === "giftCard";

  return {
    ...stored,
    status: own && stored.status === "pending" ? "active" : stored.status,
    delivery: own ? {
      sentAt: now.toISOString(),
      n: ((stored.delivery && stored.delivery.n) || 0) + 1,
    } : stored.delivery,
    held: own ? undefined : stored.held,
    emails: { ...stored.emails, [kind]: now.toISOString() },
  };
};

// The card and its code to `to`, as `letter` words it; the send noted
// on the card under `kind`. -> the card as noted.
const sendWith = async (stores, card, code, {
  to, letter, kind, env, mail, now,
}) => {
  await mailWith(card, code, { to, letter, env, mail,
    key: `giftcard-${card.number}-${kind}-${card.codes}` });

  const sent = await swapCard(stores, card.number,
    (stored) => noted(stored, kind, now));

  if (kind === "giftCard" && card.held) await unhold(stores, card.number);

  return sent || card;
};

// A1, the card's own email, as its job sends it: the card and its code
// to its address, or `to`, under `key`, noted by the job's own step.
export const mailCard = (card, code, {
  key, env, mail, to = addressOf(card),
}) => mailWith(card, code, {
  to, key, env, mail, letter: (links) => giftCard(card, code, { links }),
});

// A1: the card to its recipient, with the code just made for it.
export const sendCard = (stores, card, code, {
  env = process.env, mail = sendMail, now = new Date(),
} = {}) => (addressOf(card) ? sendWith(stores, card, code, {
  to: addressOf(card), kind: "giftCard", env, mail, now,
  letter: (links) => giftCard(card, code, { links }),
}) : Promise.reject(new Error(`Gift card ${card.number} has no address ` +
  "to send it to. Nothing was sent.")));

// A3: a lost card's new code, to `to` or the card's own address.
// -> the card.
export const sendNewCode = (stores, card, code, {
  to = "", name = "", env = process.env, mail = sendMail, now = new Date(),
} = {}) => sendWith(stores, card, code, {
  to: to || addressOf(card), kind: "resent", env, mail, now,
  letter: (links) => giftCardReissued(card, code, { links, name }),
});

// The email's key: its first card, its kind and the cards' codes
// counted, so a new code is a new email, then the job step's own
// `key`, if any.
const keyFor = (made, kind, key) => `giftcard-${made[0].card.number}-${
  kind}-${made.map(({ card }) => card.codes).join("-")}${
  key ? `-${key}` : ""}`;

// A4: a deleted account's gift card balance on its new cards, `made`
// [{ card, code }], all in one email to `to` with a PDF for each, then
// each card noted `reissued`. A job's step adds its own `key`.
export const sendBalance = async (stores, made, {
  to, name = "", credit = 0, env = process.env, mail = sendMail,
  now = new Date(), key = null,
}) => {
  const links = mailLinks(env);

  await mail({
    to, credential: true,
    idempotencyKey: keyFor(made, "reissued", key),
    ...giftCardBalance(made, { links, name, credit }),
    attachments: made.map(({ card, code }) =>
      cardAttachment(card, code, links)),
  }, { env });
  for (const { card } of made) {
    await swapCard(stores, card.number, (stored) => ({
      ...stored, emails: { ...stored.emails, reissued: now.toISOString() },
    }));
  }
};

// A4's dropped form: the cards a deletion made, `made` [{ card, code
// }], sent with the account kept (lib/giftcard-reissue.mjs
// dropDeletion). The cards stay as they are. A job's step adds its
// own `key`.
export const sendKept = async (made, {
  to, name = "", env = process.env, mail = sendMail, wait = "open",
  key = null,
}) => {
  const links = mailLinks(env);

  await mail({
    to, credential: true,
    idempotencyKey: keyFor(made, "kept", key),
    ...giftCardKept(made, { links, name, wait }),
    attachments: made.map(({ card, code }) =>
      cardAttachment(card, code, links)),
  }, { env });
};

// The deletion's confirming email, for an account with no gift card
// money (lib/deletion-job.mjs `email`), once under its key.
export const sendDeleted = ({ to, name = "", key, env = process.env,
  mail = sendMail }) => mail({
  to, idempotencyKey: key, ...accountDeleted({ links: mailLinks(env), name }),
}, { env });

// A2: an account's note that a card was added, with its new credit,
// both kinds together (2026-12-15: the gift card money alone): the
// `balance` its claim left, passed from that write, since a move may
// have begun since (#1044 criterion 30), else read now. A failure is
// logged and swallowed: the card is added all the same.
export const tellAdded = async (stores, email, {
  number, amount, balance: left = null,
}, {
  env = process.env, mail = sendMail, now = new Date(),
} = {}) => {
  try {
    const customer = await getCustomer(stores, email);
    const balance = left ?? await creditBalance(stores, email, now)
      + await creditBalance(stores, email, now, GIFT_CARD);

    await mail({
      to: email, idempotencyKey: `giftcard-${number}-added`,
      ...giftCardAdded({
        name: (customer && customer.name) || "", amount, number, balance,
      }, {
        links: mailLinks(env),
      }),
    }, { env });
  } catch (error) {
    log.warn({
      event: "giftcard.added_mail_failed", card: number,
      account: maskEmail(email), error: String(error && error.message),
    });
  }
};
