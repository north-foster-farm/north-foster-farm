// Sending a gift card's emails (#1029): the card to its recipient, a
// new code for a lost card, and the note to an account a card was
// added to. A message that carries a code goes with the card's PDF
// and is marked a credential, so the staging toolbar shows it to its
// own session only. Each send is noted on the card (`delivery`,
// `emails`), never what it said.

import { GIFT_CARD, creditBalance } from "./credit.mjs";
import {
  giftCard, giftCardAdded, giftCardBalance, giftCardKept, giftCardReissued,
} from "./giftcard-mail.mjs";
import { mayEmail, unhold } from "./giftcard-held.mjs";
import { cardPdf } from "./giftcard-pdf.mjs";
import {
  deliveryDue, deliveryOwed, openCards, reissueCode, swapCard,
} from "./giftcard-records.mjs";
import { log } from "./log.mjs";
import { sendMail } from "./mail.mjs";
import { maskEmail } from "./mask.mjs";
import { getCustomer } from "./records.mjs";
import { scrubSent } from "./giftcard-scrub.mjs";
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

// The card and its code to `to`, as `letter` words it; the send noted
// on the card under `kind`. -> the card as noted.
const sendWith = async (stores, card, code, {
  to, letter, kind, env, mail, now,
}) => {
  const links = mailLinks(env);

  await mail({
    to, credential: true,
    idempotencyKey: `giftcard-${card.number}-${kind}-${card.codes}`,
    ...letter(links), attachments: [cardAttachment(card, code, links)],
  }, { env });

  // A card bought in the cart waits as "pending" until this email
  // carries its code (#1029, step 4).
  const sent = await swapCard(stores, card.number, (stored) => ({
    ...stored,
    status: kind === "giftCard" && stored.status === "pending" ? "active"
      : stored.status,
    delivery: kind === "giftCard" ? {
      sentAt: now.toISOString(),
      n: ((stored.delivery && stored.delivery.n) || 0) + 1,
    } : stored.delivery,
    // Sent, a card held by its inbox's count is held no more.
    held: kind === "giftCard" ? undefined : stored.held,
    emails: { ...stored.emails, [kind]: now.toISOString() },
  }));

  if (kind === "giftCard" && card.held) await unhold(stores, card.number);

  return sent || card;
};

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

// A4: a deleted account's gift card balance on its new cards, `made`
// [{ card, code }], all in one email to `to` with a PDF for each, then
// each card noted `reissued`.
export const sendBalance = async (stores, made, {
  to, name = "", credit = 0, env = process.env, mail = sendMail,
  now = new Date(),
}) => {
  const links = mailLinks(env);
  const [first] = made;

  await mail({
    to, credential: true,
    idempotencyKey: `giftcard-${first.card.number}-reissued-${
      made.map(({ card }) => card.codes).join("-")}`,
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
// dropDeletion). The cards stay as they are.
export const sendKept = async (made, {
  to, name = "", env = process.env, mail = sendMail, wait = "open",
}) => {
  const links = mailLinks(env);

  await mail({
    to, credential: true,
    idempotencyKey: `giftcard-${made[0].card.number}-kept-${
      made.map(({ card }) => card.codes).join("-")}`,
    ...giftCardKept(made, { links, name, wait }),
    attachments: made.map(({ card, code }) =>
      cardAttachment(card, code, links)),
  }, { env });
};

// A2: an account's note that a card was added, with its new credit,
// both kinds together (2026-12-15: the gift card money alone). A
// failure is logged and swallowed: the card is added all the same.
export const tellAdded = async (stores, email, { number, amount }, {
  env = process.env, mail = sendMail, now = new Date(),
} = {}) => {
  try {
    const customer = await getCustomer(stores, email);
    const balance = await creditBalance(stores, email, now)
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

// One owed card sent with a code made now: the code exists only in
// the email. A card with no address to send to is never marked sent:
// it is logged as an error, for the farm, and stays owed. One for an
// address deleted meanwhile is scrubbed once it has gone. `key` is its
// mark for the jobs (giftcard-open/<number>). A card sold in the cart
// is counted against its inbox's day first, and held when that is
// full (lib/giftcard-held.mjs), unless `uncounted`: the farm's own
// send. -> whether it went.
export const deliverCard = async (stores, { key, number, card }, {
  env = process.env, mail = sendMail, now = new Date(), uncounted,
} = {}) => {
  if (!addressOf(card)) {
    log.error({
      event: "giftcard.send_failed", card: number,
      error: "The card has no address to send it to.",
    });

    return false;
  }

  if (!await mayEmail(stores, { key, number, card },
    { env, mail, now, uncounted }, addressOf(card))) return false;

  const fresh = await reissueCode(stores, number, { now });
  const done = await sendCard(stores, fresh.card, fresh.code, {
    env, mail, now,
  });

  await scrubSent(stores, number, { now });
  if (!deliveryOwed(done) && !(done.claimed && !done.claimed.grantedAt)) {
    await stores.orders.delete(key);
  }
  log.info({
    event: "giftcard.sent", card: number, on: card.deliverOn,
    target: maskEmail(addressOf(card)),
  });

  return true;
};

// Every emailed card whose send day has come, for the jobs. -> the
// numbers sent.
export const deliverDue = async (stores, options = {}) => {
  const sent = [];
  const now = options.now || new Date();

  for (const open of await openCards(stores)) {
    if (deliveryDue(open.card, now)
      && await deliverCard(stores, open, options)) sent.push(open.number);
  }

  return sent;
};
